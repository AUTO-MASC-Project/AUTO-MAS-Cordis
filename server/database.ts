export type Row = { id: string; [key: string]: unknown }
export type StoredRecord = { collection: string; row: Row }
export type StorageCursor = { collection: string; id: string }
export type DatabaseBackend = 'sqlite' | 'mysql' | 'postgres' | 'mongodb'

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

export interface DatabaseSession {
  get(collection: string, id: string): Promise<Row | undefined>
  list(collection: string): Promise<Row[]>
  put(collection: string, row: Row): Promise<void>
  remove(collection: string, id: string): Promise<void>
  scan(after: StorageCursor | undefined, limit: number): Promise<StoredRecord[]>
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

type Scalar = string | number | boolean | null
type FieldKind = 'string' | 'number' | 'boolean' | 'json'
type Compare = { eq?: Scalar; in?: Scalar[]; gt?: string | number; gte?: string | number;
  lt?: string | number; lte?: string | number; contains?: string }
export type ModelReference = {
  path: string
  target: string
  fallbackPath?: string
  sourceLabel?: string
  targetLabel?: string
}
export type ModelDefinition = { fields: Record<string, FieldKind>; version?: number; references?: ModelReference[] }
export type DatabaseQuery = {
  where?: Record<string, Scalar | Compare>
  orderBy?: Record<string, 'asc' | 'desc'>
  fields?: string[]
  offset?: number
  limit?: number
}

function order(left: unknown, right: unknown) {
  if (left === right || left == null && right == null) return 0
  if (left === undefined || left === null) return -1
  if (right === undefined || right === null) return 1
  if (typeof left === 'number' && typeof right === 'number') return left < right ? -1 : 1
  return Buffer.compare(Buffer.from(String(left), 'utf8'), Buffer.from(String(right), 'utf8'))
}

export function matchesRow(row: Row, where: DatabaseQuery['where']) {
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

export function queryRows<T extends Row>(rows: T[], query: DatabaseQuery = {}) {
  const { offset = 0, limit, fields, where } = query
  if (!Number.isSafeInteger(offset) || offset < 0 || limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new Error('分页参数必须是非负整数')
  }
  let results = rows.filter(row => matchesRow(row, where))
  if (query.orderBy) {
    const keys = Object.entries(query.orderBy)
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
  return results.map(row => Object.fromEntries([['id', row.id], ...fields.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]])]) as T)
}

const validCollection = /^[a-zA-Z0-9_.:-]{1,128}$/u

function validateCollection(collection: string) {
  if (!validCollection.test(collection)) throw new Error('无效的数据模型名称')
}

class DatabaseView {
  private readonly session: DatabaseSession
  private readonly models: Map<string, ModelDefinition>
  private readonly active: () => boolean

  constructor(session: DatabaseSession, models: Map<string, ModelDefinition>, active = () => true) {
    this.session = session
    this.models = models
    this.active = active
  }

  private verify(collection: string) {
    if (!this.active()) throw new Error('存储事务已经结束')
    validateCollection(collection)
  }

  async get<T extends Row = Row>(collection: string, id: string): Promise<T | undefined> {
    this.verify(collection)
    return await this.session.get(collection, id) as T | undefined
  }

  async list<T extends Row = Row>(collection: string, query?: DatabaseQuery): Promise<T[]> {
    this.verify(collection)
    return queryRows(await this.session.list(collection) as T[], query)
  }

  async put<T extends Row>(collection: string, row: T): Promise<T> {
    this.verify(collection)
    if (typeof row.id !== 'string' || !row.id.length) throw new Error('存储记录必须包含字符串 ID')
    for (const [field, kind] of Object.entries(this.models.get(collection)?.fields ?? {})) {
      const value = row[field]
      if (value === undefined || value === null || kind === 'json') continue
      if (typeof value !== kind || kind === 'number' && !Number.isFinite(value)) throw new Error(`模型字段 ${field} 需要 ${kind}`)
    }
    const serialized: unknown = JSON.parse(JSON.stringify(row))
    if (!serialized || typeof serialized !== 'object' || !('id' in serialized) || serialized.id !== row.id) {
      throw new Error('存储记录必须是包含原记录 ID 的 JSON 对象')
    }
    await this.session.put(collection, serialized as Row)
    return row
  }

  async remove(collection: string, id: string): Promise<void> {
    this.verify(collection)
    return this.session.remove(collection, id)
  }

  async update(collection: string, where: DatabaseQuery['where'], changes: Record<string, unknown>): Promise<number> {
    if ('id' in changes) throw new Error('不能通过更新修改记录 ID')
    const rows = await this.list(collection, { where })
    for (const row of rows) await this.put(collection, { ...row, ...changes })
    return rows.length
  }
}

export type DatabaseTransaction = Pick<DatabaseView, 'get' | 'list' | 'put' | 'remove' | 'update'>

export class MasDatabase extends DatabaseView {
  private readonly definitions: Map<string, ModelDefinition>
  private readonly connection: DatabaseConnection

  constructor(connection: DatabaseConnection) {
    const definitions = new Map<string, ModelDefinition>()
    super(connection, definitions)
    this.definitions = definitions
    this.connection = connection
  }

  defineModel(collection: string, definition: ModelDefinition): () => void {
    if (definition.references !== undefined) throw new Error('请使用 registerModel 持久化模型引用')
    return this.installModel(collection, definition)
  }

  private installModel(collection: string, definition: ModelDefinition): () => void {
    validateCollection(collection)
    if (this.definitions.has(collection)) throw new Error(`数据模型已注册 ${collection}`)
    if (definition.version !== undefined && (!Number.isSafeInteger(definition.version) || definition.version < 1)) {
      throw new Error('数据模型版本必须是正整数')
    }
    this.definitions.set(collection, structuredClone(definition))
    const registered = this.definitions.get(collection)
    return () => { if (this.definitions.get(collection) === registered) this.definitions.delete(collection) }
  }

  async registerModel(collection: string, definition: ModelDefinition): Promise<() => void> {
    const dispose = this.installModel(collection, definition)
    const version = definition.version ?? 1
    try {
      await this.connection.transaction(async tx => {
        const installed = await tx.get('$models', collection)
        if (installed && (typeof installed.version !== 'number' || installed.version > version)) {
          throw new Error(`数据模型版本低于现有数据 ${collection}`)
        }
        const references = definition.references ?? installed?.references
        if (installed?.version !== version || JSON.stringify(installed?.references) !== JSON.stringify(references)) {
          await tx.put('$models', { id: collection, version, ...(references !== undefined ? { references } : {}) })
        }
      })
      return dispose
    } catch (error) {
      dispose()
      throw error
    }
  }

  override update(collection: string, where: DatabaseQuery['where'], changes: Record<string, unknown>): Promise<number> {
    return this.transaction(tx => tx.update(collection, where, changes))
  }

  transaction<T>(work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.connection.transaction(async session => {
      let active = true
      try {
        return await work(new DatabaseView(session, this.definitions, () => active))
      } finally {
        active = false
      }
    })
  }
}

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
