import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { builtinPluginId, externalPluginRepositories } from './builtin-sources.ts'
import { describeRelease, type PackageRelease } from './plugin-releases.ts'
import { isPluginModuleEntry } from './plugin-hmr.ts'
import { PluginCompatibilityError } from './plugin-compatibility.ts'

const sourcePrefix = 'workspace:'
export type PluginLoadKind = 'installed' | 'workspace' | 'development'

export function workspaceSource(folder: string) {
  return sourcePrefix + folder
}

export function workspaceFolder(source: string) {
  if (source.startsWith(sourcePrefix)) return source.slice(sourcePrefix.length)
}

export function workspacePluginId(root: string, folder: string) {
  const fingerprint = createHash('sha256').update(root).digest('hex')
  return `local:workspace:${fingerprint}/${folder}`
}

export function pathInWorkspace(root: string, path: string) {
  const tail = relative(root, path)
  if (tail && tail !== '..' && !tail.startsWith(`..${sep}`) && !isAbsolute(tail)) return tail
}

function rootExport(value: unknown, depth = 0): string | undefined {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth >= 8) return
  const exports = value as Record<string, unknown>
  if (Object.hasOwn(exports, '.')) return rootExport(exports['.'], depth + 1)
  for (const [condition, target] of Object.entries(exports)) {
    if (condition !== 'mas-development' && condition !== 'node' && condition !== 'import' && condition !== 'default') continue
    const entry = rootExport(target, depth + 1)
    if (entry) return entry
  }
}

export async function readWorkspacePlugin(root: string, folder: string) {
  if (!folder || folder.startsWith('.') || folder.endsWith('.') || folder !== folder.trim() || /[<>:"/\\|?*\x00-\x1f]/u.test(folder)) return
  try {
    const path = join(root, folder)
    if (!(await lstat(path)).isDirectory()) return
    const directory = await realpath(path)
    const canonicalFolder = pathInWorkspace(root, directory)
    if (!canonicalFolder || canonicalFolder.includes(sep)) return
    const manifestPath = join(directory, 'package.json')
    const manifestInfo = await lstat(manifestPath)
    if (!manifestInfo.isFile() || manifestInfo.size > 512 * 1024) return
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown> | null
    if (typeof manifest?.name !== 'string' || !manifest.name.trim()) return
    const declaredEntry = rootExport(manifest.exports) ?? (typeof manifest.main === 'string' ? manifest.main : undefined)
    const entrypoints = declaredEntry === undefined ? ['index.ts', 'index.mts', 'index.js', 'index.mjs'] : [declaredEntry]
    for (const entrypoint of entrypoints) {
      if (isAbsolute(entrypoint) || /^[a-z]:/iu.test(entrypoint)) continue
      const entry = await realpath(resolve(directory, entrypoint)).catch(() => undefined)
      if (!entry || !pathInWorkspace(directory, entry) || !isPluginModuleEntry(entry) || !(await stat(entry)).isFile()) continue
      const metadata = manifest.autoMas ?? manifest.autoMasc
      const officialFactory = !!metadata && typeof metadata === 'object' && 'abi' in metadata && metadata.abi === 1 &&
        'id' in metadata && typeof metadata.id === 'string' && metadata.id === builtinPluginId(manifest.name)
      return { folder: canonicalFolder, name: manifest.name, directory, entry, officialFactory, manifest }
    }
  } catch {
    return
  }
}

export async function listWorkspacePlugins(root: string) {
  const folders = await readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  const plugins = await Promise.all(folders.filter(entry => entry.isDirectory()).map(entry => readWorkspacePlugin(root, entry.name)))
  return plugins.filter(plugin => plugin !== undefined).filter(plugin => !plugin.officialFactory).sort((a, b) => a.folder.localeCompare(b.folder))
}

// Only the process owner can select an official workspace. Browser-managed
// external/ registrations always keep their local:workspace identity.
export async function officialWorkspaceOverrides() {
  const overrides = new Map<string, { repository: string; release: PackageRelease }>()
  const configured = process.env.MAS_OFFICIAL_PLUGIN_WORKSPACES
  if (!import.meta.url.endsWith('.ts') || !configured || process.env.MAS_DEV_USE_PLUGIN_RELEASES === '1'
    || process.env.MAS_IGNORE_PLUGIN_RELEASES === '1') return overrides
  const selected: unknown = JSON.parse(configured.trim())
  if (!selected || typeof selected !== 'object' || Array.isArray(selected)) throw new Error('MAS_OFFICIAL_PLUGIN_WORKSPACES 需要插件 ID 与仓库绝对路径的 JSON 对象')
  for (const [id, location] of Object.entries(selected)) {
    if (!Object.hasOwn(externalPluginRepositories, id) || typeof location !== 'string' || !isAbsolute(location)) {
      throw new Error(`官方开发覆盖需要已登记的外仓插件 ID 和仓库绝对路径：${id}`)
    }
    const repository = await realpath(location)
    const manifest = JSON.parse(await readFile(join(repository, 'package.json'), 'utf8'))
    const workspaces: unknown = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages
    let plugin
    if (manifest.autoMas?.id === id || manifest.autoMasc?.id === id) {
      plugin = await readWorkspacePlugin(dirname(repository), basename(repository))
    } else {
      if (!Array.isArray(workspaces) || !workspaces.some(pattern => pattern === 'plugins/*' || pattern === `plugins/${id}`)) {
        throw new Error(`仓库工作区清单未声明 plugins/${id}`)
      }
      const plugins = await realpath(join(repository, 'plugins'))
      if (!pathInWorkspace(repository, plugins)) throw new Error('官方插件工作区越过仓库目录')
      plugin = await readWorkspacePlugin(plugins, id)
    }
    if (!plugin) throw new Error(`找不到官方工作区插件 ${id} 的清单或入口`)
    try { overrides.set(id, { repository, release: describeRelease(plugin.directory, id, plugin.entry) }) }
    catch (error) {
      if (!(error instanceof PluginCompatibilityError)) throw error
      console.warn(`已跳过官方开发覆盖 ${id}。${error.message}`)
    }
  }
  return overrides
}
