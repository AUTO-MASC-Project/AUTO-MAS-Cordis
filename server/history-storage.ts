import { lstat, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { MasDatabase } from './database.ts'
import type { RunHistoryFilter, RunStorageQueries, Row } from './storage.ts'

/**
 * A run and its OBS replay are one thing for the user: they are measured together and removed together.
 * Nothing here limits how much history is kept. Cleaning up is always the user's decision.
 */
const replays = 'obs-replays' as const
const page = 200

export type HistoryUsage = { runs: number; recordBytes: number; replayBytes: number; oldest?: string }

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? '')

async function eachRun(queries: RunStorageQueries, filter: Omit<RunHistoryFilter, 'offset' | 'limit'>, visit: (row: Row) => Promise<void>) {
  for (let offset = 0; ; offset += page) {
    const rows = await queries.runHistory({ ...filter, offset, limit: page })
    for (const row of rows) await visit(row)
    if (rows.length < page) return
  }
}

export async function historyUsage(queries: RunStorageQueries, database: MasDatabase): Promise<HistoryUsage> {
  const usage: HistoryUsage = { runs: 0, recordBytes: 0, replayBytes: 0 }
  await eachRun(queries, {}, async row => {
    usage.runs++
    const full = await database.get('runs', row.id)
    usage.recordBytes += size(full ?? row)
    const started = typeof row.started === 'string' ? row.started : undefined
    if (started && (!usage.oldest || started < usage.oldest)) usage.oldest = started
    const bytes = (await database.get(replays, row.id))?.bytes
    usage.replayBytes += typeof bytes === 'number' ? bytes : 0
  })
  return usage
}

async function removeReplay(database: MasDatabase, dataDir: string, id: string) {
  const replay = await database.get(replays, id)
  if (!replay) return
  if (typeof replay.extension === 'string') {
    try {
      const root = await realpath(join(await realpath(dataDir), replays))
      const path = join(root, id + replay.extension)
      if ((await lstat(path)).isFile()) await rm(path, { force: true })
    } catch { /* the file is already gone, only the row is left */ }
  }
  await database.remove(replays, id)
}

/** Removes one finished run together with its replay. A run still in progress is refused. */
export async function removeRun(database: MasDatabase, dataDir: string, id: string) {
  const run = await database.get('runs', id)
  if (!run) throw new Error('运行记录不存在')
  if (run.status === 'running') throw new Error('任务仍在运行，不能删除记录')
  await database.remove('runs', id)
  await removeReplay(database, dataDir, id)
}

/** Removes every finished run that started before `before` (all of them when omitted). Returns how many were removed. */
export async function clearRuns(queries: RunStorageQueries, database: MasDatabase, dataDir: string, before?: string) {
  const ids: string[] = []
  await eachRun(queries, { before }, async row => { if (row.status !== 'running') ids.push(row.id) })
  for (const id of ids) await removeRun(database, dataDir, id).catch(() => {})
  return ids.length
}
