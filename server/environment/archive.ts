/**
 * Installs an update archive into an installation directory. Full packages replace the directory, incremental packages
 * follow MirrorChyan's `changes.json`. Either way the previous version is restored in full when anything fails, and the
 * provider's `preserve` paths (configuration, logs, user data) are never deleted or overwritten.
 */
import { createWriteStream } from 'node:fs'
import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { t as listTar, x as extractTar } from 'tar'
import { Open } from 'unzipper'

const maximumExpansion = 8 * 1024 ** 3
const maximumFiles = 200_000

/** Checks one archive or `changes.json` path and returns it as an absolute path under `root`. */
export function safeEntry(root: string, raw: string) {
  const path = raw.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/\/+$/u, '')
  if (!path) return root
  if (/^[a-z]:/iu.test(path) || path.startsWith('/')) throw new Error(`更新包含绝对路径：${path}`)
  const segments = path.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || /[:\u0000-\u001f*?"<>|]|[ .]$/u.test(segment) ||
    /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(segment))) throw new Error(`更新包含无效路径：${path}`)
  return join(root, ...segments)
}

/** Relative path with forward slashes, lower case on Windows, for comparisons. */
function key(path: string) {
  const value = path.split(sep).join('/')
  return process.platform === 'win32' ? value.toLowerCase() : value
}

async function zip(file: string, root: string) {
  const { files } = await Open.file(file)
  if (files.length > maximumFiles) throw new Error('更新包文件数超出限制')
  let declared = 0
  const seen = new Set<string>()
  const entries = files.map(entry => {
    const target = safeEntry(root, entry.path)
    const { externalFileAttributes = 0, uncompressedSize = 0 } = entry as typeof entry & { externalFileAttributes?: number; uncompressedSize?: number }
    const mode = externalFileAttributes >>> 16
    const type = mode & 0o170000
    if (type && type !== (entry.type === 'Directory' ? 0o040000 : 0o100000)) throw new Error('更新包含链接或特殊文件')
    if (seen.has(target.toLowerCase()) || target === root && entry.type !== 'Directory') throw new Error('更新包含重复或无效的文件路径')
    seen.add(target.toLowerCase())
    declared += uncompressedSize
    if (!Number.isSafeInteger(declared) || declared > maximumExpansion) throw new Error('更新包解压后体积超出限制')
    return { entry, target, mode, uncompressedSize }
  })
  let total = 0
  for (const { entry, target, mode, uncompressedSize } of entries) {
    if (entry.type === 'Directory') {
      await mkdir(target, { recursive: true })
      continue
    }
    await mkdir(dirname(target), { recursive: true })
    let read = 0
    const limit = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      read += chunk.length
      total += chunk.length
      if (read > uncompressedSize || total > maximumExpansion) callback(new Error('更新包实际解压大小与记录不符'))
      else callback(null, chunk)
    } })
    await pipeline(entry.stream(), limit, createWriteStream(target, { flags: 'wx', mode: (mode || 0o644) & 0o755 }))
    if (read !== uncompressedSize) throw new Error('更新包实际解压大小与记录不符')
  }
}

async function tarball(file: string, root: string) {
  let size = 0
  let count = 0
  let failure: Error | undefined
  const seen = new Set<string>()
  await listTar({ file, strict: true, onReadEntry(entry) {
    if (failure) return
    try {
      const target = safeEntry(root, entry.path).toLowerCase()
      if (entry.type === 'Directory') return
      if (!['File', 'OldFile', 'ContiguousFile'].includes(entry.type)) throw new Error('更新包含链接或特殊文件')
      if (seen.has(target) || target === root.toLowerCase()) throw new Error('更新包含重复或无效的文件路径')
      seen.add(target)
      size += entry.size
      if (!Number.isSafeInteger(size) || size > maximumExpansion || ++count > maximumFiles) throw new Error('更新包解压后体积或文件数超出限制')
    } catch (error) { failure = error instanceof Error ? error : new Error(String(error)) }
  } })
  if (failure) throw failure
  await extractTar({ file, cwd: root, strict: true, preservePaths: false, noMtime: true, chmod: false,
    filter(_path, entry) { if ('mode' in entry && entry.mode !== undefined) entry.mode &= 0o755; return true } })
}

/** Extracts a `.zip` or `.tar.gz` archive into `directory`, refusing unsafe paths, links and oversized content. */
export async function extractArchive(file: string, directory: string) {
  await mkdir(directory, { recursive: true })
  if (/\.zip$/iu.test(file)) await zip(file, directory)
  else if (/\.(?:tar\.gz|tgz)$/iu.test(file)) await tarball(file, directory)
  else throw new Error('仅支持 .zip 或 .tar.gz 更新包')
  return directory
}

/** The directory holding the package content: the archive root, or its only top-level folder when it has nothing else. */
export async function contentRoot(directory: string) {
  const entries = (await readdir(directory, { withFileTypes: true })).filter(entry => entry.name !== '__MACOSX')
  return entries.length === 1 && entries[0].isDirectory() ? join(directory, entries[0].name) : directory
}

