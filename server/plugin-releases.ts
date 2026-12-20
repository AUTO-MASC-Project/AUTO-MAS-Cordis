import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { create } from 'tar'
import semver from 'semver'
import { checkRuntimePeer, hostDependencyRange, PluginCompatibilityError } from './plugin-compatibility.ts'
import { builtinPackageName, builtinPackageNames, builtinPluginId } from './builtin-sources.ts'
import { exactVersion, fetchPluginTarball, stagePluginArchive } from './market.ts'
import { retainStorageDriverArchive } from './storage-driver-loader.ts'
import type { MasDatabase } from './database.ts'

export const releaseCollection = 'builtin-releases'

export type ReleaseSelection = { id: string; version: string; key: string; previous?: { version: string; key: string } }

declare module './database.ts' {
  interface MasTables { 'builtin-releases': ReleaseSelection }
}
export type PackageRelease = { id: string; name: string; version: string; root: string; entry: string; views: string[]; key?: string; restartRequired?: boolean }

function json(path: string): Record<string, any> { return JSON.parse(readFileSync(path, 'utf8')) }

// Older fallback archives can predate Runtime peer declarations and lack isolation.mode.
const isolationMinimum = new Map([
  ['maa', '0.3.0'], ['maafw', '0.3.0'], ['baah', '0.3.0'], ['bettergi', '0.3.0'],
  ['zenless', '0.3.0'], ['okww', '0.3.0'], ['oknte', '0.3.0'], ['whimbox', '0.3.0'],
  ['m9a', '0.3.0'], ['mss', '0.3.0'], ['hsr', '0.3.0'], ['maaend', '0.2.0'], ['src', '0.2.0'],
])

export function describeRelease(root: string, id: string, entry = join(root, 'dist', 'index.js')): PackageRelease {
  const metadata = json(join(root, 'package.json'))
  checkRuntimePeer(metadata)
  const manifest = metadata.autoMas ?? metadata.autoMasc
  if (typeof metadata.name !== 'string' || builtinPluginId(metadata.name) !== id || manifest?.id !== id || manifest?.abi !== 1 ||
      !exactVersion(metadata.version)) {
    throw new Error('该插件包与当前运行时的 ABI 或插件名称不匹配')
  }
  const minimum = isolationMinimum.get(id)
  if (minimum && semver.lt(metadata.version, minimum)) {
    throw new PluginCompatibilityError(`插件 ${id}@${metadata.version} 不支持配置隔离，请升级到 ${minimum} 或更高版本`)
  }
  if (!lstatSync(entry).isFile()) throw new Error('插件包缺少可执行入口')
  const views: string[] = manifest.views ?? []
  if (!Array.isArray(views) || views.some(view => typeof view !== 'string' || !/^[\w-]+$/u.test(view))) throw new Error('插件包页面声明无效')
  if (views.length && !lstatSync(join(root, 'dist', 'client', 'index.js')).isFile()) throw new Error('插件包缺少页面入口')
  if (id === 'webui' && !lstatSync(join(root, 'dist', 'web', 'index.html')).isFile()) throw new Error('WebUI 包缺少浏览器资源')
  return { id, name: metadata.name, version: metadata.version, root, entry, views, restartRequired: metadata.mas?.restartRequired === true }
}

// Source checkouts consume the same validated distribution packages as the
// compiled host. The release build prepares this cache from pinned tarballs.
export function packagedRoots(id: string, resolveInstalled: boolean) {
  const compiled = import.meta.url.endsWith('.js')
  const vendor = fileURLToPath(new URL(compiled ? '../packages/' : '../dist/official-plugins/', import.meta.url))
  const roots = new Set([join(vendor, id)])
  if (resolveInstalled) {
    const require = createRequire(import.meta.url)
    for (const name of builtinPackageNames(id)) {
      try { roots.add(dirname(dirname(require.resolve(name)))) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error }
    }
  }
  return [...roots].filter(root => existsSync(root))
}

export function officialLockUrl() {
  if (import.meta.url.endsWith('.js')) return new URL('../setup-lock.json', import.meta.url)
  const prepared = new URL('../dist/official-plugins/setup-lock.json', import.meta.url)
  return existsSync(prepared) ? prepared : new URL('../scripts/external-plugin-lock.json', import.meta.url)
}

function dependencyRoot() {
  let folder = fileURLToPath(new URL('./', import.meta.url))
  while (true) {
    const candidate = join(folder, 'node_modules')
    if (existsSync(join(candidate, 'cordis', 'package.json'))) return realpathSync(candidate)
    const parent = dirname(folder)
    if (parent === folder) throw new Error('找不到 AUTO-MASC 运行时依赖')
    folder = parent
  }
}

const validDependencyName = (name: string) => /^(?:@[a-z\d-]+\/)?[a-z\d][a-z\d.-]*$/u.test(name)

/** Version of a library the Runtime provides to plugins, if installed. */
export function hostDependencyVersion(name: string): string | undefined {
  if (!validDependencyName(name)) return undefined
  const path = join(dependencyRoot(), name, 'package.json')
  return existsSync(path) ? json(path).version : undefined
}

