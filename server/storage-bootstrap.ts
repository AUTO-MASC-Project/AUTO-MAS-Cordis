import { createHash, randomUUID, type Hash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { DatabaseBackend, DatabaseConnection, StorageCursor, StorageDriver, StoredRecord } from './database.ts'
import { defaultStorageProfile, hashStorageIdentity, prepareStorageProfile, readStorageConfig, readStorageState,
  type RemoteBackend, StorageError, type StorageLocation, type StorageProfile, type StorageState, type StorageSwitch,
  validGeneration, writeStorageFile } from './storage-config.ts'
import { loadStorageDriver } from './storage-driver-loader.ts'

export type StorageStatus = {
  backend: DatabaseBackend
  profile: string
  phase: 'ready' | 'migrating' | 'switched' | 'failed' | 'needs-confirmation'
  target?: string
  message?: string
  confirmOverwrite?: string
  targetGenerations?: string[]
  lastSwitch?: StorageSwitch
}

type StorageBootstrapOptions = {
  dataDir: string
  sqlite: StorageDriver
  resolveDriver?: (backend: RemoteBackend) => Promise<StorageDriver>
  env?: NodeJS.ProcessEnv
  report?: (status: StorageStatus) => void
  onLocked?: () => Promise<void>
}

type Prepared = ReturnType<typeof prepareStorageProfile>
type Close = () => Promise<void>
type Active = { location: StorageLocation; connection: DatabaseConnection; release: Close; close: Close }
type CollectionDigest = { collection: string; count: number; sha256: string }
const pageSize = 128
// This collection is outside the model-name grammar and is excluded from business-data migration.
const generationCollection = '\u0000mas-storage'
const generationMarker = 'generation'
const startupCollections = new Set([generationCollection, '$models', 'initialization', 'builtin-releases', 'plugins', 'plugin-schema', 'plugin-services'])
const noop: Close = async () => {}

function acquireSessionLock(dataDir: string) {
  const lock = new DatabaseSync(resolve(dataDir, 'session.db'))
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE')
  } catch (error) {
    lock.close()
    if ((error as { errcode?: number }).errcode === 5) throw new StorageError('该数据目录已有 MASuzuran 后端在运行')
    throw new StorageError('无法锁定当前 MASuzuran 数据目录')
  }
  return lock
}

function textOrder(left: string, right: string) {
  return Buffer.compare(Buffer.from(left), Buffer.from(right))
}

function tupleOrder(left: StorageCursor, right: StorageCursor) {
  return textOrder(left.collection, right.collection) || textOrder(left.id, right.id)
}

async function* pages(connection: DatabaseConnection, limit = pageSize) {
  let after: StorageCursor | undefined
  while (true) {
    const batch = await connection.scan(after, limit)
    if (batch.length > limit) throw new StorageError('数据库驱动返回了无效的数据分页')
    if (!batch.length) return
    for (const { collection, row } of batch) {
      if (typeof collection !== 'string' || typeof row?.id !== 'string') throw new StorageError('数据库记录缺少有效标识')
      const cursor = { collection, id: row.id }
      if (after && tupleOrder(cursor, after) <= 0) throw new StorageError('数据库扫描顺序无效')
      after = cursor
    }
    yield batch
  }
}

async function hasBusinessRecords(connection: DatabaseConnection) {
  for await (const batch of pages(connection, 16)) {
    if (batch.some(({ collection }) => !startupCollections.has(collection))) return true
  }
  return false
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const source = value as Record<string, unknown>
  return `{${Object.keys(source).sort(textOrder).map(key => `${JSON.stringify(key)}:${canonicalJson(source[key])}`).join(',')}}`
}

