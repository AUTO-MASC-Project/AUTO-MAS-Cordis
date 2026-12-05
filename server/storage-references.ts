import { DatabaseReferenceError, type DatabaseConnection, type DatabaseSession, type ModelReference, type ReferenceConflict, type Row } from './database.ts'

type Path = { field: string; array: boolean; member?: string }
type Rule = ModelReference & { source: string; primary: Path; fallback?: Path }
type Changes = Map<string, Map<string, Row | undefined>>

// References may point through a scalar field, an array of IDs, or an array of records.
function parsePath(path: string): Path {
  const match = typeof path === 'string' && /^([\w-]+)(?:(\[\])(?:\.([\w-]+))?)?$/u.exec(path)
  if (!match) throw new Error(`数据库引用字段路径无效：${path}`)
  return { field: match[1], array: !!match[2], member: match[3] }
}

async function readRules(session: DatabaseSession): Promise<Rule[]> {
  const rules: Rule[] = []
  for (const model of await session.list('$models')) {
    if (model.references === undefined) continue
    if (!Array.isArray(model.references)) throw new Error('数据库模型引用声明必须是数组')
    for (const ref of model.references as ModelReference[]) {
      if (!ref || typeof ref.target !== 'string' || !/^[\w.:-]{1,128}$/u.test(ref.target)) {
        throw new Error(`数据库模型 ${model.id} 的引用目标无效`)
      }
      if ([ref.sourceLabel, ref.targetLabel].some(label => label !== undefined && typeof label !== 'string')) {
        throw new Error(`数据库模型 ${model.id} 的引用名称无效`)
      }
      rules.push({ ...ref, source: model.id, primary: parsePath(ref.path),
        fallback: ref.fallbackPath === undefined ? undefined : parsePath(ref.fallbackPath) })
    }
  }
  return rules
}

function* references(row: Row, rule: Rule, strict: boolean) {
  const primary = Object.hasOwn(row, rule.primary.field) ? row[rule.primary.field] : undefined
  const path = primary == null && rule.fallback ? rule.fallback : rule.primary
  const value = Object.hasOwn(row, path.field) ? row[path.field] : undefined
  if (value == null) return
  const owner = `${rule.sourceLabel ?? rule.source}「${typeof row.name === 'string' && row.name || row.id}」`
  const invalid = () => new Error(`数据库引用格式无效：${owner} 的 ${path.field}`)
  if (path.array && !Array.isArray(value)) {
    if (strict) throw invalid()
    return
  }
  const entries: unknown[] = path.array ? value as unknown[] : [value]
  for (const [index, item] of entries.entries()) {
    let id = item
    if (path.member) {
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
    yield { source: rule.source, sourceId: row.id, target: rule.target, targetId: id, targetLabel: rule.targetLabel ?? rule.target,
      location: path.array ? `${owner}第 ${index + 1} 项` : owner,
      path: path.field + (path.array ? `[${index}]` : '') + (path.member ? `.${path.member}` : '') }
  }
}

async function checkReferences(session: DatabaseSession, changes: Changes, rules: Rule[]) {
  const inUse: ReferenceConflict[] = []
  for (const rule of rules) {
    const verified = new Set<string>()
    for (const row of changes.get(rule.source)?.values() ?? []) {
      if (!row) continue
      for (const ref of references(row, rule, true)) {
        const id = ref.targetId
        if (verified.has(id)) continue
        if (!await session.get(rule.target, id)) {
          throw new DatabaseReferenceError('missing', [ref])
        }
        verified.add(id)
      }
    }
    const targets = changes.get(rule.target)
    if (!targets || ![...targets.values()].includes(undefined)) continue
    for (const row of await session.list(rule.source)) {
      for (const ref of references(row, rule, false)) {
        const id = ref.targetId
        if (targets.has(id) && targets.get(id) === undefined) {
          inUse.push(ref)
        }
      }
    }
  }
  if (inUse.length) throw new DatabaseReferenceError('in-use', inUse)
}

export async function referenceTransactions(connection: DatabaseConnection) {
  let rules = await readRules(connection)
  // Serialize commits, including schema changes, across both the async and sync bridges.
  let tail = Promise.resolve()
  function transaction<T>(work: (session: DatabaseSession) => Promise<T>): Promise<T> {
    const result = tail.then(async () => {
      let nextRules = rules
      const value = await connection.transaction(async session => {
        const changes: Changes = new Map()
        function changed(collection: string, id: string, row?: Row) {
          let group = changes.get(collection)
          if (!group) changes.set(collection, group = new Map())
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
        if (changes.has('$models')) nextRules = await readRules(session)
        await checkReferences(session, changes, nextRules)
        return value
      })
      rules = nextRules
      return value
    })
    tail = result.then(() => {}, () => {})
    return result
  }
  return { transaction, drain: () => tail }
}
