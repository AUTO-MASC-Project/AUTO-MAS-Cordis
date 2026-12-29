import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { queryRows, type DatabaseWhere, type Row, type StorageCursor, type StoredRecord } from './database.ts'

export type { Row } from './database.ts'

export type RunHistoryFilter = {
  scriptId?: string
  accounts?: { id: string; scriptId: string }[]
  accountIds?: string[]
  from?: string
  before?: string
  name?: string
  status?: string
  offset: number
  limit: number
}

export interface RunStorageQueries {
  recentRuns(scriptId?: string): Promise<Row[]>
  runHistory(filter: RunHistoryFilter): Promise<Row[]>
}

export function filterRunHistory(rows: Row[], { scriptId, accounts, accountIds, from, before, name, status, offset, limit }: RunHistoryFilter) {
  const where = { ...(from || before ? { started: { gte: from, lt: before } } : {}),
    ...(scriptId !== undefined ? { scriptId } : {}), ...(accountIds ? { accountId: { in: accountIds } } : {}),
    ...(name ? { name: { contains: name } } : {}), ...(status ? { status } : {}) }
  if (accounts) {
    const owners = new Map(accounts.map(account => [account.id, account.scriptId]))
    rows = rows.filter(row => typeof row.accountId === 'string' && typeof row.scriptId === 'string' && owners.get(row.accountId) === row.scriptId)
  }
  return queryRows(rows, { where, orderBy: { started: 'desc' }, offset, limit }).map(row => {
    const { logs, stages, output, result, ...summary } = row
    return summary
  })
}

export class Store {
  private db!: DatabaseSync
  private lease?: DatabaseSync

  constructor(directory: string, options: { path?: string; lease?: boolean; readOnly?: boolean } = {}) {
    mkdirSync(directory, { recursive: true })
    if (options.lease !== false) {
      this.lease = new DatabaseSync(join(directory, 'session.db'))
      try {
        this.lease.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE')
      } catch (error) {
        this.lease.close()
        if ((error as { errcode?: number }).errcode === 5) throw new Error('该数据目录已有 MASuzuran 后端在运行')
        throw error
      }
    }
    try {
      this.db = new DatabaseSync(options.path ?? join(directory, 'mas.db'), { readOnly: options.readOnly })
      this.db.exec('PRAGMA temp_store = MEMORY')
      this.db.function('mas_lower', { deterministic: true }, value => typeof value === 'string' ? value.toLowerCase() : null)
      if (!options.readOnly) this.db.exec(`PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS entries (
          collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY (collection, id)
      );
      CREATE INDEX IF NOT EXISTS run_start ON entries (
        unixepoch(json_extract(value, '$.started'), 'subsec') DESC
      ) WHERE collection = 'runs';
      CREATE INDEX IF NOT EXISTS run_script_start ON entries (
        json_extract(value, '$.scriptId'), unixepoch(json_extract(value, '$.started'), 'subsec') DESC
      ) WHERE collection = 'runs'`)
    } catch (error) {
      this.db?.close()
      this.lease?.close()
      throw error
    }
  }

  recentRuns<T extends Row>(scriptId?: string): T[] {
    const scriptFilter = scriptId === undefined ? '' : "AND json_extract(value, '$.scriptId') = ?"
    return this.db.prepare(`SELECT value FROM entries WHERE collection = 'runs' ${scriptFilter}
      ORDER BY unixepoch(json_extract(value, '$.started'), 'subsec') DESC, rowid DESC LIMIT 200`)
      .all(...(scriptId === undefined ? [] : [scriptId])).map(row => JSON.parse(String(row.value)))
  }

