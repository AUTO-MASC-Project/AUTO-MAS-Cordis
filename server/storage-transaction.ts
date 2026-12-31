import { isDeepStrictEqual } from 'node:util'
import { DatabaseConflictError, matchesRow, type DatabaseSession, type DatabaseWhere, type Row } from './database.ts'
import type { StorageRead, StorageWrite } from './storage-transport.ts'

/** The rows of `rows` matching `where`, sorted by ID so that reads in different orders compare equal. */
export function matching(rows: Row[], where: DatabaseWhere) {
  return rows.filter(row => matchesRow(row, where)).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
}

function lookup<T>(map: Map<string, Map<string, T>>, collection: string) {
  let group = map.get(collection)
  if (!group) map.set(collection, group = new Map())
  return group
}

// Hold the database lock only during validation and commit, so the callback can await other work. Reads are
// recorded and checked again at commit; a changed read fails the commit with DatabaseConflictError.
export async function stageStorageTransaction<T>(source: DatabaseSession, run: (session: DatabaseSession) => Promise<T>,
  commit: (reads: StorageRead[], writes: StorageWrite[]) => Promise<void>) {
  const records = new Map<string, Map<string, Row | undefined>>()
  const collections = new Map<string, { rows: Row[]; byId: Map<string, Row> }>()
  // A filtered list reads only the rows matching its condition, so changes to other rows do not conflict with it.
  const queries: { collection: string; where: DatabaseWhere; rows: Row[] }[] = []
  const writes = new Map<string, Map<string, Row | undefined>>()
  let tail = Promise.resolve()
  let closed = false
  let failure: { error: unknown } | undefined

  function merge(collection: string, rows: Row[]) {
    const merged = new Map(rows.map(row => [row.id, row]))
    for (const [id, row] of writes.get(collection) ?? []) {
      if (row) merged.set(id, row)
      else merged.delete(id)
    }
    return [...merged.values()]
  }

  function perform<V>(work: () => V | Promise<V>): Promise<V> {
    if (closed) return Promise.reject(new Error('数据库事务已经结束'))
    const next = tail.then(work)
    tail = next.then(() => {}, error => { failure ??= { error } })
    return next
  }

  const session: DatabaseSession = {
    get: (collection, id) => perform(async () => {
      const changed = writes.get(collection)
      if (changed?.has(id)) return structuredClone(changed.get(id))
      const list = collections.get(collection)
      if (list) return structuredClone(list.byId.get(id))
      const known = lookup(records, collection)
      if (!known.has(id)) known.set(id, await source.get(collection, id))
      return structuredClone(known.get(id))
    }),
    list: collection => perform(async () => {
      let list = collections.get(collection)
      if (!list) {
        const rows = await source.list(collection)
        list = { rows, byId: new Map(rows.map(row => [row.id, row])) }
        for (const [id, row] of records.get(collection) ?? []) {
          if (!isDeepStrictEqual(list.byId.get(id), row)) throw new DatabaseConflictError()
        }
        for (const query of queries) {
          if (query.collection === collection && !isDeepStrictEqual(matching(rows, query.where), query.rows)) throw new DatabaseConflictError()
        }
        collections.set(collection, list)
        records.delete(collection)
      }
      return structuredClone(merge(collection, list.rows))
    }),
    query: (collection, where) => perform(async () => {
      const list = collections.get(collection)
      if (list) return structuredClone(merge(collection, list.rows).filter(row => matchesRow(row, where)))
      const found = await (source.query ? source.query(collection, where) : source.list(collection))
      queries.push({ collection, where: structuredClone(where), rows: matching(found, where) })
      // Returned in the order of the store, like a read outside a transaction; only the comparison sorts by ID.
      return structuredClone(merge(collection, found).filter(row => matchesRow(row, where)))
    }),
    put: (collection, row) => perform(() => { lookup(writes, collection).set(row.id, row) }),
    remove: (collection, id) => perform(() => { lookup(writes, collection).set(id, undefined) }),
    scan: async () => { throw new Error('事务不支持全库扫描') },
  }

  let result: T
  try { result = await run(session) }
  finally {
    closed = true
    await tail
  }
  if (failure) throw failure.error
  const reads: StorageRead[] = [...collections].map(([collection, { rows }]) => ({ collection, rows }))
  // A collection read in full is checked as a whole, which covers its filtered reads.
  for (const query of queries) if (!collections.has(query.collection)) reads.push(query)
  for (const [collection, ids] of records) for (const [id, row] of ids) reads.push({ collection, id, row })
  const changes = [...writes].flatMap(([collection, group]) => [...group].map(([id, row]) => ({ collection, id, row })))
  if (reads.length || changes.length) await commit(reads, changes)
  return result
}
