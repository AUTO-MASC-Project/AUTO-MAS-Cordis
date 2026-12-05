import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseConflictError, DatabaseReferenceError, queryRows, type DatabaseSession } from './database.ts'
import { referenceTransactions } from './storage-references.ts'
import { filterRunHistory, type RunStorageQueries } from './storage.ts'
import type { PackageRelease } from './plugin-releases.ts'
import { loadStorageDriver } from './storage-driver-loader.ts'
import { openStorage } from './storage-bootstrap.ts'
import { sqliteDriver } from './storage-sqlite.ts'
import type { StorageReply, StorageRequest } from './storage-transport.ts'

const port = parentPort!
const rollback = Symbol('rollback')

async function start() {
  const drivers = new Map<string, PackageRelease>()
  const storage = await openStorage({ dataDir: workerData.dataDir, sqlite: sqliteDriver,
    resolveDriver: backend => loadStorageDriver(workerData.dataDir, backend, release => drivers.set(backend, release)),
    onLocked: workerData.holdStartup ? async () => {
      const released = once(port, 'message')
      port.postMessage({ locked: true })
      await released
    } : undefined,
    report: status => port.postMessage({ status }) })
  const connection = storage.connection
  const writes = await referenceTransactions(connection)
  type Transaction = {
    session: DatabaseSession
    finish(commit: boolean): void
    done: Promise<void>
  }
  const transactions = new Map<string, Transaction>()
  let closing = false

  async function dispatch({ command, transaction }: StorageRequest) {
    if (command.kind === 'close') {
      closing = true
      for (const active of transactions.values()) active.finish(false)
      await Promise.allSettled([...transactions.values()].map(active => active.done))
      await writes.drain()
      await storage.close()
      return
    }
    if (closing) throw new Error('数据库连接正在关闭')

    if (command.kind === 'begin') {
      const id = randomUUID()
      const held = Promise.withResolvers<boolean>()
      const ready = Promise.withResolvers<DatabaseSession>()
      const done = writes.transaction(async session => {
        if (closing) throw new Error('数据库连接正在关闭')
        ready.resolve(session)
        if (!await held.promise) throw rollback
      })
      void done.catch(ready.reject)
      const session = await ready.promise
      transactions.set(id, { session, finish: held.resolve, done })
      return id
    }

    if (command.kind === 'commitBatch') {
      await writes.transaction(async tx => {
        for (const read of command.reads) {
          const same = 'id' in read
            ? isDeepStrictEqual(await tx.get(read.collection, read.id), read.row)
            : isDeepStrictEqual(await tx.list(read.collection), read.rows)
          if (!same) throw new DatabaseConflictError()
        }
        for (const write of command.writes) {
          if (write.row) await tx.put(write.collection, write.row)
          else await tx.remove(write.collection, write.id)
        }
      })
      return
    }

    const active = transaction === undefined ? undefined : transactions.get(transaction)
    if (transaction !== undefined && !active) throw new Error('数据库事务已经结束')
    if (command.kind === 'finish') {
      if (!active || transaction === undefined) throw new Error('数据库事务已经结束')
      active.finish(command.commit)
      try { await active.done }
      catch (error) { if (error !== rollback) throw error }
      finally { transactions.delete(transaction) }
      return
    }

    const session = active?.session ?? connection
    switch (command.kind) {
      case 'get': return session.get(command.collection, command.id)
      case 'list': return session.list(command.collection)
      case 'put': return active ? session.put(command.collection, command.row)
        : writes.transaction(tx => tx.put(command.collection, command.row))
      case 'remove': return active ? session.remove(command.collection, command.id)
        : writes.transaction(tx => tx.remove(command.collection, command.id))
      case 'scan': return session.scan(command.after, command.limit)
      case 'recentRuns': {
        if ('recentRuns' in session) return (session as DatabaseSession & RunStorageQueries).recentRuns(command.scriptId)
        return queryRows(await session.list('runs'), {
          where: command.scriptId === undefined ? undefined : { scriptId: command.scriptId },
          orderBy: { started: 'desc' }, limit: 200,
        })
      }
      case 'runHistory': {
        if ('runHistory' in session && (!command.filter.accounts || storage.status.backend === 'sqlite')) return (session as DatabaseSession & RunStorageQueries).runHistory(command.filter)
        return filterRunHistory(await session.list('runs'), command.filter)
      }
    }
  }

  port.on('message', (request: StorageRequest) => {
    void (async () => {
      let reply: StorageReply
      try {
        reply = { result: await dispatch(request) }
      } catch (error) {
        const local = error instanceof Error && error.message.startsWith('数据库')
        reply = error instanceof DatabaseReferenceError
          ? { error: error.message, code: error.code, reason: error.reason, conflicts: error.conflicts }
          : { error: local ? error.message : '数据库操作失败',
          ...(error instanceof DatabaseConflictError ? { code: error.code } : {}) }
      }
      try { request.port.postMessage(reply) }
      finally {
        if (request.signal) {
          const signal = new Int32Array(request.signal)
          Atomics.store(signal, 0, 1)
          Atomics.notify(signal, 0)
        }
        request.port.close()
      }
    })()
  })
  port.postMessage({ ready: true, status: storage.status, fresh: storage.fresh, activeDriver: drivers.get(storage.status.backend) })
}

void start().catch(error => port.postMessage({ startupError: error instanceof Error ? error.message : '无法初始化存储' }))
