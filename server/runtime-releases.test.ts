import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { gzipSync } from 'node:zlib'
import { dropPackages, runNpm, verifyEnvironment } from './environment-install.ts'
import { environmentManager } from './runtime-releases.ts'

type Manifest = { name: string; version: string; [key: string]: unknown }

const runtime = '@auto-mas/runtime'
const sdk = '@auto-mas/plugin-sdk'
const stale = '@auto-mas/auto-mas-plugin-stale'
const joined = '@auto-mas/auto-mas-plugin-joined'
const helper = '@auto-mas/stale-helper'
const home = '@auto-mas/auto-mas-plugin-home'
const runtimePeer = (range: string) => ({ peerDependencies: { [runtime]: range }, peerDependenciesMeta: { [runtime]: { optional: true } } })
const plugin = (name: string, version: string, range: string, extra: Record<string, unknown> = {}): Manifest =>
  ({ name, version, type: 'module', keywords: ['auto-mas-plugin'], ...runtimePeer(range), ...extra })

// 0.16.0 换了 SDK 大版本。stale 没有兼容新版的版本，还带着一个要求旧 SDK 的依赖；joined 有兼容新版的 1.1.0。
const packages: Manifest[] = [
  { name: sdk, version: '0.5.0' },
  { name: sdk, version: '0.6.0' },
  { name: runtime, version: '0.15.0', autoMasRuntime: { launcher: 2 }, dependencies: { [sdk]: '0.5.0', [home]: '^0.5.0' } },
  { name: runtime, version: '0.16.0', autoMasRuntime: { launcher: 2 }, dependencies: { [sdk]: '0.6.0', [home]: '^0.6.1' } },
  { name: helper, version: '1.0.0', peerDependencies: { [sdk]: '^0.5.0' } },
  plugin(stale, '1.0.0', '^0.15.0', { dependencies: { [helper]: '1.0.0' } }),
  plugin(joined, '1.0.0', '^0.15.0'),
  plugin(joined, '1.1.0', '^0.16.0'),
  // 默认插件。0.6.0 超出 Runtime 0.15.0 的依赖范围，但声明兼容它。
  ...[['0.5.0', '^0.15.0'], ['0.5.1', '^0.15.0'], ['0.6.0', '^0.15.0'], ['0.6.1', '^0.16.0']]
    .map(([version, range]) => plugin(home!, version!, range!, { autoMas: { id: 'home', abi: 1 } })),
]

/** 一个只含 package/package.json 的 npm 包。 */
function tarball(manifest: Manifest) {
  const body = Buffer.from(JSON.stringify(manifest))
  const header = Buffer.alloc(512)
  const field = (value: string, offset: number, size: number) => header.write(value, offset, size, 'utf8')
  field('package/package.json', 0, 100)
  field('0000644\0', 100, 8)
  field('0000000\0', 108, 8)
  field('0000000\0', 116, 8)
  field(body.length.toString(8).padStart(11, '0') + '\0', 124, 12)
  field('00000000000\0', 136, 12)
  header.fill(' ', 148, 156)
  field('0', 156, 1)
  field('ustar\0', 257, 6)
  field('00', 263, 2)
  let sum = 0
  for (const byte of header) sum += byte
  field(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
  const padding = Buffer.alloc((512 - body.length % 512) % 512)
  return gzipSync(Buffer.concat([header, body, padding, Buffer.alloc(1024)]))
}

async function startRegistry(t: TestContext) {
  const files = new Map<string, Buffer>()
  const documents = new Map<string, Record<string, unknown>>()
  let origin = ''
  const server: Server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url!, 'http://127.0.0.1').pathname.slice(1))
    const file = files.get(path)
    if (file) return response.end(file)
    const document = documents.get(path)
    if (!document) return response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}')
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(document))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  origin = `http://127.0.0.1:${address.port}/`
  for (const manifest of packages) {
    const file = `-/${manifest.name.replace('/', '-')}-${manifest.version}.tgz`
    const bytes = tarball(manifest)
    files.set(file, bytes)
    const document = documents.get(manifest.name) ?? { name: manifest.name, 'dist-tags': {}, versions: {} }
    const versions = document.versions as Record<string, unknown>
    versions[manifest.version] = { ...manifest, dist: { tarball: origin + file,
      integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
      shasum: createHash('sha1').update(bytes).digest('hex') } }
    ;(document['dist-tags'] as Record<string, string>).latest = manifest.version
    documents.set(manifest.name, document)
  }
  return origin
}

