import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import semver from 'semver'
import { readStorageState, prepareStorageProfile, defaultStorageProfile } from './storage-config.ts'
import { generationPath } from './storage-sqlite.ts'
import { builtinPackageName, builtinPluginId, defaultPluginIds } from './builtin-sources.ts'

export const runtimeName = '@auto-mas/runtime'
export const launcherProtocol = 2
export type Versions = Record<string, string>
export type Manifest = {
  name: string; version: string; engines?: { node?: string }; dependencies?: Versions
  peerDependencies?: Versions; autoMasRuntime?: { launcher?: number }
  autoMas?: { id?: string; abi?: number }; keywords?: string[]
}

export function registryUrl(value: string) {
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash ||
    !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) {
    throw new Error('npm 源必须使用 HTTPS 或本机回环地址，且不包含凭据或查询参数')
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

export function assertPackage(name: string, version: string | null) {
  if (!/^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/u.test(name) || name.length > 214 ||
      Object.hasOwn(Object.prototype, name)) throw new Error('无效的 npm 包名 ' + name)
  if (version !== null && version !== 'latest' && (typeof version !== 'string' || semver.valid(version) !== version)) {
    throw new Error(name + ' 需要确切版本号或 latest')
  }
  const id = builtinPluginId(name)
  if (id && (defaultPluginIds.has(id) || builtinPackageName(id) !== name)) {
    throw new Error(name + ' 由 Runtime 统一管理或已更名')
  }
}

export function readProject(root: string): { dependencies: Versions; private: boolean } {
  const project = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  if (!project.private || !project.dependencies?.[runtimeName]) throw new Error('需要包含 Runtime 的独立私有 npm 项目')
  for (const [name, version] of Object.entries<string>(project.dependencies)) {
    assertPackage(name, version)
    if (!version || version === 'latest') throw new Error('运行环境必须记录精确版本 ' + name)
  }
  return project
}

export function installedManifest(root: string, name: string): Manifest {
  const manifest = JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8'))
  if (manifest.name !== name || !semver.valid(manifest.version)) throw new Error(name + ' 的安装清单不匹配')
  return manifest
}

export function checkRuntime(manifest: Manifest) {
  if (manifest.name !== runtimeName || manifest.autoMasRuntime?.launcher !== launcherProtocol) {
    throw new Error('目标 Runtime 的启动协议不兼容，请检查 Desktop 或启动器版本')
  }
  if (manifest.engines?.node && !semver.satisfies(process.versions.node, manifest.engines.node)) {
    throw new Error('目标 Runtime 需要 Node.js ' + manifest.engines.node + '，当前为 ' + process.versions.node)
  }
}

export function compatible(plugin: Manifest, runtime: Manifest) {
  const peers = plugin.peerDependencies ?? {}
  return (!peers[runtimeName] || semver.satisfies(runtime.version, peers[runtimeName])) &&
    (!peers['@auto-mas/plugin-sdk'] || semver.satisfies(runtime.dependencies?.['@auto-mas/plugin-sdk'] ?? '', peers['@auto-mas/plugin-sdk'])) &&
    (!plugin.engines?.node || semver.satisfies(process.versions.node, plugin.engines.node)) &&
    (!plugin.autoMas || plugin.autoMas.abi === 1)
}

export async function resolvePlugin(registry: string, name: string, version: string, runtime: Manifest) {
  assertPackage(name, version)
  if (name === runtimeName) throw new Error('请单独选择 Runtime 版本')
  const result = await fetch(new URL(name.replace('/', '%2f'), registry), { signal: AbortSignal.timeout(30_000) })
  if (!result.ok) throw new Error(name + ' 版本查询失败 HTTP ' + result.status)
  const data = await result.json() as { versions: Record<string, Manifest>; 'dist-tags': { latest?: string } }
  const preferred = version === 'latest' ? data['dist-tags']?.latest : version
  const match = (v: string) => {
    const p = data.versions?.[v]
    return p && p.name === name && p.version === v && semver.valid(v) &&
      (builtinPluginId(name) ? p.autoMas?.id === builtinPluginId(name) && !!p.peerDependencies?.[runtimeName]
        : name.split('/').at(-1)?.startsWith('auto-mas-plugin-') || p.keywords?.includes('auto-mas-plugin') || p.keywords?.includes('cordis-mas-plugin')) &&
      compatible(p, runtime)
  }
  if (preferred && match(preferred)) return data.versions[preferred]
  if (version === 'latest') {
    const candidate = semver.rsort(Object.keys(data.versions ?? {}).filter(v => match(v) && !semver.prerelease(v)))[0]
    if (candidate) return data.versions[candidate]
  }
  throw new Error(name + '@' + version + ' 没有匹配 Runtime ' + runtime.version + ' 的插件版本')
}

function npmCli() {
  const bin = dirname(process.execPath)
  const candidates = [process.env.MAS_NPM_CLI, process.env.npm_execpath,
    join(bin, 'node_modules/npm/bin/npm-cli.js'), join(bin, '../lib/node_modules/npm/bin/npm-cli.js'),
    join(bin, '../share/nodejs/npm/bin/npm-cli.js')]
  const path = candidates.find(item => item && /[\\/]npm-cli\.js$/u.test(item) && existsSync(item))
  if (!path) throw new Error('找不到 npm-cli.js，请设置 MAS_NPM_CLI')
  return resolve(path)
}

export async function runNpm(root: string, registry: string, action: 'plan' | 'ci' | 'install') {
  const args = action === 'plan' ? ['install', '--package-lock-only'] : [action]
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^(npm_config_|MAS_(TOKEN|API_TOKEN))/i.test(key)) delete env[key]
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  try {
    await promisify(execFile)(process.execPath, [npmCli(), ...args, '--prefix', root, '--registry', registryUrl(registry),
      '--userconfig=' + join(root, '.user-npmrc'), '--globalconfig=' + join(root, '.global-npmrc'),
      '--strict-peer-deps', '--legacy-peer-deps=false', '--ignore-scripts', '--engine-strict', '--no-fund', '--no-audit',
      '--no-progress', '--package-lock=true', '--force=false', '--workspaces=false', '--include=optional'],
    { cwd: root, windowsHide: true, timeout: 15 * 60_000, maxBuffer: 4 * 1024 * 1024, env })
  } catch (error) {
    const message = String((error as { stderr?: string }).stderr || (error as Error).message)
    throw new Error('npm 依赖处理失败\n' + message.slice(0, 3000))
  }
}

