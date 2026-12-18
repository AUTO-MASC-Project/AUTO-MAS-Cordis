import { homedir } from 'node:os'
import { readdir, realpath, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, relative, sep } from 'node:path'
import { blocklyCollections } from './blockly.ts'
import type { MasDatabase } from './database.ts'
import { Store, type Row } from './storage.ts'
import { activeRunStatuses, isWorkflowRun, readWorkflow, workflowCollections } from './workflow-model.ts'

const collections = ['scripts', 'accounts', 'queues', 'plans', 'runs', 'emulators', 'games', 'installations', ...workflowCollections, ...blocklyCollections] as const

export function makeBackup(store: Store) {
  const data = Object.fromEntries(collections.map(name => [name, store.list(name)]))
  return backupFile(data)
}

function backupFile(data: Record<string, Row[]>) {
  return { format: 'cordis-mas-backup', version: 1, created: new Date().toISOString(), data }
}

export function makeDatabaseBackup(database: MasDatabase) {
  return database.transaction(async tx => backupFile(Object.fromEntries(await Promise.all(
    collections.map(async name => [name, await tx.list(name)] as const),
  ))))
}

function importedEntry(name: string, row: Row): Row {
  // Imported workflows stay disarmed until the user enables them.
  if (name === 'workflows') return { ...readWorkflow(row), id: row.id, enabled: false }
  if (name === 'workflow-runs') {
    if (!isWorkflowRun(row)) throw new Error('备份中的工作流运行记录格式无效')
    // A run that was still going belongs to the installation that made the backup. It must not resume here.
    if (activeRunStatuses.includes(row.status) || row.status === 'queued' || row.status === 'interrupted') {
      return { ...row, status: 'cancelled', error: '备份包含未结束的运行', finished: new Date().toISOString(),
        threads: row.threads.map(thread => ['running', 'waiting', 'interrupted'].includes(thread.status) ? { ...thread, status: 'cancelled' as const, wait: undefined } : thread) }
    }
  }
  return ['scripts', 'accounts', 'queues'].includes(name) ? { ...row, enabled: false } : row
}

function backupEntries(source: string) {
  const backup = JSON.parse(source)
  if (backup?.format !== 'cordis-mas-backup' || backup.version !== 1 || !backup.data || Array.isArray(backup.data)) throw new Error('备份格式或版本不受支持')
  const incoming = new Map<string, Row[]>()
  for (const name of collections) {
    const entries: unknown = backup.data[name] ?? []
    if (!Array.isArray(entries) || entries.some(row => !row || typeof row !== 'object' || Array.isArray(row) || typeof row.id !== 'string' || !row.id)) {
      throw new Error(`无效的备份集合: ${name}`)
    }
    incoming.set(name, entries)
  }
  return incoming
}

export function restoreBackup(store: Store, source: string) {
  const incoming = backupEntries(source)
  return store.transaction(() => {
    const counts: Record<string, number> = {}
    for (const [name, rows] of incoming) {
      counts[name] = 0
      for (const row of rows) {
        if (store.get(name, row.id)) continue
        store.put(name, importedEntry(name, row))
        counts[name]++
      }
    }
    return { inserted: counts }
  })
}

export function restoreDatabaseBackup(database: MasDatabase, source: string) {
  const incoming = backupEntries(source)
  return database.transaction(async tx => {
    const inserted: Record<string, number> = {}
    for (const [name, rows] of incoming) {
      inserted[name] = 0
      for (const row of rows) {
        if (await tx.get(name, row.id)) continue
        await tx.put(name, importedEntry(name, row))
        inserted[name]++
      }
    }
    return { inserted }
  })
}

export async function browseHost(directory: string) {
  const configured = (process.env.MAS_WORK_ROOTS || homedir()).split(delimiter).filter(Boolean)
  const roots = (await Promise.all(configured.map(root => realpath(root).catch(() => null)))).filter((root): root is string => !!root)
  if (!directory) return { roots }
  const path = await realpath(directory)
  if (!roots.some(root => {
    const delta = relative(root, path)
    return delta !== '..' && !delta.startsWith(`..${sep}`) && !isAbsolute(delta)
  })) throw new Error('目录不在主机允许浏览的范围内')
  if (!(await stat(path)).isDirectory()) throw new Error('路径不是目录')
  const children = await readdir(path, { withFileTypes: true })
  return { path, directories: children.filter(entry => entry.isDirectory()).slice(0, 500).map(entry => entry.name),
    files: children.filter(entry => entry.isFile()).slice(0, 500).map(entry => entry.name) }
}