function ensureDependencies(root: string, packageRoot: string) {
  const dependencies = dependencyRoot()
  const metadata = json(join(packageRoot, 'package.json'))
  const manifest = metadata.autoMas ?? metadata.autoMasc
  for (const [name, version] of Object.entries(manifest?.hostDependencies ?? {})) {
    if (!validDependencyName(name)) throw new Error('插件依赖名称无效')
    const path = join(dependencies, name, 'package.json')
    if (!existsSync(path) && manifest?.optionalHostDependencies?.includes(name)) continue
    const installed = existsSync(path) ? json(path).version : undefined
    const range = hostDependencyRange(name, version)
    if (!(typeof installed === 'string' && typeof range === 'string' && range.trim() && semver.satisfies(installed, range))) {
      throw new Error(`插件需要运行时依赖 ${name}@${String(version)}，当前版本为 ${installed ?? '未安装'}`)
    }
  }
  const link = join(root, 'node_modules')
  try {
    if (!lstatSync(link).isSymbolicLink()) throw new Error('插件版本目录中的 node_modules 必须由运行时管理')
    try { if (realpathSync(link) === dependencies) return } catch { /* stale link */ }
    rmSync(link, { force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  symlinkSync(dependencies, link, process.platform === 'win32' ? 'junction' : 'dir')
}

export function selectedRelease(dataDir: string, selection: ReleaseSelection): PackageRelease {
  if (!/^[a-f0-9]{64}$/u.test(selection.key)) throw new Error('插件版本记录无效')
  const root = join(dataDir, 'plugin-versions')
  if (!lstatSync(root).isDirectory()) throw new Error('插件版本目录无效')
  const packageRoot = join(root, selection.key)
  if (!lstatSync(packageRoot).isDirectory()) throw new Error('插件版本尚未下载')
  const selected = describeRelease(packageRoot, selection.id)
  if (selected.version !== selection.version) throw new Error('插件版本与选择记录不匹配')
  ensureDependencies(root, packageRoot)
  return { ...selected, key: selection.key }
}

export async function stageBuiltinArchive(dataDir: string, id: string, version: string, body: Buffer,
  options: { name?: string; signal?: AbortSignal; register?: (release: PackageRelease, key: string) => void | Promise<void> } = {}) {
  if (options.name && builtinPluginId(options.name) !== id) throw new Error('插件包名称与登记 ID 不匹配')
  const root = join(dataDir, 'plugin-versions')
  let release: PackageRelease | undefined
  const staged = await stagePluginArchive(root, options.name ?? builtinPackageNames(id), version, body, async (folder, entry, key) => {
    release = describeRelease(folder, id)
    if (entry !== 'dist/index.js' || version !== release.version) throw new Error('插件版本与归档不匹配')
    ensureDependencies(root, folder)
    await options.register?.(release, key)
  }, options.signal)
  if (!release) throw new Error('插件版本尚未完成验证')
  return { key: staged.key, release }
}

export async function stageBuiltinRelease(database: MasDatabase, dataDir: string, id: string, version: string, archive?: Buffer,
  options: { name?: string; activeKey?: string; preserveEnabled?: boolean; keepSelection?: boolean } = {}) {
  const { name = builtinPackageName(id), activeKey, preserveEnabled } = options
  if (builtinPluginId(name) !== id) throw new Error('插件包名称与登记 ID 不匹配')
  const body = archive ?? await fetchPluginTarball(name, version)
  await retainStorageDriverArchive(dataDir, id, version, body)
  const staged = await stageBuiltinArchive(dataDir, id, version, body, {
    name: archive ? undefined : name,
    register: (_release, key) => database.transaction(async tx => {
      const existing = await tx.get(releaseCollection, id)
      if (existing?.key === key) return
      const previous = existing && existing.key === activeKey
        ? { key: existing.key, version: existing.version } : existing?.previous
      await tx.put(releaseCollection, options.keepSelection && existing
        ? { ...existing, previous: { version, key } } : { id, version, key, previous })
      if (preserveEnabled !== undefined && !await tx.get('plugins', id)) await tx.put('plugins', { id, enabled: preserveEnabled })
    }),
  })
  return { name: staged.release.name, version, restartRequired: true, message: '已保存版本选择，重启后端后生效' }
}

export async function retainBundledRelease(database: MasDatabase, dataDir: string, release: PackageRelease, enabled: boolean, keepSelection = false) {
  const chunks: Buffer[] = []
  let bytes = 0
  const archive = create({ cwd: release.root, gzip: true, prefix: 'package', portable: true, mtime: new Date(0) }, ['package.json', 'dist'])
  for await (const chunk of archive) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > 16 * 1024 * 1024) throw new Error('插件归档过大')
    chunks.push(buffer)
  }
  return stageBuiltinRelease(database, dataDir, release.id, release.version, Buffer.concat(chunks),
    { name: release.name, activeKey: release.key, preserveEnabled: enabled, keepSelection })
}
