import { errorText } from './logging.ts'
import type { Schema } from './schema.ts'
import { checkReference } from './storage-references.ts'
// Import each MasTables augmentation directly here so TypeScript retains it in the SDK's database.d.ts.
import type {} from './access.ts'
import type {} from './auth.ts'
import type {} from './blockly.ts'
import type {} from './core-models.ts'
import type {} from './native-config.ts'
import type {} from './notifications/inbox.ts'
import type {} from './operation-records.ts'
import type {} from './notifications/service.ts'
import type {} from './plugin-preferences.ts'
import type {} from './replay-artifacts.ts'
import type {} from './scheduler.ts'
import type {} from './theme.ts'
import type {} from './updates.ts'
import type {} from './workflow-engine.ts'

export type Row = { id: string; [key: string]: unknown }
export type StoredRecord = { collection: string; row: Row }
export type StorageCursor = { collection: string; id: string }
export type DatabaseBackend = 'sqlite' | 'mysql' | 'postgres' | 'mongodb'
/** One committed write. `row` is absent when the record was removed. */
export type DatabaseChange = { collection: string; id: string; row?: Row }

export class DatabaseConflictError extends Error {
  readonly code = 'MAS_STORAGE_CONFLICT'

  constructor() { super('数据库记录已被其他操作修改，请重试') }
}

export type ReferenceConflict = {
  source: string; sourceId: string; path: string; location: string
  target: string; targetId: string; targetLabel: string
}

export class DatabaseReferenceError extends Error {
  readonly code = 'MAS_STORAGE_REFERENCE'
  readonly reason: 'missing' | 'in-use'
  readonly conflicts: ReferenceConflict[]

  constructor(reason: 'missing' | 'in-use', conflicts: ReferenceConflict[]) {
    super(conflicts.map(({ location, targetLabel, targetId }) => reason === 'missing'
      ? `${location}引用的${targetLabel}「${targetId}」不存在`
      : `${targetLabel}「${targetId}」仍被${location}引用`).join('；'))
    this.reason = reason
    this.conflicts = conflicts
  }
}

type Scalar = string | number | boolean | null
type Compare<V = Scalar> = { eq?: V; in?: V[]; gt?: V & (string | number); gte?: V & (string | number)
  lt?: V & (string | number); lte?: V & (string | number); contains?: string }
/** Conditions on top-level fields. A plain value means equality. */
export type DatabaseWhere = Record<string, Scalar | Compare>

export interface DatabaseSession {
  get(collection: string, id: string): Promise<Row | undefined>
  list(collection: string): Promise<Row[]>
  put(collection: string, row: Row): Promise<void>
  remove(collection: string, id: string): Promise<void>
  scan(after: StorageCursor | undefined, limit: number): Promise<StoredRecord[]>
  /**
   * Optional push-down. Returns every row that matches `where` and may return more:
   * the caller filters, sorts and pages the result again.
   */
  query?(collection: string, where: DatabaseWhere): Promise<Row[]>
}

export interface DatabaseConnection extends DatabaseSession {
  transaction<T>(work: (tx: DatabaseSession) => Promise<T>): Promise<T>
  close(): Promise<void>
}

export interface StorageDriver {
  readonly backend: DatabaseBackend
  connect(options: Record<string, unknown>, generation: string): Promise<DatabaseConnection>
  generations(options: Record<string, unknown>): Promise<string[]>
  lease?(options: Record<string, unknown>): Promise<() => Promise<void>>
}

/**
 * Row types by collection. Plugins add their collections by module augmentation:
 *
 * ```ts
 * declare module '@auto-mas/plugin-sdk/server/database' {
 *   interface MasTables { 'my-plugin.items': { id: string; name: string } }
 * }
 * ```
 */
export interface MasTables {
  $models: ModelRecord
}

/**
 * Values plugins attach to records of other models, by collection and then plugin id.
 * They are stored under `extensions[pluginId]` of the record.
 */
export interface MasExtensions {}

