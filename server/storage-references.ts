import { DatabaseReferenceError, type DatabaseChange, type DatabaseConnection, type DatabaseSession, type ModelReference,
  type ReferenceAction, type ReferenceConflict, type Row } from './database.ts'

type Path =
  | { kind: 'field'; field: string }
  | { kind: 'array'; field: string; member?: string }
  | { kind: 'deep'; field: string; member: string }
type Rule = { source: string; target: string; primary: Path; fallback?: Path; onDelete: ReferenceAction; clear: string[]
  sourceLabel: string; targetLabel: string }
type Found = ReferenceConflict & { rule: Rule; via: Path; index?: number }
type Changes = Map<string, Map<string, Row | undefined>>

const actions = new Set<unknown>(['restrict', 'cascade', 'detach'])
const cascadeLimit = 10_000

export function parseReferencePath(path: string): Path {
  const deep = typeof path === 'string' && /^([\w-]+)\.\*\*\.([\w-]+)$/u.exec(path)
  if (deep) return { kind: 'deep', field: deep[1], member: deep[2] }
  const match = typeof path === 'string' && /^([\w-]+)(?:(\[\])(?:\.([\w-]+))?)?$/u.exec(path)
  if (!match) throw new Error(`数据库引用字段路径无效：${path}`)
  return match[2] ? { kind: 'array', field: match[1], member: match[3] } : { kind: 'field', field: match[1] }
}

/** Checks a declaration before it is persisted, so invalid references fail where the model is registered. */
export function checkReference(source: string, ref: ModelReference) {
  if (!ref || typeof ref !== 'object' || typeof ref.target !== 'string' || !/^[\w.:-]{1,128}$/u.test(ref.target)) {
    throw new Error(`数据库模型 ${source} 的引用目标无效`)
  }
  const primary = parseReferencePath(ref.path)
  const fallback = ref.fallbackPath === undefined ? undefined : parseReferencePath(ref.fallbackPath)
  const onDelete = ref.onDelete ?? 'restrict'
  if (!actions.has(onDelete)) throw new Error(`数据库模型 ${source} 的删除策略无效`)
  if (ref.clear !== undefined && (!Array.isArray(ref.clear) || ref.clear.some(field => typeof field !== 'string' || !/^[\w-]+$/u.test(field)))) {
    throw new Error(`数据库模型 ${source} 的引用清理字段无效`)
  }
  for (const path of [primary, fallback]) {
    if (onDelete === 'detach' && path?.kind === 'deep') throw new Error(`数据库模型 ${source} 的嵌套引用不能使用 detach`)
    if (path?.field === 'id' && onDelete === 'detach') throw new Error(`数据库模型 ${source} 的 ID 引用不能使用 detach`)
  }
  if (ref.clear?.length && (onDelete !== 'detach' || primary.kind !== 'field')) throw new Error(`数据库模型 ${source} 的清理字段只用于标量 detach 引用`)
  return { primary, fallback, onDelete, clear: ref.clear ?? [] }
}

async function readRules(session: DatabaseSession): Promise<Rule[]> {
  const models = await session.list('$models')
  const labels = new Map(models.map(model => [model.id, typeof model.label === 'string' ? model.label : model.id]))
  const rules: Rule[] = []
  for (const model of models) {
    if (model.references === undefined) continue
    if (!Array.isArray(model.references)) throw new Error('数据库模型引用声明必须是数组')
    for (const ref of model.references as ModelReference[]) {
      rules.push({ ...checkReference(model.id, ref), source: model.id, target: ref.target,
        sourceLabel: labels.get(model.id) ?? model.id, targetLabel: labels.get(ref.target) ?? ref.target })
    }
  }
  return rules
}

function* deepIds(value: unknown, member: string, trail: string): Generator<[string, unknown]> {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) yield* deepIds(item, member, `${trail}[${index}]`)
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === member && (typeof item === 'string' || item == null)) yield [`${trail}.${key}`, item]
      else yield* deepIds(item, member, `${trail}.${key}`)
    }
  }
}

