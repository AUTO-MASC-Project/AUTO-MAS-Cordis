import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readSource, record, scrub, sourcePath, text, type LegacyRecord } from './source.ts'

const statuses = new Set(['success', 'error', 'skipped', 'cancelled'])

interface HistoryInput {
  id: string
  time: string
  scriptName: string
  username: string
  status: string
  message: string
  legacy: LegacyRecord
}

function parsed(value: unknown): unknown {
  if (typeof value !== 'string' || !value) return undefined
  try {
    return scrub(JSON.parse(value))
  } catch {
    return undefined
  }
}

async function databaseFiles(root: string) {
  const files = await Promise.all(['', '-wal', '-journal'].map(async suffix => {
    const source = await sourcePath(root, join(root, 'data', `history.db${suffix}`))
    if (!source) return { suffix }
    const info = await stat(source, { bigint: true })
    if (!info.isFile()) throw new Error('Expected a history database file')
    return { suffix, source, version: `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` }
  }))
  return files
}

async function databaseHistory(root: string, dataDir: string): Promise<HistoryInput[]> {
  const files = await databaseFiles(root)
  if (!files[0].source) return []
  // SQLite may update WAL sidecars even when opened read-only. Open only a private copy.
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const scratch = await mkdtemp(join(dataDir, 'mas-history-preview-'))
  let db: DatabaseSync | undefined
  try {
    const database = join(scratch, 'history.db')
    let copied = false
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = attempt === 0 ? files : await databaseFiles(root)
      if (!before[0].source) throw new Error('The history database disappeared')
      for (const file of before) {
        const destination = `${database}${file.suffix}`
        if (file.source) await copyFile(file.source, destination)
        else await rm(destination, { force: true })
      }
      const after = await databaseFiles(root)
      if (before.every((file, index) => file.source === after[index].source && file.version === after[index].version)) {
        copied = true
        break
      }
    }
    if (!copied) throw new Error('The history database changed during preview')

    db = new DatabaseSync(database)
    db.exec('PRAGMA temp_store = MEMORY')
    const records = db.prepare(`SELECT id, time, username, script_name, status, message, data, log_path, storage_errors
      FROM records ORDER BY timestamp DESC, id`).all()
    const attachments = new Map<string, LegacyRecord[]>()
    const hasAttachments = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attachments'").get()
    if (hasAttachments) {
      for (const { record_id, ...attachment } of db.prepare(`SELECT record_id, id, kind, role, display_name,
        relative_path, byte_size, saved_via, available, unavailable_reason FROM attachments ORDER BY archive_order`).all()) {
        const key = String(record_id)
        if (!attachments.has(key)) attachments.set(key, [])
        attachments.get(key)?.push(record(scrub(attachment)))
      }
    }
    return records.map(row => {
      const id = String(row.id)
      return {
        id, time: text(row.time), username: text(row.username), scriptName: text(row.script_name),
        status: text(row.status), message: text(row.message),
        legacy: {
          logPath: text(row.log_path), statistics: parsed(row.data), storageErrors: parsed(row.storage_errors),
          attachments: attachments.get(id) ?? [],
        },
      }
    })
  } finally {
    db?.close()
    await rm(scratch, { recursive: true, force: true })
  }
}

const legacyResultNames = {
  maa_result: 'MAA', maaend_result: 'MaaEnd', src_result: 'SRC', general_result: 'General',
}

async function folderHistory(root: string, warnings: string[]): Promise<HistoryInput[]> {
  const historyRoot = await sourcePath(root, join(root, 'history'))
  if (!historyRoot) return []
  const result: HistoryInput[] = []
  let unreadable = 0
  for (const day of await readdir(historyRoot, { withFileTypes: true })) {
    if (!day.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(day.name)) continue
    for (const user of await readdir(join(historyRoot, day.name), { withFileTypes: true })) {
      if (!user.isDirectory()) continue
      for (const run of await readdir(join(historyRoot, day.name, user.name), { withFileTypes: true })) {
        if (!run.isFile() || !/^\d{2}-\d{2}-\d{2}\.json$/.test(run.name)) continue
        try {
          const source = ['history', day.name, user.name, run.name].join('/')
          const input = await readSource(root, join(historyRoot, day.name, user.name, run.name))
          const data = record(JSON.parse(input?.replace(/^\uFEFF/, '') ?? 'null'))
          const resultKey = (Object.keys(legacyResultNames) as (keyof typeof legacyResultNames)[]).find(key => Object.hasOwn(data, key))
          if (!resultKey) continue
          // These older filenames were recorded in the legacy application's fixed UTC+4 clock.
          const time = new Date(`${day.name}T${run.name.slice(0, 8).replaceAll('-', ':')}+04:00`).toISOString()
          const message = text(data[resultKey])
          result.push({
            id: text(data.id, 'legacy-' + createHash('sha256').update(source).digest('hex')),
            time, username: text(user.name), scriptName: text(data.script_name, legacyResultNames[resultKey]),
            status: message === 'Success!' ? 'success' : 'error', message,
            legacy: { source: text(source), statistics: scrub(data) },
          })
        } catch {
          unreadable++
        }
      }
    }
  }
  if (unreadable) warnings.push(`Could not read ${unreadable} legacy JSON history ${unreadable === 1 ? 'record' : 'records'}.`)
  return result
}

export async function previewHistory(root: string, scripts: LegacyRecord[], warnings: string[], accounts: LegacyRecord[] = [],
  dataDir = process.env.MAS_DATA_DIR || join(homedir(), '.cordis-mas')): Promise<LegacyRecord[]> {
  const [database, files] = await Promise.all([
    databaseHistory(root, dataDir).catch(() => { warnings.push('Could not read data/history.db.'); return [] }),
    folderHistory(root, warnings).catch(() => { warnings.push('Could not read the legacy history folder.'); return [] }),
  ])
  const scriptIds = new Map<unknown, unknown>()
  for (const script of scripts) scriptIds.set(script.name, scriptIds.has(script.name) ? '' : script.id)
  const owners = new Map<string, unknown>()
  for (const account of accounts) {
    if (!account.name || !account.scriptId) continue
    const key = JSON.stringify([account.scriptId, account.name])
    owners.set(key, owners.has(key) ? undefined : account.id)
  }
  const result: LegacyRecord[] = []
  const ids = new Set<string>()
  for (const item of [...database, ...files]) {
    if (ids.has(item.id)) continue
    ids.add(item.id)
    const status = statuses.has(item.status) ? item.status : 'error'
    const scriptId = scriptIds.get(item.scriptName) ?? ''
    const accountId = owners.get(JSON.stringify([scriptId, item.username]))
    result.push({
      id: item.id,
      name: item.scriptName || item.username || 'Legacy run',
      scriptId, ...(accountId ? { accountId } : {}),
      status, started: item.time, finished: item.time,
      ...(status === 'error' && item.message ? { error: item.message } : {}),
      logs: [],
      legacy: { ...item.legacy, username: item.username, status: item.status, message: item.message },
    })
  }
  return result.sort((a, b) => Date.parse(String(b.started)) - Date.parse(String(a.started)))
}