  runHistory<T extends Row>(filter: RunHistoryFilter): T[] {
    const { scriptId, accounts, accountIds, from, before, name, status, offset, limit } = filter
    const conditions = ["collection = 'runs'"]
    const params: SQLInputValue[] = []
    const started = "unixepoch(json_extract(value, '$.started'), 'subsec')"
    if (scriptId !== undefined) {
      conditions.push("json_extract(value, '$.scriptId') = ?")
      params.push(scriptId)
    }
    if (accounts) {
      conditions.push(`(json_extract(value, '$.accountId'), json_extract(value, '$.scriptId')) IN
        (SELECT json_extract(a.value, '$.id'), json_extract(a.value, '$.scriptId') FROM json_each(?) a)`)
      params.push(JSON.stringify(accounts))
    }
    if (accountIds) {
      conditions.push("json_extract(value, '$.accountId') IN (SELECT value FROM json_each(?))")
      params.push(JSON.stringify(accountIds))
    }
    if (from !== undefined) {
      conditions.push(`${started} >= unixepoch(?, 'subsec')`)
      params.push(from)
    }
    if (before !== undefined) {
      conditions.push(`${started} < unixepoch(?, 'subsec')`)
      params.push(before)
    }
    if (name) {
      conditions.push("instr(mas_lower(json_extract(value, '$.name')), ?) > 0")
      params.push(name.toLowerCase())
    }
    if (status) {
      conditions.push("json_extract(value, '$.status') = ?")
      params.push(status)
    }
    return this.db.prepare(`SELECT json_remove(value, '$.logs', '$.stages', '$.output', '$.result') AS summary
      FROM entries WHERE ${conditions.join(' AND ')}
      ORDER BY ${started} DESC, rowid DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset).map(row => JSON.parse(String(row.summary)))
  }

  list<T extends Row = Row>(collection: string): T[] {
    const rows = this.db.prepare('SELECT value FROM entries WHERE collection = ? ORDER BY rowid').all(collection)
    return rows.map(row => JSON.parse(String(row.value)))
  }

  /**
   * Rows that may match `where`. Conditions on fields with names outside [\w-] are left to the caller,
   * which filters the result again with the exact JavaScript semantics.
   */
  query<T extends Row = Row>(collection: string, where: DatabaseWhere): T[] {
    const conditions = ['collection = ?']
    const params: SQLInputValue[] = [collection]
    const typed = (path: string, value: unknown) => {
      if (value === null) return `json_type(value, '${path}') = 'null'`
      if (typeof value === 'boolean') return `json_type(value, '${path}') = '${value}'`
      params.push(value as SQLInputValue)
      return typeof value === 'number'
        ? `json_type(value, '${path}') IN ('integer', 'real') AND json_extract(value, '${path}') = ?`
        : `json_type(value, '${path}') = 'text' AND json_extract(value, '${path}') = ?`
    }
    const compare = (path: string, operator: string, value: unknown) => {
      if (typeof value !== 'string' && typeof value !== 'number') return undefined
      params.push(value)
      const type = typeof value === 'number' ? "IN ('integer', 'real')" : "= 'text'"
      return `json_type(value, '${path}') ${type} AND json_extract(value, '${path}') ${operator} ?`
    }
    for (const [key, spec] of Object.entries(where)) {
      if (!/^[\w-]{1,128}$/u.test(key)) continue
      const path = `$."${key}"`
      if (spec === null || typeof spec !== 'object') {
        conditions.push(typed(path, spec))
        continue
      }
      if ('eq' in spec && spec.eq !== undefined) conditions.push(typed(path, spec.eq))
      if (spec.in) conditions.push(spec.in.length ? `(${spec.in.map(item => `(${typed(path, item)})`).join(' OR ')})` : '0')
      if (spec.contains !== undefined) {
        conditions.push(`json_type(value, '${path}') = 'text' AND instr(mas_lower(json_extract(value, '${path}')), ?) > 0`)
        params.push(spec.contains.toLowerCase())
      }
      for (const [operator, value] of [['>', spec.gt], ['>=', spec.gte], ['<', spec.lt], ['<=', spec.lte]] as const) {
        if (value === undefined) continue
        const condition = compare(path, operator, value)
        if (condition) conditions.push(condition)
      }
    }
    return this.db.prepare(`SELECT value FROM entries WHERE ${conditions.map(item => `(${item})`).join(' AND ')} ORDER BY rowid`)
      .all(...params).map(row => JSON.parse(String(row.value)))
  }

  get<T extends Row = Row>(collection: string, id: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM entries WHERE collection = ? AND id = ?').get(collection, id)
    return row && JSON.parse(String(row.value))
  }

  put<T extends Row>(collection: string, entry: T): T {
    this.db.prepare('INSERT INTO entries VALUES (?, ?, ?) ON CONFLICT(collection, id) DO UPDATE SET value = excluded.value')
      .run(collection, entry.id, JSON.stringify(entry))
    return entry
  }

  remove(collection: string, id: string): void {
    this.db.prepare('DELETE FROM entries WHERE collection = ? AND id = ?').run(collection, id)
  }

  transaction<T>(callback: () => T): T {
    this.begin()
    try {
      const result = callback()
      this.commit()
      return result
    } catch (error) {
      this.rollback()
      throw error
    }
  }

  begin(): void { this.db.exec('BEGIN IMMEDIATE') }
  commit(): void { this.db.exec('COMMIT') }
  rollback(): void { this.db.exec('ROLLBACK') }

  scan(after: StorageCursor | undefined, limit: number): StoredRecord[] {
    const condition = after ? 'WHERE (collection, id) > (?, ?)' : ''
    const args = after ? [after.collection, after.id, limit] : [limit]
    return this.db.prepare(`SELECT collection, value FROM entries ${condition} ORDER BY collection, id LIMIT ?`)
      .all(...args).map(row => ({ collection: String(row.collection), row: JSON.parse(String(row.value)) }))
  }

  close(): void {
    try { this.db?.close() } finally { this.lease?.close() }
  }
}
