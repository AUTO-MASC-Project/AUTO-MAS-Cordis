import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import semver from 'semver'
import { x } from 'tar'

// Runtime releases installed from npm live under <data>/runtime/versions/<version>.
// The launcher (main.ts) starts the selected version when it is newer than the
// bundled one, and falls back to the bundled Runtime when it fails to start.
export const runtimePackage = '@auto-mas/runtime'
/** Bumped when the launcher's environment or IPC contract with runtime-process changes. */
export const launcherProtocol = 1
const compressedLimit = 256 * 1024 * 1024
const expandedLimit = 1024 * 1024 * 1024
const entryLimit = 200_000
const manifestLimit = 4 * 1024 * 1024

export type RuntimeState = { format: 1; selected?: string; failed: string[] }
export type InstalledRuntime = { version: string; root: string; entry: string }
type Manifest = Record<string, unknown> & { name?: unknown; version?: unknown }

const home = (dataDir: string) => join(dataDir, 'runtime')
const statePath = (dataDir: string) => join(home(dataDir), 'state.json')
const versionsPath = (dataDir: string) => join(home(dataDir), 'versions')
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const exact = (value: unknown): value is string => typeof value === 'string' && semver.valid(value) === value && !value.includes('+')

export function readRuntimeState(dataDir: string): RuntimeState {
  try {
    const value = record(JSON.parse(readFileSync(statePath(dataDir), 'utf8')))
    const failed = Array.isArray(value.failed) ? value.failed.filter(exact).slice(-10) : []
    return { format: 1, ...(exact(value.selected) && { selected: value.selected }), failed }
  } catch { return { format: 1, failed: [] } }
}

