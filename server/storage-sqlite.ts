import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute } from 'node:path'
import type { DatabaseConnection, DatabaseSession, StorageDriver } from './database.ts'
import { Store, type RunStorageQueries } from './storage.ts'

function sqlitePath(options: Record<string, unknown>) {
  if (typeof options.path !== 'string' || !isAbsolute(options.path)) throw new Error('SQLite 数据库路径无效')
  return options.path
}

export function generationPath(path: string, generation: string) {
  if (!/^[a-zA-Z0-9-]{1,80}$/u.test(generation)) throw new Error('SQLite 数据批次无效')
  return generation === 'legacy' ? path : `${path}.generation-${generation}.sqlite`
}

function session(store: Store): DatabaseSession & RunStorageQueries {
  return {
    get: async (name, id) => store.get(name, id),
    list: async name => store.list(name),
    query: async (name, where) => store.query(name, where),
    put: async (name, row) => { store.put(name, row) },
    remove: async (name, id) => store.remove(name, id),
    scan: async (after, limit) => store.scan(after, limit),
    recentRuns: async scriptId => store.recentRuns(scriptId),
    runHistory: async filter => store.runHistory(filter),
  }
}

export const sqliteDriver: StorageDriver = {
  backend: 'sqlite',
  async generations(options) {
    const path = sqlitePath(options)
    const prefix = `${basename(path)}.generation-`
    const files = await readdir(dirname(path)).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return [] as string[]
    })
    const generations = files.filter(name => name.startsWith(prefix) && name.endsWith('.sqlite'))
      .map(name => name.slice(prefix.length, -'.sqlite'.length))
    return existsSync(path) ? ['legacy', ...generations] : generations
  },
  async connect(options, generation): Promise<DatabaseConnection & RunStorageQueries> {
    const path = generationPath(sqlitePath(options), generation)
    const writer = new Store(dirname(path), { path, lease: false })
    let reader: Store
    try {
      reader = new Store(dirname(path), { path, lease: false, readOnly: true })
    } catch (error) {
      writer.close()
      throw error
    }
    const write = session(writer)
    let tail = Promise.resolve()
    let closing = false
    function schedule<T>(work: () => Promise<T>): Promise<T> {
      if (closing) return Promise.reject(new Error('SQLite 连接正在关闭'))
      const pending = tail.then(work)
      tail = pending.then(() => {}, () => {})
      return pending
    }
    return {
      ...session(reader),
      put: (name, row) => schedule(() => write.put(name, row)),
      remove: (name, id) => schedule(() => write.remove(name, id)),
      transaction: work => schedule(async () => {
        writer.begin()
        try {
          const result = await work(write)
          writer.commit()
          return result
        } catch (error) {
          writer.rollback()
          throw error
        }
      }),
      async close() {
        if (closing) return
        closing = true
        await tail
        try { reader.close() } finally { writer.close() }
      },
    }
  },
}