/** 装着 Runtime 0.15.0、stale 和 joined 的受管环境；node_modules 只放清单，预检只读它们。 */
async function startEnvironment(t: TestContext, { extras = { [stale]: '1.0.0', [joined]: '1.0.0' } as Record<string, string>, direct = '' } = {}) {
  const registry = await startRegistry(t)
  const data = await mkdtemp(join(tmpdir(), 'mas-runtime-releases-'))
  t.after(() => rm(data, { recursive: true, force: true }))
  const root = join(data, 'environment', 'releases', 'r1')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(data, 'environment', 'state.json'), JSON.stringify({ format: 1, current: 'r1', registry }))
  const installed: Record<string, string> = { [runtime]: '0.15.0', ...extras, [home]: direct || '0.5.0' }
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'masc-environment', private: true, dependencies: {} }))
  await runNpm(root, registry, 'plan', installed)
  // 去掉直接依赖后，锁文件仍留着 Runtime 带来的那一份。
  if (!direct) await dropPackages(root, registry, [home])
  for (const manifest of packages) {
    const version = installed[manifest.name] ?? (manifest.name === sdk ? '0.5.0' : manifest.name === helper ? '1.0.0' : '')
    if (manifest.version !== version) continue
    mkdirSync(join(root, 'node_modules', manifest.name), { recursive: true })
    writeFileSync(join(root, 'node_modules', manifest.name, 'package.json'), JSON.stringify(manifest))
  }
  const previous = process.env.MAS_ENVIRONMENT_ROOT
  process.env.MAS_ENVIRONMENT_ROOT = root
  t.after(() => {
    if (previous === undefined) delete process.env.MAS_ENVIRONMENT_ROOT
    else process.env.MAS_ENVIRONMENT_ROOT = previous
  })
  const manager = environmentManager(data, '0.15.0', () => {})
  return { data, registry, manager }
}