export type Changes = { added: string[]; modified: string[]; deleted: string[]; addedDirs: string[]; deletedDirs: string[] }

/** Reads and checks MirrorChyan's `changes.json`. Missing lists are empty; every path must stay inside the installation. */
export async function readChanges(packageRoot: string, target: string): Promise<Changes> {
  let raw: unknown
  try { raw = JSON.parse((await readFile(join(packageRoot, 'changes.json'), 'utf8')).replace(/^﻿/u, '')) }
  catch { throw new Error('增量包缺少有效的 changes.json') }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('增量包的 changes.json 格式无效')
  const list = (name: string) => {
    const value = (raw as Record<string, unknown>)[name]
    if (value == null) return []
    // Some manifests list paths as object keys.
    const items = Array.isArray(value) ? value : typeof value === 'object' ? Object.keys(value) : undefined
    if (!items || items.some(item => typeof item !== 'string')) throw new Error(`changes.json 的 ${name} 格式无效`)
    for (const item of items as string[]) {
      if (safeEntry(target, item) === target) throw new Error(`changes.json 的 ${name} 含有无效路径`)
    }
    return items as string[]
  }
  return { added: list('added'), modified: list('modified'), deleted: list('deleted'), addedDirs: list('added_dir'), deletedDirs: list('deleted_dir') }
}

/** Whether a path is one of the preserved paths, inside one, or a directory holding one. */
function preserved(preserve: readonly string[] | undefined, target: string) {
  const roots = (preserve ?? []).map(path => key(relative(target, safeEntry(target, path))))
  return (path: string) => {
    const value = key(relative(target, path))
    return roots.some(root => value === root || value.startsWith(`${root}/`) || root.startsWith(`${value}/`))
  }
}

async function exists(path: string) {
  return !!await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
}

export type InstallArchiveOptions = {
  /** The installation directory. */
  target: string
  /** The extracted package content. */
  content: string
  type: 'full' | 'incremental'
  /** Relative paths of user data that are kept as they are. */
  preserve?: readonly string[]
}

/**
 * Installs extracted package content. The previous version is moved or copied aside first and restored in full when
 * anything fails. One previous version is kept as `<target>.masc-previous` after a successful update.
 */
export async function installArchive(options: InstallArchiveOptions) {
  const { target, content } = options
  const info = await stat(target).catch(() => undefined)
  if (!info?.isDirectory()) throw new Error('安装目录不存在')
  const previous = join(dirname(target), `${basename(target)}.masc-previous`)
  const backup = join(dirname(target), `${basename(target)}.masc-backup`)
  await rm(backup, { recursive: true, force: true })
  const keep = preserved(options.preserve, target)
  if (options.type === 'incremental') {
    const changes = await readChanges(content, target)
    for (const file of [...changes.added, ...changes.modified]) {
      if (!await exists(safeEntry(content, file))) throw new Error(`增量包缺少文件：${file}`)
    }
    // A full copy is taken before anything changes, so a failure restores the complete previous version.
    await cp(target, backup, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true })
    try {
      for (const file of changes.deleted) {
        const path = safeEntry(target, file)
        if (!keep(path)) await rm(path, { force: true })
      }
      const directories = changes.deletedDirs.map(item => safeEntry(target, item)).sort((a, b) => b.split(sep).length - a.split(sep).length)
      for (const directory of directories) if (!keep(directory)) await rm(directory, { recursive: true, force: true })
      for (const directory of changes.addedDirs) await mkdir(safeEntry(target, directory), { recursive: true })
      for (const file of [...changes.added, ...changes.modified]) {
        const destination = safeEntry(target, file)
        if (keep(destination) && await exists(destination)) continue
        await mkdir(dirname(destination), { recursive: true })
        await cp(safeEntry(content, file), destination, { force: true })
      }
    } catch (error) {
      await restore(target, backup, error)
    }
  } else {
    try { await rename(target, backup) }
    catch (error) { throw new Error('安装目录正被占用，请关闭相关程序后重试', { cause: error }) }
    try {
      await mkdir(target)
      await cp(content, target, { recursive: true, force: true })
      for (const path of options.preserve ?? []) {
        const source = safeEntry(backup, path)
        if (!await exists(source)) continue
        const destination = safeEntry(target, path)
        await rm(destination, { recursive: true, force: true })
        await mkdir(dirname(destination), { recursive: true })
        await cp(source, destination, { recursive: true, verbatimSymlinks: true })
      }
    } catch (error) {
      await restore(target, backup, error)
    }
  }
  await rm(previous, { recursive: true, force: true })
  await rename(backup, previous).catch(() => rm(backup, { recursive: true, force: true }))
}

async function restore(target: string, backup: string, cause: unknown): Promise<never> {
  try {
    await rm(target, { recursive: true, force: true })
    await rename(backup, target)
  } catch (error) {
    throw new Error(`安装失败，且未能还原原有版本，请从 ${backup} 手动恢复`, { cause: error })
  }
  throw new Error(`安装失败，已还原原有版本：${cause instanceof Error ? cause.message : String(cause)}`, { cause })
}