export async function writeProject(root: string, dependencies: Versions) {
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'masc-environment', private: true, dependencies }, null, 2) + '\n')
}

// The host and its consumers must see the same instances even if npm installs nested dependencies.
export function verifyEnvironment(root: string, dependencies: Versions) {
  const runtime = installedManifest(root, runtimeName)
  checkRuntime(runtime)
  for (const [name, version] of Object.entries(runtime.dependencies ?? {})) {
    if (!name.startsWith('@auto-mas/')) continue
    const { version: installed } = installedManifest(root, name)
    if (!semver.satisfies(installed, version)) throw new Error(name + ' 核心版本不一致，请重新安装')
  }
  const reader = (name: string) => createRequire(join(root, 'node_modules', name, 'package.json'))
  const host = reader(runtimeName)
  for (const [name, version] of Object.entries(dependencies)) {
    const manifest = installedManifest(root, name)
    if (manifest.version !== version) throw new Error(name + ' 实际版本与预检不一致')
    if (name === runtimeName) continue
    const id = builtinPluginId(name)
    if (id && (manifest.autoMas?.id !== id || !manifest.peerDependencies?.[runtimeName])) throw new Error(name + ' 缺少有效的官方插件或 Runtime 声明')
    if (!compatible(manifest, runtime)) throw new Error(name + ' 与目标环境不兼容')
    const consumer = reader(name)
    for (const shared of ['cordis', '@auto-mas/plugin-sdk', 'schemastery']) {
      if (!manifest.peerDependencies?.[shared]) continue
      const locate = (req: NodeJS.Require) => req.resolve.paths(shared)?.map(base => join(base, shared, 'package.json')).find(existsSync)
      const path = locate(consumer)
      if (!path || path !== locate(host)) throw new Error(name + ' 未共享宿主的 ' + shared)
    }
  }
}

// Invoked in a new, inactive npm project after Desktop has installed only the selected Runtime.
export async function installEnvironment(root: string, options: {
  registry: string; packages: Versions; dataDir?: string; onProgress?: (message: string) => void
}) {
  const registry = registryUrl(options.registry)
  const runtime = installedManifest(root, runtimeName)
  checkRuntime(runtime)
  const dependencies: Versions = { [runtimeName]: runtime.version }
  for (const [name, version] of Object.entries(options.packages)) {
    options.onProgress?.('正在检查 ' + name)
    dependencies[name] = (await resolvePlugin(registry, name, version, runtime)).version
  }
  options.onProgress?.('正在安装并验证依赖')
  await writeProject(root, dependencies)
  await runNpm(root, registry, 'install')
  verifyEnvironment(root, dependencies)
  return dependencies
}

export async function legacyPackages(dataDir: string): Promise<string[]> {
  const { active } = await readStorageState(join(dataDir, 'storage-state.json'))
  const backend = active?.profile.backend
  const packages = new Set<string>()
  if (backend && backend !== 'sqlite') {
    packages.add(builtinPackageName('storage-' + backend))
  }
  const sqlite = prepareStorageProfile(dataDir, defaultStorageProfile(), process.env)
  const file = generationPath(String(sqlite.options.path), active?.generation ?? 'legacy')
  if (existsSync(file) && (!backend || backend === 'sqlite')) {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      for (const { collection, id, value } of db.prepare("SELECT collection,id,value FROM entries WHERE collection IN ('builtin-releases','external-plugins')").all()) {
        const key = String(id)
        if (collection === 'builtin-releases' && builtinPluginId(builtinPackageName(key)) === key && !defaultPluginIds.has(key)) {
          packages.add(builtinPackageName(key))
        } else if (collection === 'external-plugins' && key.startsWith('npm:') && JSON.parse(String(value)).source?.startsWith('market/')) {
          const name = key.slice(4)
          assertPackage(name, 'latest')
          packages.add(name)
        }
      }
    } finally { db.close() }
  }
  return [...packages]
}
