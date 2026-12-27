import { lstat, mkdir, opendir, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Context } from 'cordis'
import type { Input, UiRegistry } from './ui.ts'

const hostPageSize = 200
const deviceName = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/i
const oldTransferDirectory = /^\.upload-[A-Za-z0-9]{6}$/

type Entry = { path: string; name: string; directory: boolean }
type Root = { source: string; path: string }

function contains(root: string, candidate: string) {
  const delta = relative(root, candidate)
  return delta !== '..' && !delta.startsWith(`..${sep}`) && !isAbsolute(delta)
}

function extensions(value: unknown) {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && /^\.[\w.+-]+$/.test(entry))
    .map(entry => entry.toLowerCase()) : []
}

function isAllowed(name: string, filters: string[]) {
  return !filters.length || filters.some(filter => name.toLowerCase().endsWith(filter))
}

function defaultRoots(dataDir: string) {
  if (process.env.MAS_WORK_ROOTS) return process.env.MAS_WORK_ROOTS.split(delimiter).map(value => value.trim()).filter(Boolean)
  // Windows installs often live outside the profile (for example D:\BetterGI), so every local drive is browsable.
  const drives = process.platform === 'win32' ? [...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => `${letter}:\\`) : []
  return [...drives, homedir(), dataDir, process.cwd(), process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    .filter((value): value is string => Boolean(value))
}

function nameHint(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 && value !== '.' && value !== '..'
    && !/[\\/\x00-\x1f\x7f]/.test(value)
}

function directoryName(value: unknown): string {
  if (!nameHint(value) || /[<>:"|?*]/.test(value) || /[. ]$/.test(value) || deviceName.test(value.split('.')[0].trimEnd())) {
    throw new Error('请输入有效的单个目录名')
  }
  return value
}

export class PathWorkspace {
  private readonly configuredRoots: string[]

  constructor(dataDir: string, roots = defaultRoots(dataDir)) {
    this.configuredRoots = roots
  }

  private async roots() {
    const paths = await Promise.all(this.configuredRoots.filter(isAbsolute).map(async path => {
      try {
        const canonical = await realpath(path)
        if ((await lstat(canonical)).isDirectory()) return { source: resolve(path), path: canonical }
      } catch { return undefined }
    }))
    return paths.filter((root): root is Root => Boolean(root))
  }

  private async checked(raw: unknown, roots: Root[]) {
    if (typeof raw !== 'string' || !isAbsolute(raw) || /[\x00-\x1f]/.test(raw) || raw.split(/[\\/]/).includes('..')) {
      throw new Error('请输入有效的主机绝对路径')
    }
    const requested = resolve(raw)
    const root = roots.flatMap(root => [root.path, root.source].map(prefix => ({ path: root.path, prefix })))
      .filter(root => contains(root.prefix, requested)).sort((a, b) => b.prefix.length - a.prefix.length)[0]
    if (!root) throw new Error('路径不在主机允许浏览的范围内')
    try {
      let current = root.path
      const delta = relative(root.prefix, requested)
      for (const part of delta ? delta.split(sep) : []) {
        current = join(current, part)
        if ((await lstat(current)).isSymbolicLink()) throw new Error('link')
      }
      const path = await realpath(current)
      if (!contains(root.path, path)) throw new Error('escape')
      return { path, info: await lstat(path) }
    } catch {
      throw new Error('路径不存在、无法访问或包含链接')
    }
  }

  async list(input: Input) {
    const roots = await this.roots()
    if (!input.path) {
      const unique = [...new Set(roots.map(root => root.path))]
      return { path: '', parent: '', entries: unique.map(path => ({ path, name: basename(path) || path, directory: true })), nextOffset: undefined }
    }
    const { path, info } = await this.checked(input.path, roots)
    if (!info.isDirectory()) throw new Error('路径不是目录')
    const offset = typeof input.offset === 'number' && Number.isSafeInteger(input.offset) && input.offset > 0 ? input.offset : 0
    const filters = extensions(input.filters)
    const entries = (await readdir(path, { withFileTypes: true })).flatMap<Entry>(item => {
      if (item.isDirectory() && !oldTransferDirectory.test(item.name)) return [{ path: join(path, item.name), name: item.name, directory: true }]
      if (item.isFile() && input.directory !== true && isAllowed(item.name, filters)) return [{ path: join(path, item.name), name: item.name, directory: false }]
      return []
    })
    entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, undefined, { numeric: true }))
    const parent = dirname(path)
    return { path, parent: parent !== path && roots.some(root => contains(root.path, parent)) ? parent : '',
      entries: entries.slice(offset, offset + hostPageSize), nextOffset: offset + hostPageSize < entries.length ? offset + hostPageSize : undefined }
  }

  async find(input: Input) {
    if (!nameHint(input.name)) throw new Error('请输入有效的文件或目录名称')
    const directory = input.directory === true
    const filters = extensions(input.filters)
    if (!directory && !isAllowed(input.name, filters)) return { entries: [], limited: false }
    const comparable = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name
    const expected = comparable(input.name)
    const seen = new Set<string>()
    const matches = new Map<string, Entry>()
    const queue = [...new Set((await this.roots()).map(root => root.path))].map(path => ({ path, remaining: dirname(path) === path ? 2 : 4 }))
    const deadline = Date.now() + 1200
    let scannedEntries = 0
    let scannedDirectories = 0
    let limited = false
    const full = () => scannedDirectories >= 512 || scannedEntries >= 12000 || matches.size >= 30 || Date.now() >= deadline
    for (let index = 0; index < queue.length; index++) {
      if (full()) { limited = true; break }
      const { path, remaining } = queue[index]
      if (seen.has(path)) continue
      seen.add(path)
      if (directory && comparable(basename(path)) === expected) matches.set(path, { path, name: basename(path), directory })
      scannedDirectories++
      try {
        if ((await lstat(path)).isSymbolicLink() || relative(path, await realpath(path))) continue
        for await (const child of await opendir(path)) {
          if (++scannedEntries > 12000 || matches.size >= 30 || Date.now() >= deadline) { limited = true; break }
          if (child.isSymbolicLink() || oldTransferDirectory.test(child.name)) continue
          const childPath = join(path, child.name)
          if ((directory ? child.isDirectory() : child.isFile()) && comparable(child.name) === expected) {
            matches.set(childPath, { path: childPath, name: child.name, directory })
          }
          if (child.isDirectory() && remaining > 0) queue.push({ path: childPath, remaining: remaining - 1 })
          else if (child.isDirectory()) limited = true
        }
      } catch { /* An unreadable directory is still available through manual browsing of its parent. */ }
    }
    return { entries: [...matches.values()].sort((a, b) => a.path.localeCompare(b.path)), limited }
  }

  async select(input: Input) {
    const { path, info } = await this.checked(input.path, await this.roots())
    if (input.directory === true ? !info.isDirectory() : !info.isFile()) {
      throw new Error(input.directory === true ? '请选择目录' : '请选择文件')
    }
    if (info.isFile() && !isAllowed(basename(path), extensions(input.filters))) throw new Error('所选文件的格式不受支持')
    return { path }
  }

  async createDirectory(input: Input) {
    const { path, info } = await this.checked(input.path, await this.roots())
    if (!info.isDirectory()) throw new Error('请选择上级目录')
    const target = join(path, directoryName(input.name))
    try { await mkdir(target, { mode: 0o700 }) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('同名文件或目录已经存在')
      throw new Error('无法在此位置创建目录')
    }
    return { path: target }
  }
}

export function registerPaths(ctx: Context, dataDir: string): void {
  const ui = ctx.get('mas.ui') as UiRegistry
  const paths = new PathWorkspace(dataDir)
  ui.scope(ctx, undefined, {
    'paths.list': input => paths.list(input), 'paths.find': input => paths.find(input), 'paths.select': input => paths.select(input),
  }, { 'paths.mkdir': input => paths.createDirectory(input) }, { operations: {
    'paths.list': { name: '浏览主机目录' }, 'paths.find': { name: '查找主机文件' }, 'paths.select': { name: '打开主机的选择窗口', description: '在主机桌面上弹出文件选择窗口，需要有人操作。' },
    'paths.mkdir': { name: '新建主机目录' },
  } })
}