function* references(row: Row, rule: Rule, strict: boolean): Generator<Found> {
  const primary = Object.hasOwn(row, rule.primary.field) ? row[rule.primary.field] : undefined
  const path = primary == null && rule.fallback ? rule.fallback : rule.primary
  const value = Object.hasOwn(row, path.field) ? row[path.field] : undefined
  if (value == null) return
  const owner = `${rule.sourceLabel}「${typeof row.name === 'string' && row.name || row.id}」`
  const invalid = () => new Error(`数据库引用格式无效：${owner} 的 ${path.field}`)
  const found = (id: string, at: string, location: string, index?: number): Found => ({ source: rule.source, sourceId: row.id,
    target: rule.target, targetId: id, targetLabel: rule.targetLabel, location, path: at, rule, via: path, index })
  if (path.kind === 'deep') {
    for (const [at, id] of deepIds(value, path.member, path.field)) {
      if (typeof id === 'string' && id) yield found(id, at, owner)
    }
    return
  }
  if (path.kind === 'array' && !Array.isArray(value)) {
    if (strict) throw invalid()
    return
  }
  const entries: unknown[] = path.kind === 'array' ? value as unknown[] : [value]
  for (const [index, item] of entries.entries()) {
    let id = item
    if (path.kind === 'array' && path.member) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        if (strict) throw invalid()
        continue
      }
      id = Object.hasOwn(item, path.member) ? (item as Row)[path.member] : undefined
    }
    if (id == null || id === '') continue
    if (typeof id !== 'string') {
      if (strict) throw invalid()
      continue
    }
    if (path.kind === 'array') {
      yield found(id, `${path.field}[${index}]${path.member ? `.${path.member}` : ''}`, `${owner}第 ${index + 1} 项`, index)
    } else yield found(id, path.field, owner)
  }
}

/** Removes the references to `targetId` from `row`. */
function detach(row: Row, rule: Rule, path: Path, targetId: string): Row {
  const next: Row = { ...row }
  if (path.kind === 'field') {
    delete next[path.field]
    for (const field of rule.clear) delete next[field]
    return next
  }
  const list = Array.isArray(row[path.field]) ? row[path.field] as unknown[] : []
  next[path.field] = list.filter(item => (path.kind === 'array' && path.member
    ? item && typeof item === 'object' ? (item as Row)[path.member] : undefined : item) !== targetId)
  return next
}

/**
 * Committed references by target record. Built per source collection on first use and kept current after
 * every commit, so removing a record does not read every collection that may point at it.
 */
class ReferenceIndex {
  private readonly forward = new Map<string, Map<string, string[]>>()
  private readonly reverse = new Map<string, Map<string, Set<string>>>()

  private key(collection: string, id: string) { return `${collection}\u0000${id}` }

  private set(source: string, rules: Rule[], row: Row) {
    const keys = [...new Set(rules.flatMap(rule => [...references(row, rule, false)].map(ref => this.key(ref.target, ref.targetId))))]
    this.forward.get(source)!.set(row.id, keys)
    for (const key of keys) {
      let users = this.reverse.get(key)?.get(source)
      if (!users) {
        if (!this.reverse.has(key)) this.reverse.set(key, new Map())
        this.reverse.get(key)!.set(source, users = new Set())
      }
      users.add(row.id)
    }
  }

  private unset(source: string, id: string) {
    for (const key of this.forward.get(source)?.get(id) ?? []) this.reverse.get(key)?.get(source)?.delete(id)
    this.forward.get(source)?.delete(id)
  }

  async load(session: DatabaseSession, source: string, rules: Rule[]) {
    if (this.forward.has(source)) return
    this.forward.set(source, new Map())
    try {
      for (const row of await session.list(source)) this.set(source, rules, row)
    } catch (error) {
      this.drop(source)
      throw error
    }
  }

  users(source: string, target: string, id: string) {
    return [...this.reverse.get(this.key(target, id))?.get(source) ?? []]
  }

  apply(changes: Changes, rules: Rule[]) {
    for (const [source, rows] of changes) {
      if (!this.forward.has(source)) continue
      const own = rules.filter(rule => rule.source === source)
      for (const [id, row] of rows) {
        this.unset(source, id)
        if (row) this.set(source, own, row)
      }
    }
  }