export type TableName = keyof MasTables & string
type ExtensionsOf<K> = K extends keyof MasExtensions ? { extensions?: Partial<MasExtensions[K]> & Record<string, unknown> } : unknown
export type TableRow<K extends TableName> = MasTables[K] & ExtensionsOf<K> & { id: string }
type FieldOf<T> = Exclude<keyof T, symbol | number>
type ScalarOf<V> = Extract<V, Scalar> extends never ? Scalar : Extract<V, Scalar>

export type DatabaseQuery<T = Row> = {
  where?: { [P in FieldOf<T>]?: ScalarOf<T[P]> | Compare<ScalarOf<T[P]>> }
  orderBy?: { [P in FieldOf<T>]?: 'asc' | 'desc' }
  fields?: FieldOf<T>[]
  offset?: number
  limit?: number
}

/**
 * `restrict` refuses to remove a record that is still referenced. `cascade` removes the referencing record with it.
 * `detach` removes only the reference: a scalar field is deleted together with `clear`, an array loses the entry.
 */
export type ReferenceAction = 'restrict' | 'cascade' | 'detach'

/**
 * Where a record names another record by id. `path` is one of
 * `field`, `field[]` (array of ids), `field[].member` (array of objects) or
 * `field.**.member` (any `member` property at any depth below `field`, for nested documents).
 */
export type ModelReference = {
  path: string
  target: string
  /** Read when `path` holds nothing, for records written in an older shape. */
  fallbackPath?: string
  onDelete?: ReferenceAction
  /** With `detach` on a scalar path, these fields are deleted as well. */
  clear?: string[]
}

export type ModelMigration = (tx: DatabaseTransaction) => Promise<void>

export type ModelDefinition = {
  /** Shown to users in reference errors, for example 托管. */
  label?: string
  /** Validates and completes every written record. Unknown properties are kept. */
  schema?: Schema
  /** Raised when the stored shape changes. Starts at 1. */
  version?: number
  /** `migrations[n]` upgrades stored records from version n - 1 to n inside the registering transaction. */
  migrations?: Record<number, ModelMigration>
  references?: ModelReference[]
}

export type ModelRecord = { id: string; version: number; label?: string; references?: ModelReference[] }

function order(left: unknown, right: unknown) {
  if (left === right || left == null && right == null) return 0
  if (left === undefined || left === null) return -1
  if (right === undefined || right === null) return 1
  if (typeof left === 'number' && typeof right === 'number') return left < right ? -1 : 1
  return Buffer.compare(Buffer.from(String(left), 'utf8'), Buffer.from(String(right), 'utf8'))
}

export function matchesRow(row: Row, where: DatabaseWhere | undefined) {
  return Object.entries(where ?? {}).every(([key, spec]) => {
    const value = row[key]
    if (spec === null || typeof spec !== 'object') return value === spec
    if ('eq' in spec && value !== spec.eq) return false
    if (spec.in && !spec.in.some(item => item === value)) return false
    if (spec.contains !== undefined && (typeof value !== 'string' || !value.toLowerCase().includes(spec.contains.toLowerCase()))) return false
    if (spec.gt !== undefined && (typeof value !== typeof spec.gt || order(value, spec.gt) <= 0)) return false
    if (spec.gte !== undefined && (typeof value !== typeof spec.gte || order(value, spec.gte) < 0)) return false
    if (spec.lt !== undefined && (typeof value !== typeof spec.lt || order(value, spec.lt) >= 0)) return false
    return spec.lte === undefined || typeof value === typeof spec.lte && order(value, spec.lte) <= 0
  })
}

export function queryRows<T extends Row>(rows: T[], query: DatabaseQuery<any> = {}): T[] {
  const { offset = 0, limit, fields, where } = query
  if (!Number.isSafeInteger(offset) || offset < 0 || limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new Error('分页参数必须是非负整数')
  }
  let results = rows.filter(row => matchesRow(row, where as DatabaseWhere | undefined))
  if (query.orderBy) {
    const keys = Object.entries(query.orderBy as Record<string, 'asc' | 'desc'>)
    results.sort((left, right) => {
      for (const [key, direction] of keys) {
        const difference = order(left[key], right[key])
        if (difference) return direction === 'asc' ? difference : -difference
      }
      return order(left.id, right.id)
    })
  }
  results = results.slice(offset, limit === undefined ? undefined : offset + limit)
  if (!fields) return results
  return results.map(row => Object.fromEntries([['id', row.id], ...(fields as string[]).filter(key => key !== 'id' && Object.hasOwn(row, key))
    .map(key => [key, row[key]])]) as T)
}

