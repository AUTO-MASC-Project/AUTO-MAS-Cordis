import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { DownloadFile } from './download.ts'
import type { MasDatabase } from './database.ts'

/** One archived OBS replay, keyed by the id of its run. */
export type ReplayRecord = { id: string; extension: string; bytes: number }

declare module './database.ts' {
  interface MasTables {
    'obs-replays': ReplayRecord
  }
}

const collection = 'obs-replays' as const
const runId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const mediaTypes = new Set(['.mkv', '.mp4', '.mov', '.flv', '.webm', '.ts'])
type Replay = ReplayRecord
type Limits = { file: number; total: number }

function inside(root: string, path: string) {
  const part = relative(root, path)
  return !!part && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)
}

async function archiveDirectory(dataDir: string, create = false) {
  const parent = await realpath(dataDir)
  const root = join(parent, collection)
  if (create) await mkdir(root, { recursive: true, mode: 0o700 })
  const canonical = await realpath(root)
  if (relative(root, canonical) || !(await stat(canonical)).isDirectory()) throw new Error('OBS 回放归档目录无效')
  return canonical
}

async function archivedReplay(database: Pick<MasDatabase, 'get'>, id: string): Promise<Replay | undefined> {
  if (!runId.test(id)) return undefined
  const row = await database.get(collection, id)
  if (row && typeof row.extension === 'string' && mediaTypes.has(row.extension) && Number.isSafeInteger(row.bytes) && row.bytes > 0) return row
}

const displayName = (replay: Replay) => '失败回放-' + replay.id.slice(0, 8) + replay.extension

export async function replayReference(database: Pick<MasDatabase, 'get'>, id: string) {
  const replay = await archivedReplay(database, id)
  return replay && { name: displayName(replay), bytes: replay.bytes, href: '/api/ui/v1/download/obs-replay?id=' + encodeURIComponent(id) }
}

export async function replayDownload(database: Pick<MasDatabase, 'get'>, dataDir: string, id: string) {
  const replay = await archivedReplay(database, id)
  if (!replay) return undefined
  try {
    const root = await archiveDirectory(dataDir)
    const path = join(root, replay.id + replay.extension)
    const canonical = await realpath(path)
    const info = await lstat(path)
    if (!inside(root, canonical) || relative(path, canonical) || !info.isFile() || info.size !== replay.bytes) return undefined
    return new DownloadFile(canonical, displayName(replay), async () => {
      const input = await open(canonical, 'r')
      try {
        const current = await input.stat()
        if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino || current.mtimeMs !== info.mtimeMs ||
          current.size !== replay.bytes || relative(canonical, await realpath(path))) throw new Error('回放文件已变化')
        return input
      } catch (error) {
        await input.close()
        throw error
      }
    })
  } catch { return undefined }
}

async function usedBytes(root: string, signal: AbortSignal) {
  let total = 0
  for (const entry of await readdir(root, { withFileTypes: true })) {
    signal.throwIfAborted()
    if (!entry.isFile()) continue
    try { total += (await lstat(join(root, entry.name))).size }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return total
}

export async function archiveReplay(database: Pick<MasDatabase, 'get' | 'put'>, dataDir: string, sourceRoot: string, id: string,
  saved: { path: string; started: number }, limits: Limits, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!runId.test(id)) throw new Error('运行记录 ID 无效')
  if (await archivedReplay(database, id)) return
  if (!isAbsolute(sourceRoot) || !isAbsolute(saved.path)) throw new Error('请输入 OBS 写入回放的绝对目录')
  const approved = await realpath(sourceRoot).catch(() => { throw new Error('无法读取配置的 OBS 回放目录') })
  if (!(await stat(approved)).isDirectory()) throw new Error('配置的 OBS 回放目录无效')
  const source = await realpath(saved.path).catch(() => { throw new Error('无法读取 OBS 本次保存的回放文件') })
  const extension = extname(source).toLowerCase()
  if (!inside(approved, source) || !mediaTypes.has(extension)) throw new Error('OBS 回放文件超出配置的目录或格式范围')
  const initial = await lstat(source)
  if (!initial.isFile() || initial.mtimeMs < saved.started - 2_000) throw new Error('OBS 回放文件与本次保存时间不匹配')
  if (initial.size < 1 || initial.size > limits.file) throw new Error('OBS 回放文件为空或超出大小上限')
  const root = await archiveDirectory(dataDir, true)
  if (root === approved || inside(root, source)) throw new Error('OBS 回放目录需与应用归档目录分开')
  if (await usedBytes(root, signal) + initial.size > limits.total) throw new Error('OBS 回放归档已达到空间上限')

  const target = join(root, id + extension)
  const temporary = join(root, '.' + basename(target) + '.' + randomUUID() + '.part')
  const input = await open(source, 'r')
  let renamed = false
  try {
    const current = await input.stat()
    if (current.dev !== initial.dev || current.ino !== initial.ino || current.size !== initial.size ||
      current.mtimeMs !== initial.mtimeMs || relative(source, await realpath(saved.path))) throw new Error('OBS 回放文件已变化')
    await pipeline(input.createReadStream({ autoClose: false, end: current.size - 1 }),
      createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal })
    const copied = await stat(temporary)
    const final = await input.stat()
    if (copied.size !== initial.size || final.mtimeMs !== current.mtimeMs || final.size !== current.size) throw new Error('OBS 回放文件复制不完整')
    signal.throwIfAborted()
    await rename(temporary, target)
    renamed = true
    await database.put(collection, { id, bytes: copied.size, extension })
  } catch (error) {
    if (renamed) await rm(target, { force: true })
    throw error
  } finally {
    try { await input.close() }
    finally { await rm(temporary, { force: true }) }
  }
}