  drop(source?: string) {
    if (source === undefined) {
      this.forward.clear()
      this.reverse.clear()
      return
    }
    for (const id of [...this.forward.get(source)?.keys() ?? []]) this.unset(source, id)
    this.forward.delete(source)
  }
}

async function enforce(session: DatabaseSession, changes: Changes, rules: Rule[], index: ReferenceIndex,
  write: (collection: string, id: string, row?: Row) => Promise<void>) {
  const inUse: Found[] = []
  const handled = new Set<string>()
  for (let round = 0; ; round++) {
    if (round > cascadeLimit) throw new Error('数据库引用级联层级过深')
    const removed = [...changes].flatMap(([collection, rows]) => [...rows].filter(([id, row]) => !row && !handled.has(`${collection}\u0000${id}`))
      .map(([id]) => ({ collection, id })))
    if (!removed.length) break
    for (const { collection, id } of removed) {
      handled.add(`${collection}\u0000${id}`)
      for (const rule of rules.filter(item => item.target === collection)) {
        await index.load(session, rule.source, rules.filter(item => item.source === rule.source))
        const candidates = new Set([...index.users(rule.source, collection, id), ...changes.get(rule.source)?.keys() ?? []])
        for (const sourceId of candidates) {
          const row = await session.get(rule.source, sourceId)
          if (!row) continue
          const found = [...references(row, rule, false)].filter(ref => ref.targetId === id)
          if (!found.length) continue
          if (rule.onDelete === 'restrict') inUse.push(...found)
          else if (rule.onDelete === 'cascade') await write(rule.source, sourceId)
          else await write(rule.source, sourceId, detach(row, rule, found[0].via, id))
        }
      }
    }
  }
  if (inUse.length) throw new DatabaseReferenceError('in-use', inUse.map(({ rule: _rule, via: _via, index: _index, ...conflict }) => conflict))
  for (const rule of rules) {
    const verified = new Set<string>()
    for (const row of changes.get(rule.source)?.values() ?? []) {
      if (!row) continue
      for (const ref of references(row, rule, true)) {
        if (verified.has(ref.targetId)) continue
        if (!await session.get(rule.target, ref.targetId)) {
          const { rule: _rule, via: _via, index: _index, ...conflict } = ref
          throw new DatabaseReferenceError('missing', [conflict])
        }
        verified.add(ref.targetId)
      }
    }
  }
}

export type ReferenceCommit<T> = { value: T; changes: DatabaseChange[] }

/**
 * Serializes commits and applies the persisted reference rules to each of them. Returns, with the result,
 * every record the commit changed, including those changed by `cascade` and `detach`.
 */
export async function referenceTransactions(connection: DatabaseConnection) {
  let rules = await readRules(connection)
  const index = new ReferenceIndex()
  let tail = Promise.resolve()
  function transaction<T>(work: (session: DatabaseSession) => Promise<T>): Promise<ReferenceCommit<T>> {
    const result = tail.then(async () => {
      let nextRules = rules
      const changes: Changes = new Map()
      const value = await connection.transaction(async session => {
        function changed(collection: string, id: string, row?: Row) {
          let group = changes.get(collection)
          if (!group) changes.set(collection, group = new Map())
          group.delete(id)
          group.set(id, row)
        }
        const tracked = Object.assign(Object.create(session) as DatabaseSession, {
          async put(collection: string, row: Row) {
            await session.put(collection, row)
            changed(collection, row.id, row)
          },
          async remove(collection: string, id: string) {
            await session.remove(collection, id)
            changed(collection, id)
          },
        })
        const value = await work(tracked)
        if (changes.has('$models')) {
          nextRules = await readRules(session)
          index.drop()
        }
        await enforce(session, changes, nextRules, index, async (collection, id, row) => {
          if (row) await tracked.put(collection, row)
          else await tracked.remove(collection, id)
        })
        return value
      }).catch(error => {
        // The index may have read records of the failed transaction.
        index.drop()
        throw error
      })
      rules = nextRules
      index.apply(changes, rules)
      return { value, changes: [...changes].flatMap(([collection, rows]) => [...rows].map(([id, row]) => row ? { collection, id, row } : { collection, id })) }
    })
    tail = result.then(() => {}, () => {})
    return result
  }
  return { transaction, drain: () => tail }
}