const validCollection = /^[a-zA-Z0-9_.:-]{1,128}$/u

function validateCollection(collection: string) {
  if (!validCollection.test(collection)) throw new Error('无效的数据模型名称')
}

type Installed = { schema?: Schema; extensions: Map<string, Schema>; registered: boolean }
type Models = Map<string, Installed>

function validate(schema: Schema, value: unknown, where: string) {
  try { return schema(value) }
  catch (error) { throw new Error(`${where}不符合数据模型：${(error as Error).message}`) }
}

function normalize(models: Models, collection: string, row: Row): Row {
  if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.id !== 'string' || !row.id.length) {
    throw new Error('存储记录必须包含字符串 ID')
  }
  const model = models.get(collection)
  let value = model?.schema ? validate(model.schema, row, `${collection}「${row.id}」`) as Row : row
  const extensions = value.extensions
  if (model?.extensions.size && extensions && typeof extensions === 'object' && !Array.isArray(extensions)) {
    const next: Record<string, unknown> = { ...extensions as Record<string, unknown> }
    for (const [plugin, schema] of model.extensions) {
      if (next[plugin] !== undefined) next[plugin] = validate(schema, next[plugin], `${collection}「${row.id}」的 ${plugin} 扩展`)
    }
    value = { ...value, extensions: next }
  }
  const serialized: unknown = JSON.parse(JSON.stringify(value))
  if (!serialized || typeof serialized !== 'object' || !('id' in serialized) || serialized.id !== row.id) {
    throw new Error('存储记录必须是包含原记录 ID 的 JSON 对象')
  }
  return serialized as Row
}

type Filtered<K extends TableName, Q> = Q extends { fields: (infer F extends keyof TableRow<K>)[] } ? Pick<TableRow<K>, F | 'id'> : TableRow<K>

class DatabaseView {
  protected readonly session: DatabaseSession
  protected readonly models: Models
  private readonly active: () => boolean
  private readonly internal: boolean

  constructor(session: DatabaseSession, models: Models, active = () => true, internal = false) {
    this.session = session
    this.models = models
    this.active = active
    this.internal = internal
  }

  protected verify(collection: string, write = false) {
    if (!this.active()) throw new Error('存储事务已经结束')
    if (collection !== '$models') validateCollection(collection)
    if (write && collection === '$models' && !this.internal) throw new Error('请通过 registerModel 修改数据库模型')
  }

  async get<K extends TableName>(collection: K, id: string): Promise<TableRow<K> | undefined> {
    this.verify(collection)
    return await this.session.get(collection, id) as TableRow<K> | undefined
  }

  async list<K extends TableName, const Q extends DatabaseQuery<TableRow<K>> = {}>(collection: K, query?: Q): Promise<Filtered<K, Q>[]> {
    this.verify(collection)
    return queryRows(await this.candidates(collection, query?.where as DatabaseWhere | undefined), query) as Filtered<K, Q>[]
  }

  /** A filtered read goes to `query`, so inside a transaction it conflicts only with changes to the rows it matched. */
  private candidates(collection: string, where: DatabaseWhere | undefined): Promise<Row[]> {
    return where && Object.keys(where).length && this.session.query
      ? this.session.query(collection, where)
      : this.session.list(collection)
  }

  /** Validates the record against its model, stores it and returns the stored value with defaults applied. */
  async put<K extends TableName>(collection: K, row: TableRow<K>): Promise<TableRow<K>> {
    this.verify(collection, true)
    const value = normalize(this.models, collection, row as unknown as Row)
    await this.session.put(collection, value)
    return value as TableRow<K>
  }

  async remove<K extends TableName>(collection: K, id: string): Promise<void> {
    this.verify(collection, true)
    return this.session.remove(collection, id)
  }

