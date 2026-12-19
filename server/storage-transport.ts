import type { MessagePort } from 'node:worker_threads'
import type { DatabaseChange, DatabaseReferenceError, DatabaseWhere, Row, StorageCursor } from './database.ts'
import type { RunHistoryFilter } from './storage.ts'

export type StorageCommand =
  | { kind: 'get'; collection: string; id: string }
  | { kind: 'list'; collection: string }
  | { kind: 'query'; collection: string; where: DatabaseWhere }
  | { kind: 'put'; collection: string; row: Row }
  | { kind: 'remove'; collection: string; id: string }
  | { kind: 'scan'; after?: StorageCursor; limit: number }
  | { kind: 'recentRuns'; scriptId?: string }
  | { kind: 'runHistory'; filter: RunHistoryFilter }
  | { kind: 'commitBatch'; reads: StorageRead[]; writes: StorageWrite[] }
  | { kind: 'close' }

export type StorageRead =
  | { collection: string; id: string; row: Row | undefined }
  | { collection: string; rows: Row[] }

export type StorageWrite = { collection: string; id: string; row?: Row }

export type StorageRequest = {
  command: StorageCommand
  port: MessagePort
}

export type StorageReply = { result: unknown; changes?: DatabaseChange[] } | { error: string; code?: 'MAS_STORAGE_CONFLICT' }
  | ({ error: string } & Pick<DatabaseReferenceError, 'code' | 'reason' | 'conflicts'>)
