import { AsyncLocalStorage } from 'node:async_hooks'
import { MessageChannel, Worker } from 'node:worker_threads'
import { DatabaseConflictError, DatabaseReferenceError, MasDatabase, StorageDrivers, type DatabaseChange, type DatabaseConnection, type DatabaseSession,
  type Row, type StoredRecord } from './database.ts'
import type { RunHistoryFilter } from './storage.ts'
import type { PackageRelease } from './plugin-releases.ts'
import type { StorageStatus } from './storage-bootstrap.ts'
import { stageStorageTransaction } from './storage-transaction.ts'
import { registerCoreModels } from './core-models.ts'
import type { StorageCommand, StorageReply, StorageRequest } from './storage-transport.ts'

const requestTimeout = 30_000
type StorageReady = { status: StorageStatus; fresh: boolean; activeDriver?: PackageRelease }

export async function startStorage(dataDir: string, report?: (status: StorageStatus) => void, startupSignal?: AbortSignal,
  onLocked?: () => Promise<void>) {
  startupSignal?.throwIfAborted()
  const worker = new Worker(new URL('./storage-worker.ts', import.meta.url), { workerData: { dataDir, holdStartup: !!onLocked } })
  const ready = Promise.withResolvers<StorageReady>()
  const aborters = new Set<(error: Error) => void>()
  let failure: Error | undefined
  let closing: Promise<void> | undefined
  let terminating: Promise<number> | undefined

  function fail(error: Error) {
    failure ??= error
    ready.reject(failure)
    for (const abort of aborters) abort(failure)
    terminating ??= worker.terminate()
  }

  worker.on('error', error => fail(new Error(`无法运行数据库进程：${error.message}`)))
  worker.on('exit', () => { if (!closing) fail(new Error('数据库进程已停止')) })
  worker.on('message', (message: Partial<StorageReady> & { locked?: boolean; ready?: boolean; startupError?: string }) => {
    if (message.startupError) fail(new Error(message.startupError))
    else if (message.locked && onLocked) {
      void onLocked().then(() => {
        if (!failure) worker.postMessage('continue')
      }).catch(error => fail(error instanceof Error ? error : new Error(String(error))))
    }
    else if (message.ready && message.status) ready.resolve({ status: message.status, fresh: !!message.fresh, activeDriver: message.activeDriver })
    else if (message.status) {
      try { report?.(message.status) } catch { /* Storage progress is advisory. */ }
    }
  })

  const listeners = new Set<(changes: DatabaseChange[]) => void>()
  function value<T>(reply: StorageReply): T {
    if ('error' in reply) {
      if (reply.code === 'MAS_STORAGE_CONFLICT') throw new DatabaseConflictError()
      if (reply.code === 'MAS_STORAGE_REFERENCE') throw new DatabaseReferenceError(reply.reason, reply.conflicts)
      throw new Error(reply.error)
    }
    // Deliver committed changes before the writer continues, so mirrors are current when it reads them.
    if (reply.changes?.length) for (const listener of listeners) listener(reply.changes)
    return reply.result as T
  }

  function send(command: StorageCommand) {
    if (failure) throw failure
    if (closing && command.kind !== 'close') throw new Error('数据库连接正在关闭')
    const { port1, port2 } = new MessageChannel()
    const request: StorageRequest = { command, port: port2 }
    try {
      worker.postMessage(request, [port2])
      return port1
    } catch (error) {
      port1.close()
      port2.close()
      throw error
    }
  }

  async function request<T>(command: StorageCommand): Promise<T> {
    const port = send(command)
    const pending = Promise.withResolvers<StorageReply>()
    aborters.add(pending.reject)
    const timer = setTimeout(() => fail(new Error('数据库操作超时')), requestTimeout)
    port.once('message', pending.resolve)
    try { return value<T>(await pending.promise) }
    finally {
      aborters.delete(pending.reject)
      clearTimeout(timer)
      port.close()
    }
  }

  const abortStartup = () => fail(new Error('已取消数据库启动'))
  startupSignal?.addEventListener('abort', abortStartup, { once: true })
  let startup
  try { startup = await ready.promise }
  catch (error) { await terminating; throw error }
  finally { startupSignal?.removeEventListener('abort', abortStartup) }
  const transactionScope = new AsyncLocalStorage<boolean>()

  const source: DatabaseSession = {
    get: (collection, id) => request<Row | undefined>({ kind: 'get', collection, id }),
    list: collection => request<Row[]>({ kind: 'list', collection }),
    query: (collection, where) => request<Row[]>({ kind: 'query', collection, where }),
    put: (collection, row) => request<void>({ kind: 'put', collection, row }),
    remove: (collection, id) => request<void>({ kind: 'remove', collection, id }),
    scan: (after, limit) => request<StoredRecord[]>({ kind: 'scan', after, limit }),
  }
  function checkWrite() {
    if (transactionScope.getStore()) {
      throw new Error('事务内请通过回调收到的对象写入数据库')
    }
  }

  const connection: DatabaseConnection = {
    ...source,
    put(collection, row) {
      checkWrite()
      return source.put(collection, row)
    },
    remove(collection, id) {
      checkWrite()
      return source.remove(collection, id)
    },
    transaction: async work => {
      if (transactionScope.getStore()) throw new Error('数据库暂不支持嵌套事务')
      return stageStorageTransaction(source,
        session => transactionScope.run(true, () => work(session)),
        (reads, writes) => request({ kind: 'commitBatch', reads, writes }))
    },
    async close() {
      closing ??= (async () => {
        try { if (!failure) await request({ kind: 'close' }) }
        finally { await worker.terminate() }
      })()
      return closing
    },
  }

  const database = new MasDatabase(connection, listener => { listeners.add(listener) })
  try {
    await registerCoreModels(database)
  } catch (error) {
    await connection.close()
    throw error
  }
  return { ...startup, database, drivers: new StorageDrivers(), historyQueries: {
      recentRuns: (scriptId?: string) => request<Row[]>({ kind: 'recentRuns', scriptId }),
      runHistory: (filter: RunHistoryFilter) => request<Row[]>({ kind: 'runHistory', filter }),
    }, close: () => connection.close() }
}