  async update<K extends TableName>(collection: K, where: DatabaseQuery<TableRow<K>>['where'], changes: Partial<TableRow<K>>): Promise<number> {
    if ('id' in changes) throw new Error('不能通过更新修改记录 ID')
    const rows = await this.list(collection, { where } as DatabaseQuery<TableRow<K>>) as TableRow<K>[]
    for (const row of rows) await this.put(collection, { ...row, ...changes })
    return rows.length
  }
}

export type DatabaseTransaction = Pick<DatabaseView, 'get' | 'list' | 'put' | 'remove' | 'update'>

/** A synchronous, always current copy of one collection. Rows are copies: changing them does not change the database. */
export interface DatabaseMirror<K extends TableName> {
  get(id: string): TableRow<K> | undefined
  list(): TableRow<K>[]
  has(id: string): boolean
  readonly size: number
  dispose(): void
}

type Listener = (changes: DatabaseChange[]) => void

/**
 * The database service plugins use as `mas.database`. Models describe and protect records;
 * the selected storage driver only stores them.
 */
export class MasDatabase extends DatabaseView {
  private readonly connection: DatabaseConnection
  private readonly listeners = new Set<Listener>()
  private readonly mirrors = new Map<string, { rows: Map<string, Row>; users: number; ready: Promise<void> }>()

  /** `subscribe` delivers every committed change, including records changed by reference actions. */
  constructor(connection: DatabaseConnection, subscribe: (listener: Listener) => void = () => {}) {
    super(connection, new Map())
    this.connection = connection
    subscribe(changes => {
      for (const listener of [...this.listeners]) {
        try { listener(changes) } catch (error) { console.error(`数据库变更监听失败：${errorText(error)}`) }
      }
    })
  }

  private model(collection: string) {
    let model = this.models.get(collection)
    if (!model) this.models.set(collection, model = { extensions: new Map(), registered: false })
    return model
  }

  /**
   * Declares a model, runs pending migrations and persists its references, which then apply to every
   * later write even while the declaring plugin is disabled. Returns a function that removes the in-memory
   * declaration (schema checks); the persisted references stay.
   */
  async registerModel(collection: string, definition: ModelDefinition): Promise<() => void> {
    validateCollection(collection)
    if (collection === '$models') throw new Error('无效的数据模型名称')
    const version = definition.version ?? 1
    if (!Number.isSafeInteger(version) || version < 1) throw new Error('数据模型版本必须是正整数')
    for (const ref of definition.references ?? []) checkReference(collection, ref)
    const model = this.model(collection)
    if (model.registered) throw new Error(`数据模型已注册 ${collection}`)
    model.registered = true
    model.schema = definition.schema
    const dispose = () => {
      if (this.models.get(collection) !== model || !model.registered) return
      model.registered = false
      model.schema = undefined
      if (!model.extensions.size) this.models.delete(collection)
    }
    try {
      await this.connection.transaction(async session => {
        const tx = new DatabaseView(session, this.models, () => true, true)
        const installed = await tx.get('$models', collection)
        if (installed && (typeof installed.version !== 'number' || installed.version > version)) {
          throw new Error(`数据模型版本低于现有数据 ${collection}`)
        }
        if (installed) {
          for (let step = installed.version + 1; step <= version; step++) await definition.migrations?.[step]?.(tx)
        }
        const record: ModelRecord = { id: collection, version,
          ...definition.label !== undefined ? { label: definition.label } : {},
          ...definition.references !== undefined ? { references: definition.references } : {} }
        if (JSON.stringify(installed) !== JSON.stringify(record)) await tx.put('$models', record)
      })
      return dispose
    } catch (error) {
      dispose()
      throw error
    }
  }