async function digests(connection: DatabaseConnection, copy?: (batch: StoredRecord[]) => Promise<void>) {
  const result: CollectionDigest[] = []
  let current: { collection: string; count: number; hash: Hash } | undefined
  const complete = () => {
    if (current) result.push({ collection: current.collection, count: current.count, sha256: current.hash.digest('hex') })
  }
  for await (const batch of pages(connection)) {
    const records = batch.filter(({ collection }) => collection !== generationCollection)
    for (const { collection, row } of records) {
      if (current?.collection !== collection) {
        complete()
        current = { collection, count: 0, hash: createHash('sha256') }
      }
      current.count++
      current.hash.update(canonicalJson(row)).update('\n')
    }
    if (copy && records.length) await copy(records)
  }
  complete()
  return result
}

async function clearCandidate(connection: DatabaseConnection) {
  for await (const batch of pages(connection)) {
    await connection.transaction(async tx => {
      for (const { collection, row } of batch) await tx.remove(collection, row.id)
    })
  }
}

async function targetDigests(driver: StorageDriver, options: Record<string, unknown>, candidate: string | undefined) {
  const generations = [...new Set(await driver.generations(options))].sort(textOrder)
  const existing: { generation: string; collections: CollectionDigest[] }[] = []
  for (const generation of generations) {
    if (generation === candidate) continue
    if (!validGeneration.test(generation)) throw new StorageError('目标数据库中存在无法识别的数据版本')
    const connection = await driver.connect(options, generation)
    try {
      const collections = await digests(connection)
      existing.push({ generation, collections })
    } finally {
      await connection.close()
    }
  }
  return existing
}

function publicLocation(location: StorageLocation) {
  return { backend: location.profile.backend, profile: location.profile.name, generation: location.generation }
}

async function retainSource(dataDir: string, location: StorageLocation, at: string) {
  const directory = resolve(dataDir, 'storage-snapshots')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = resolve(directory, `${location.identity}-${location.generation}.json`)
  await writeStorageFile(path, `${JSON.stringify({ version: 1, retainedAt: at, location }, null, 2)}\n`)
}

function storageStatus(location: StorageLocation, phase: StorageStatus['phase'], fields: Partial<StorageStatus> = {}): StorageStatus {
  return { backend: location.profile.backend, profile: location.profile.name, phase, ...fields }
}

const publicDriverErrors = new Set([
  'MongoDB 存储需要支持事务的副本集或分片集群',
  '该 MongoDB 命名空间已被另一个 Cordis 实例占用',
  '该数据库命名空间已被另一个 Cordis 实例占用',
])

function failMessage(error: unknown, fallback: string) {
  if (error instanceof StorageError || error instanceof Error && publicDriverErrors.has(error.message)) return error.message
  return fallback
}