export function writeRuntimeState(dataDir: string, state: RuntimeState) {
  // Synchronous, because the launcher records failures right before relaunching.
  const path = statePath(dataDir)
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`)
  renameSync(temporary, path)
}

/** Why a Runtime manifest cannot run under this launcher and Node.js, or undefined. */
export function runtimeIncompatibility(manifest: Manifest) {
  if (manifest.name !== runtimePackage || !exact(manifest.version)) return 'npm 包名或版本无效'
  if (record(manifest.autoMasRuntime).launcher !== launcherProtocol) return '需要更新的桌面端或启动器，请下载新版安装包'
  const node = record(manifest.engines).node
  if (typeof node === 'string' && !semver.satisfies(process.versions.node, node)) return `需要 Node.js ${node}，当前为 ${process.versions.node}`
  return undefined
}

function readManifest(root: string): Manifest {
  return record(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')))
}

export function describeRuntime(root: string): InstalledRuntime {
  const manifest = readManifest(root)
  const problem = runtimeIncompatibility(manifest)
  if (problem) throw new Error(problem)
  const entry = join(root, 'dist', 'server', 'runtime-process.js')
  if (!existsSync(entry)) throw new Error('Runtime 缺少启动入口')
  const optional = record(manifest.optionalDependencies)
  for (const name of Object.keys(record(manifest.dependencies))) {
    if (!Object.hasOwn(optional, name) && !existsSync(join(root, 'node_modules', name, 'package.json'))) throw new Error(`Runtime 缺少依赖 ${name}`)
  }
  return { version: manifest.version as string, root, entry }
}

/** The installed release the launcher should start instead of the bundled Runtime. */
export function chooseRuntime(dataDir: string, bundledVersion: string): InstalledRuntime | undefined {
  const { selected, failed } = readRuntimeState(dataDir)
  if (!selected || failed.includes(selected) || !exact(bundledVersion) || !semver.gt(selected, bundledVersion)) return undefined
  try { return describeRuntime(join(versionsPath(dataDir), selected)) } catch { return undefined }
}

export function markRuntimeFailed(dataDir: string, version: string) {
  const state = readRuntimeState(dataDir)
  writeRuntimeState(dataDir, { ...state, failed: [...state.failed.filter(item => item !== version), version].slice(-10) })
}

export function selectRuntime(dataDir: string, version: string | undefined) {
  const state = readRuntimeState(dataDir)
  writeRuntimeState(dataDir, { format: 1, ...(version && { selected: version }), failed: state.failed.filter(item => item !== version) })
}

/** What the launcher told this process about itself; undefined under launchers without Runtime updates. */
export function launcherInfo(env = process.env) {
  if (env.MAS_RUNTIME_LAUNCHER !== String(launcherProtocol) || !exact(env.MAS_RUNTIME_BUNDLED)) return undefined
  return { bundled: env.MAS_RUNTIME_BUNDLED, root: env.MAS_RUNTIME_ROOT ? resolve(env.MAS_RUNTIME_ROOT) : undefined }
}

type Request = { registry: string; request?: typeof fetch; signal?: AbortSignal }

async function readLimited(response: Response, limit: number) {
  if (!response.body) throw new Error('npm 注册表返回空内容')
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) throw new Error('npm 注册表返回的内容过大')
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > limit) throw new Error('npm 注册表返回的内容过大')
      chunks.push(chunk.value)
    }
  } finally { await reader.cancel().catch(() => {}) }
  return Buffer.concat(chunks)
}

async function get(url: URL, limit: number, { request = fetch, signal }: Request) {
  const response = await request(url, { signal, redirect: 'follow', headers: { accept: 'application/json' } })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(response.status === 404 ? 'npm 注册表中没有这个版本' : `npm 注册表返回 HTTP ${response.status}`)
  }
  return readLimited(response, limit)
}

/** Reads one version manifest (or a dist-tag such as latest) of a package. */
export async function packageManifest(name: string, version: string, options: Request): Promise<Manifest> {
  const registry = new URL(options.registry)
  const url = new URL(`${name.replace('/', '%2f')}/${encodeURIComponent(version)}`, registry)
  const manifest = record(JSON.parse((await get(url, manifestLimit, options)).toString('utf8')))
  if (manifest.name !== name || !exact(manifest.version)) throw new Error('npm 注册表返回的包名或版本不符')
  return manifest
}

async function download(manifest: Manifest, options: Request) {
  const registry = new URL(options.registry)
  const dist = record(manifest.dist)
  const tarball = typeof dist.tarball === 'string' ? URL.parse(dist.tarball) : null
  if (!tarball || tarball.protocol !== 'https:' || tarball.origin !== registry.origin || tarball.username || tarball.password) {
    throw new Error('npm 下载地址必须属于所选注册表')
  }
  const integrity = typeof dist.integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/u.test(dist.integrity) ? dist.integrity : undefined
  if (!integrity) throw new Error('npm 包没有可验证的 SHA-512 完整性摘要')
  const body = await get(tarball, compressedLimit, options)
  if (!timingSafeEqual(createHash('sha512').update(body).digest(), Buffer.from(integrity.slice(7), 'base64'))) {
    throw new Error(`${String(manifest.name)} 完整性校验失败`)
  }
  return body
}

async function extract(body: Buffer, target: string) {
  await mkdir(target, { recursive: true })
  let entries = 0
  let bytes = 0
  await new Promise<void>((done, fail) => {
    const stream = x({ cwd: target, strip: 1, strict: true, preservePaths: false, preserveOwner: false,
      filter(_path, entry) {
        const type = 'type' in entry ? entry.type : undefined
        if (++entries > entryLimit || (bytes += entry.size ?? 0) > expandedLimit) {
          stream.abort(new Error('npm 归档过大'))
          return false
        }
        if (type !== 'File' && type !== 'OldFile' && type !== 'Directory') {
          stream.abort(new Error('npm 归档含有不支持的项目'))
          return false
        }
        return true
      } })
    stream.once('error', fail)
    stream.once('close', () => done())
    stream.end(body)
  })
}

function findPackage(start: string, name: string) {
  for (let folder = resolve(start); ; folder = dirname(folder)) {
    const candidate = join(folder, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return candidate
    if (dirname(folder) === folder) return undefined
  }
}

function matchesPlatform(manifest: Manifest) {
  const allows = (list: unknown, value: string) => !Array.isArray(list) || !list.length
    || (list.includes(value) || list.some(item => typeof item === 'string' && item.startsWith('!')) && !list.includes(`!${value}`))
  return allows(manifest.os, process.platform) && allows(manifest.cpu, process.arch)
}

// Platform packages (os/cpu) are not bundled. Reuse the running Runtime's copy
// of the same version, otherwise download the package and its platform variant.
async function installNative(root: string, name: string, version: string, current: string | undefined, options: Request) {
  const target = join(root, 'node_modules', name)
  const existing = current && findPackage(current, name)
  if (existing && readManifest(existing).version === version) {
    await cp(existing, target, { recursive: true })
    const optional = record(readManifest(existing).optionalDependencies)
    for (const child of Object.keys(optional)) {
      const variant = findPackage(existing, child)
      if (variant && matchesPlatform(readManifest(variant))) await cp(variant, join(root, 'node_modules', child), { recursive: true })
    }
    return
  }
  const manifest = await packageManifest(name, version, options)
  await extract(await download(manifest, options), target)
  for (const [child, range] of Object.entries(record(manifest.optionalDependencies))) {
    if (typeof range !== 'string' || !exact(range)) continue
    const variant = await packageManifest(child, range, options)
    if (matchesPlatform(variant)) await extract(await download(variant, options), join(root, 'node_modules', child))
  }
}

export async function latestRuntime(options: Request) {
  const manifest = await packageManifest(runtimePackage, 'latest', options)
  return { version: manifest.version as string, problem: runtimeIncompatibility(manifest) }
}

/**
 * Downloads, verifies and unpacks one Runtime release next to the others and selects it.
 * The caller restarts the Runtime to switch; the launcher keeps the bundled one as fallback.
 */
export async function installRuntime(dataDir: string, version: string, options: Request & { current?: string; running?: string }) {
  if (!exact(version)) throw new Error('请输入完整的 Runtime 版本号')
  const manifest = await packageManifest(runtimePackage, version, options)
  const problem = runtimeIncompatibility(manifest)
  if (problem) throw new Error(problem)
  const body = await download(manifest, options)
  options.signal?.throwIfAborted()
  const versions = versionsPath(dataDir)
  await mkdir(versions, { recursive: true })
  const stage = await mkdtemp(join(home(dataDir), '.stage-'))
  try {
    await extract(body, stage)
    const optional = record(manifest.optionalDependencies)
    for (const [name, range] of Object.entries(optional)) {
      if (existsSync(join(stage, 'node_modules', name, 'package.json')) || typeof range !== 'string' || !exact(range)) continue
      try { await installNative(stage, name, range, options.current, options) }
      catch (error) { console.warn(`Runtime ${version} 的可选依赖 ${name} 未能安装：${(error as Error).message}`) }
    }
    describeRuntime(stage)
    options.signal?.throwIfAborted()
    const target = join(versions, version)
    if (options.running !== version) await rm(target, { recursive: true, force: true })
    if (!existsSync(target)) await rename(stage, target)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
  selectRuntime(dataDir, version)
  // Keep the selected and the running release; older downloads are no longer reachable.
  for (const entry of await readdir(versions, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== version && entry.name !== options.running) {
      await rm(join(versions, entry.name), { recursive: true, force: true }).catch(() => {})
    }
  }
  return { version }
}