const lockedNames = (data: string) => {
  const releases = join(data, 'environment', 'releases')
  const staging = readdirSync(releases).filter(name => name.startsWith('npm-'))
  assert.equal(staging.length, 1, '预检成功后应只留下一份候选环境')
  const lock = JSON.parse(readFileSync(join(releases, staging[0]!, 'package-lock.json'), 'utf8'))
  return Object.fromEntries(Object.entries<{ version?: string }>(lock.packages).filter(([key]) => key)
    .map(([key, value]) => [key.replace(/^node_modules\//, ''), value.version]))
}

test('upgrading the Runtime names only the plugin that has no compatible version', { timeout: 120_000 }, async t => {
  const { registry, manager } = await startEnvironment(t)
  const report = await manager.previewEnvironment({ [runtime]: '0.16.0' }, registry)
  assert.deepEqual(report.errors, [`${stale} 最新版 1.0.0 需要 Runtime ^0.15.0，目标为 0.16.0。请卸载该插件，或指定兼容版本`])
  assert.ok(report.warnings.includes(`${joined} 1.0.0 与目标版本不兼容，需同时更新到 1.1.0`), report.warnings.join('\n'))
  assert.ok(!report.errors.some(error => /ERESOLVE|npm 依赖处理失败/.test(error)))
  assert.deepEqual(report.changes, [])
})

test('uninstalling the incompatible plugin and upgrading the Runtime pass in one change', { timeout: 120_000 }, async t => {
  const { data, registry, manager } = await startEnvironment(t)
  const report = await manager.previewEnvironment({ [runtime]: '0.16.0', [stale]: null }, registry)
  assert.deepEqual(report.errors, [])
  const changes = Object.fromEntries(report.changes.map(change => [change.name, [change.before, change.after, change.reason]]))
  assert.deepEqual(changes[runtime], ['0.15.0', '0.16.0', undefined])
  assert.deepEqual(changes[stale], ['1.0.0', undefined, undefined])
  assert.deepEqual(changes[joined], ['1.0.0', '1.1.0', '兼容性联动'])
  assert.deepEqual(changes[sdk], ['0.5.0', '0.6.0', 'Runtime 依赖'])
  // 被卸载插件带进来的、要求旧 SDK 的依赖也要从锁文件里清掉，否则它的 peer 要求会让解析失败。
  assert.deepEqual(changes[helper], ['1.0.0', undefined, 'Runtime 依赖'])
  const locked = lockedNames(data)
  assert.equal(locked[stale], undefined)
  assert.equal(locked[helper], undefined)
  assert.equal(locked[runtime], '0.16.0')
  assert.equal(locked[joined], '1.1.0')
})

test('an explicitly requested incompatible version is named before npm resolves', { timeout: 120_000 }, async t => {
  const { registry, manager } = await startEnvironment(t)
  const report = await manager.previewEnvironment({ [runtime]: '0.16.0', [stale]: null, [joined]: '1.0.0' }, registry)
  assert.deepEqual(report.errors, [`${joined}@1.0.0 需要 Runtime ^0.15.0，目标为 0.16.0`])
  assert.deepEqual(report.changes, [])
})

test('a default plugin is updated on its own while the Runtime stays', { timeout: 120_000 }, async t => {
  const { data, registry, manager } = await startEnvironment(t, { extras: {} })
  assert.deepEqual(manager.environment().defaults, [home])
  // 0.5.1 在 Runtime 的依赖范围内，0.6.0 不在，但两者都声明兼容这个 Runtime。
  for (const version of ['0.5.1', '0.6.0']) {
    const report = await manager.previewEnvironment({ [home]: version }, registry)
    assert.deepEqual(report.errors, [])
    assert.deepEqual(report.changes, [{ name: home, before: '0.5.0', after: version, reason: undefined }])
  }
  const locked = lockedNames(data)
  assert.equal(locked[runtime], '0.15.0')
  assert.equal(locked[home], '0.6.0')
  const root = join(data, 'environment', 'releases', readdirSync(join(data, 'environment', 'releases')).find(name => name.startsWith('npm-'))!)
  await runNpm(root, registry, 'ci')
  verifyEnvironment(root, { [runtime]: '0.15.0', [home]: '0.6.0' })
})

test('a default plugin that needs a newer Runtime is refused with the reason', { timeout: 120_000 }, async t => {
  const { registry, manager } = await startEnvironment(t, { extras: {} })
  const report = await manager.previewEnvironment({ [home]: 'latest' }, registry)
  assert.deepEqual(report.errors, [`${home} 最新版 0.6.1 需要 Runtime ^0.16.0，目标为 0.15.0。请同时更新 Runtime，或指定兼容版本`])
  assert.deepEqual((await manager.previewEnvironment({ [home]: null }, registry)).errors, [`${home} 是 Runtime 的必需依赖，不能卸载`])
})

test('a Runtime update takes back a default plugin that was updated on its own', { timeout: 120_000 }, async t => {
  const { data, registry, manager } = await startEnvironment(t, { extras: {}, direct: '0.6.0' })
  assert.deepEqual(manager.environment().defaults, [home])
  const report = await manager.previewEnvironment({ [runtime]: '0.16.0' }, registry)
  assert.deepEqual(report.errors, [])
  assert.deepEqual(report.changes.find(change => change.name === home), { name: home, before: '0.6.0', after: '0.6.1', reason: 'Runtime 依赖' })
  const root = join(data, 'environment', 'releases', readdirSync(join(data, 'environment', 'releases')).find(name => name.startsWith('npm-'))!)
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).dependencies, { [runtime]: '0.16.0' })
})