export async function openStorage({ dataDir, sqlite, resolveDriver = backend => loadStorageDriver(dataDir, backend),
  env = process.env, report, onLocked }: StorageBootstrapOptions) {
  dataDir = resolve(dataDir)
  await mkdir(dataDir, { recursive: true })
  const lock = acquireSessionLock(dataDir)
  const statePath = resolve(dataDir, 'storage-state.json')
  const emit = (status: StorageStatus) => {
    try { report?.(status) } catch { /* Status observers cannot interrupt a migration. */ }
  }
  const save = (state: StorageState) => writeStorageFile(statePath, `${JSON.stringify(state, null, 2)}\n`)
  const drivers = new Map<RemoteBackend, Promise<StorageDriver>>()
  const driverFor = async (profile: StorageProfile) => {
    const { backend } = profile
    if (backend === 'sqlite') return sqlite
    if (!drivers.has(backend)) drivers.set(backend, resolveDriver(backend))
    const driver = await drivers.get(backend)!
    if (driver.backend !== backend) throw new StorageError('数据库驱动与指定类型不匹配')
    return driver
  }
  const prepare = (profile: StorageProfile) => prepareStorageProfile(dataDir, profile, env)
  const keepConnection = (location: StorageLocation, connection: DatabaseConnection, release: Close): Active => ({
    location, connection, release, async close() {
      try { await connection.close() } finally { await release() }
    },
  })
  let active: Active | undefined
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    try { await active?.close() } finally { lock.close() }
  }

  try {
    await onLocked?.()
    let state = await readStorageState(statePath)
    const legacy = prepare(defaultStorageProfile())
    const prior: StorageLocation = state.active ?? { profile: legacy.profile, identity: legacy.identity, generation: 'legacy' }
    let configured: Awaited<ReturnType<typeof readStorageConfig>> | undefined
    let desired: Prepared | undefined
    let configurationError: string | undefined
    try {
      configured = await readStorageConfig(dataDir)
      desired = prepare(configured.profile)
    } catch (error) {
      configurationError = failMessage(error, '无法读取数据库配置')
    }

    let fresh = false
    let sourceFailure: StorageError | undefined
    let sourceRelease = noop
    try {
      const current = desired?.identity === prior.identity ? desired : prepare(prior.profile)
      if (current.identity !== prior.identity) throw new StorageError('当前数据库连接所指向的数据库已改变')
      const driver = await driverFor(current.profile)
      sourceRelease = await driver.lease?.(current.options) ?? noop
      if (state.active && current.profile.backend === 'sqlite' &&
          !(await driver.generations(current.options)).includes(prior.generation)) {
        throw new StorageError('当前 SQLite 数据文件已丢失')
      }
      const location = { ...prior, profile: current.profile }
      active = keepConnection(location, await driver.connect(current.options, prior.generation), sourceRelease)
      if (current.profile.backend !== 'sqlite') {
        const marker = await active.connection.get(generationCollection, generationMarker)
        if (marker?.generation !== prior.generation) throw new StorageError('当前数据库中的活动数据版本已丢失')
      }
      fresh = !await hasBusinessRecords(active.connection)
      if (!state.active || JSON.stringify(location.profile) !== JSON.stringify(state.active.profile)) {
        state = { ...state, active: location }
        await save(state)
      }
    } catch (error) {
      if (active) await active.close().catch(() => {})
      else await sourceRelease().catch(() => {})
      active = undefined
      const message = failMessage(error, '请检查连接、驱动及运行权限')
      sourceFailure = new StorageError(`无法打开当前数据库 ${prior.profile.name}。${message}`)
      if (!configured?.restoreGeneration || !desired) throw sourceFailure
    }

    const result = (status: StorageStatus) => {
      const reported: StorageStatus = { ...status, lastSwitch: state.lastSwitch }
      emit(reported)
      if (!active) throw sourceFailure ?? new StorageError('无法打开当前数据库')
      return { connection: active.connection, status: reported, fresh, close }
    }
    const source = active
    const from = source?.location ?? prior
    const restoreGeneration = configured?.restoreGeneration
    const requestedConfirmation = configured?.confirmation
    if (configurationError) return result(storageStatus(from, 'failed', { message: configurationError }))
    const restored = restoreGeneration && restoreGeneration === state.lastSwitch?.restoreGeneration &&
      state.lastSwitch.to.generation === from.generation && requestedConfirmation &&
      state.confirmedRestore === hashStorageIdentity(requestedConfirmation)
    const sameLocation = desired?.identity === from.identity
    if (!desired || sameLocation && (!restoreGeneration || source && restored)) return result(storageStatus(from, 'ready'))

    const target = desired.profile.name
    let targetGenerations: string[] | undefined
    let destination: DatabaseConnection | undefined
    let archive: DatabaseConnection | undefined
    let release = noop
    try {
      const driver = await driverFor(desired.profile)
      release = sameLocation && source ? source.release : await driver.lease?.(desired.options) ?? noop
      let generation = state.pending[desired.identity]
      const existing = await targetDigests(driver, desired.options, generation)
      targetGenerations = existing.map(entry => entry.generation)
      const retained = restoreGeneration ? existing.find(entry => entry.generation === restoreGeneration) : undefined
      if (restoreGeneration) {
        if (!retained) throw new StorageError('目标数据库中找不到指定的保留版本')
        if (sameLocation && restoreGeneration === from.generation && source) {
          throw new StorageError('指定的数据版本已在使用')
        }
      }
      if (restoreGeneration || existing.some(entry => entry.collections.length > 0)) {
        const confirmation = hashStorageIdentity([from.identity, from.generation, desired.identity, restoreGeneration ?? null, existing])
        if (requestedConfirmation !== confirmation) {
          return result(storageStatus(from, 'needs-confirmation', { target, targetGenerations, confirmOverwrite: confirmation,
            message: restoreGeneration
              ? '将确认值填入 storage.yml 的 confirmOverwrite 后重启，将从保留版本恢复出一个新版本。'
              : '目标数据库已有数据。将确认值填入 storage.yml 的 confirmOverwrite 后重启，现有目标数据将保留在原数据版本中。' }))
        }
      }
      if (!generation) {
        generation = randomUUID()
        state = { ...state, pending: { ...state.pending, [desired.identity]: generation } }
        await save(state)
      }
      emit(storageStatus(from, 'migrating', { target, message: '正在复制数据库记录' }))
      if (retained) archive = await driver.connect(desired.options, retained.generation)
      const input = archive ?? source!.connection
      destination = await driver.connect(desired.options, generation)
      await clearCandidate(destination)
      const candidate = destination
      const expected = await digests(input, batch => candidate.transaction(async tx => {
        for (const { collection, row } of batch) await tx.put(collection, row)
      }))
      if (retained && JSON.stringify(expected) !== JSON.stringify(retained.collections)) {
        throw new StorageError('目标保留版本在恢复过程中发生改变')
      }
      emit(storageStatus(from, 'migrating', { target, message: '正在验证迁移数据' }))
      const actual = await digests(candidate)
      if (JSON.stringify(expected) !== JSON.stringify(actual)) throw new StorageError('迁移校验失败，目标记录数或摘要与源数据库不符')
      if (desired.profile.backend !== 'sqlite') {
        await candidate.put(generationCollection, { id: generationMarker, generation })
        const marker = await candidate.get(generationCollection, generationMarker)
        if (marker?.generation !== generation) throw new StorageError('无法验证目标数据库的数据版本')
      }
      const location: StorageLocation = { profile: desired.profile, identity: desired.identity, generation }
      const pending = { ...state.pending }
      delete pending[desired.identity]
      const at = new Date().toISOString()
      const lastSwitch = { at, from: publicLocation(from), to: publicLocation(location), restoreGeneration }
      const next: StorageState = { version: 1, active: location, pending, lastSwitch,
        confirmedRestore: restoreGeneration && requestedConfirmation ? hashStorageIdentity(requestedConfirmation) : undefined }
      await retainSource(dataDir, from, at)
      await save(next)
      state = next
      fresh = !actual.some(({ collection }) => !startupCollections.has(collection))
      active = keepConnection(location, candidate, release)
      await (sameLocation ? source?.connection.close() : source?.close())?.catch(() => {})
      return result(storageStatus(active.location, 'switched', { target, targetGenerations,
        message: restoreGeneration ? '数据库已从保留版本恢复至新版本' : '数据库切换完成，原数据库已保留' }))
    } catch (error) {
      if (error === sourceFailure) throw error
      return result(storageStatus(from, 'failed', { target, targetGenerations,
        message: failMessage(error, '数据库切换失败，请检查目标连接、驱动及运行权限') }))
    } finally {
      await archive?.close().catch(() => {})
      if (active === source) {
        await destination?.close().catch(() => {})
        if (!sameLocation || !source) await release().catch(() => {})
      }
    }
  } catch (error) {
    await close().catch(() => {})
    throw error instanceof StorageError ? error : new StorageError('无法初始化数据库')
  }
}