  /**
   * Lets `plugin` keep its own values under `extensions[plugin]` of records in `collection`.
   * Values of plugins that are not loaded are kept unchanged.
   */
  extend<K extends TableName & keyof MasExtensions, P extends keyof MasExtensions[K] & string>(collection: K, plugin: P, schema: Schema): () => void
  extend(collection: string, plugin: string, schema: Schema): () => void {
    validateCollection(collection)
    if (!/^[\w.:-]{1,128}$/u.test(plugin)) throw new Error('扩展名称无效')
    const model = this.model(collection)
    if (model.extensions.has(plugin)) throw new Error(`数据模型扩展已注册 ${collection}.${plugin}`)
    model.extensions.set(plugin, schema)
    return () => {
      if (model.extensions.get(plugin) !== schema) return
      model.extensions.delete(plugin)
      if (!model.registered && !model.extensions.size && this.models.get(collection) === model) this.models.delete(collection)
    }
  }

  override async put<K extends TableName>(collection: K, row: TableRow<K>): Promise<TableRow<K>> {
    return this.transaction(tx => tx.put(collection, row))
  }

  override async remove<K extends TableName>(collection: K, id: string): Promise<void> {
    return this.transaction(tx => tx.remove(collection, id))
  }

  override update<K extends TableName>(collection: K, where: DatabaseQuery<TableRow<K>>['where'], changes: Partial<TableRow<K>>): Promise<number> {
    return this.transaction(tx => tx.update(collection, where, changes))
  }

  transaction<T>(work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.connection.transaction(async session => {
      let active = true
      try {
        return await work(new DatabaseView(session, this.models, () => active))
      } finally {
        active = false
      }
    })
  }

  /** Calls `listener` after every commit. Returns a function that stops the calls. */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Keeps `collection` in memory for synchronous reads. Meant for small configuration collections;
   * call `dispose` when the plugin stops.
   */
  async mirror<K extends TableName>(collection: K): Promise<DatabaseMirror<K>> {
    validateCollection(collection)
    let shared = this.mirrors.get(collection)
    if (!shared) {
      const rows = new Map<string, Row>()
      const pending: DatabaseChange[] = []
      let loaded = false
      const unsubscribe = this.subscribe(changes => {
        for (const change of changes) {
          if (change.collection !== collection) continue
          if (!loaded) pending.push(change)
          else if (change.row) rows.set(change.id, change.row)
          else rows.delete(change.id)
        }
      })
      const entry = { rows, users: 0, ready: Promise.resolve(), unsubscribe }
      entry.ready = (async () => {
        try {
          for (const row of await this.connection.list(collection)) rows.set(row.id, row)
          for (const change of pending.splice(0)) {
            if (change.row) rows.set(change.id, change.row)
            else rows.delete(change.id)
          }
          loaded = true
        } catch (error) {
          unsubscribe()
          if (this.mirrors.get(collection) === entry) this.mirrors.delete(collection)
          throw error
        }
      })()
      const release = () => {
        if (--entry.users === 0 && this.mirrors.get(collection) === entry) {
          this.mirrors.delete(collection)
          unsubscribe()
        }
      }
      shared = Object.assign(entry, { release })
      this.mirrors.set(collection, shared)
    }
    const current = shared as typeof shared & { release(): void }
    current.users++
    try { await current.ready }
    catch (error) { current.users--; throw error }
    let disposed = false
    return {
      get: id => {
        const row = current.rows.get(id)
        return row && structuredClone(row) as TableRow<K>
      },
      list: () => structuredClone([...current.rows.values()]) as TableRow<K>[],
      has: id => current.rows.has(id),
      get size() { return current.rows.size },
      dispose() {
        if (disposed) return
        disposed = true
        current.release()
      },
    }
  }
}

/**
 * 存储驱动的登记表。热重载例外：实际连接在存储线程里，按启动时的 storage.yml 建立，登记和注销驱动都不影响它。
 * 当前后端的驱动插件标为必需组件，不能停用；切换后端或更新驱动后重启才生效。
 */
export class StorageDrivers {
  private readonly drivers = new Map<DatabaseBackend, StorageDriver>()

  register(driver: StorageDriver): () => void {
    if (this.drivers.has(driver.backend)) throw new Error(`数据库驱动已注册 ${driver.backend}`)
    this.drivers.set(driver.backend, driver)
    return () => { if (this.drivers.get(driver.backend) === driver) this.drivers.delete(driver.backend) }
  }

  get(backend: DatabaseBackend): StorageDriver | undefined {
    return this.drivers.get(backend)
  }
}
