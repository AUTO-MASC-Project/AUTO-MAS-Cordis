import { once } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseConflictError, DatabaseReferenceError, queryRows, type DatabaseChange } from './database.ts'
import { referenceTransactions } from './storage-references.ts'
import { matching } from './storage-transaction.ts'
import { filterRunHistory, type RunStorageQueries } from './storage.ts'
import type { PackageRelease } from './plugin-releases.ts'
import { loadStorageDriver } from './storage-driver-loader.ts'
import { openStorage } from './storage-bootstrap.ts'
import { sqliteDriver } from './storage-sqlite.ts'
import type { StorageReply, StorageRequest } from './storage-transport.ts'

const port = parentPort!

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
  let closing = false

  async function dispatch({ command }: StorageRequest): Promise<{ result: unknown; changes?: DatabaseChange[] }> {
    if (command.kind === 'close') {
      closing = true
      await writes.drain()
      await storage.close()
      return { result: undefined }
    }
    if (closing) throw new Error('数据库连接正在关闭')

    switch (command.kind) {
      case 'commitBatch': {
        const { changes } = await writes.transaction(async tx => {
          for (const read of command.reads) {
            const same = 'id' in read
              ? isDeepStrictEqual(await tx.get(read.collection, read.id), read.row)
              : 'where' in read
                ? isDeepStrictEqual(matching(await (tx.query ? tx.query(read.collection, read.where) : tx.list(read.collection)), read.where), read.rows)
                : isDeepStrictEqual(await tx.list(read.collection), read.rows)
            if (!same) throw new DatabaseConflictError()
          }
          for (const write of command.writes) {
            if (write.row) await tx.put(write.collection, write.row)
            else await tx.remove(write.collection, write.id)
          }
        })
        return { result: undefined, changes }
      }
      case 'put': {
        const { changes } = await writes.transaction(tx => tx.put(command.collection, command.row))
        return { result: undefined, changes }
      }
      case 'remove': {
        const { changes } = await writes.transaction(tx => tx.remove(command.collection, command.id))
        return { result: undefined, changes }
      }
      case 'get': return { result: await connection.get(command.collection, command.id) }
      case 'list': return { result: await connection.list(command.collection) }
      case 'query': {
        const rows = connection.query ? await connection.query(command.collection, command.where) : await connection.list(command.collection)
        return { result: rows }
      }
      case 'scan': return { result: await connection.scan(command.after, command.limit) }
      case 'recentRuns': {
        if ('recentRuns' in connection) return { result: await (connection as unknown as RunStorageQueries).recentRuns(command.scriptId) }
        return { result: queryRows(await connection.list('runs'), {
          where: command.scriptId === undefined ? undefined : { scriptId: command.scriptId },
          orderBy: { started: 'desc' }, limit: 200,
        }) }
      }
      case 'runHistory': {
        if ('runHistory' in connection && (!command.filter.accounts || storage.status.backend === 'sqlite')) {
          return { result: await (connection as unknown as RunStorageQueries).runHistory(command.filter) }
        }
        return { result: filterRunHistory(await connection.list('runs'), command.filter) }
      }
    }
  }

  port.on('message', (request: StorageRequest) => {
    void (async () => {
      let reply: StorageReply
      try {
        reply = await dispatch(request)
      } catch (error) {
        const local = error instanceof Error && error.message.startsWith('数据库')
        reply = error instanceof DatabaseReferenceError
          ? { error: error.message, code: error.code, reason: error.reason, conflicts: error.conflicts }
          : { error: local ? error.message : '数据库操作失败',
          ...(error instanceof DatabaseConflictError ? { code: error.code } : {}) }
      }
      try { request.port.postMessage(reply) }
      finally { request.port.close() }
    })()
  })
  port.postMessage({ ready: true, status: storage.status, fresh: storage.fresh, activeDriver: drivers.get(storage.status.backend) })
}

void start().catch(error => port.postMessage({ startupError: error instanceof Error ? error.message : '无法初始化存储' }))
