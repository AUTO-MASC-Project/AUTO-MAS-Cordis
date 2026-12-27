import type { AccessPrincipal } from './access.ts'
import type { DatabaseQuery, MasDatabase } from './database.ts'
import { isSealed } from './field-secrets.ts'
import { Schema, type SchemaNode } from './schema.ts'
import type { Row } from './storage.ts'
import type { Field, Input, OperationSpec, UiRegistry } from './ui.ts'
import { workflowLimits } from './workflow-model.ts'
import type { WorkflowNodeRegistry, WorkflowNodeSpec } from './workflow-nodes.ts'

/** Workflows act for whoever built them, and only administrators can build them. */
const administrator: AccessPrincipal = { role: 'admin', level: 5 }
const category = '宿主数据'
/** Stands in for a credential when a record is read, and means "keep what is stored" when it is written back. */
export const maskedValue = '••••••'

type Log = (line: string) => void
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? 'null')

/** A list that would exceed the value limit keeps its leading items, and the step log says so. */
function fit(value: unknown, log: Log): unknown {
  if (!Array.isArray(value) || size(value) <= workflowLimits.valueBytes) return value
  const kept = [...value]
  while (kept.length && size(kept) > workflowLimits.valueBytes) kept.splice(Math.max(0, kept.length - Math.max(1, Math.ceil(kept.length / 4))))
  log(`结果超过 64 KiB，只保留了前 ${kept.length} 项（共 ${value.length} 项）。请缩小条件或只取需要的字段。`)
  return kept
}

/**
 * Turns every operation that a plugin opened to workflows with `workflow: true` in its description into a workflow node, and keeps the set in step
 * with the plugins that are loaded. Returns a function that removes all of them.
 */
export function bridgeWorkflowOperations(ui: UiRegistry, nodes: WorkflowNodeRegistry, warn: (error: unknown) => void): () => void {
  const registered = new Map<string, { spec: OperationSpec; dispose(): void }>()
  const sync = () => {
    for (const [id, entry] of registered) {
      if (ui.operationSpecs.get(id) === entry.spec) continue
      entry.dispose()
      registered.delete(id)
    }
    for (const [id, method] of ui.operationSpecs) {
      if (!method.workflow || registered.has(id)) continue
      const spec: WorkflowNodeSpec = {
        id: `method:${id}`, name: method.name, category: method.category ?? '插件方法', description: method.description,
        fields: method.params, input: { label: '参数' }, output: { label: method.output ?? '返回值' },
        async run({ config, input, log }) {
          // Looked up at call time: the handler belongs to a plugin that may have reloaded since.
          const handler = ui.queries.get(id) ?? ui.actions.get(id)
          if (!handler) throw new Error(`操作 ${id} 现在不可用，提供它的插件可能已停用`)
          if (input !== undefined && input !== null && !isRecord(input)) throw new Error('「参数」需要一个对象，它的键会覆盖积木上的同名字段')
          // A text field left empty on the block means "not given", so the handler applies its own default.
          const fields = Object.fromEntries(Object.entries(isRecord(config) ? config : {}).filter(([, item]) => item !== ''))
          const result = await handler({ ...fields, ...(isRecord(input) ? input : {}) } as Input, administrator)
          return { output: fit(result === undefined ? null : result, log) }
        },
      }
      try { registered.set(id, { spec: method, dispose: nodes.registerNode(spec) }) } catch (error) { warn(error) }
    }
  }
  const stop = ui.watchOperations(sync)
  sync()
  return () => {
    stop()
    for (const entry of registered.values()) entry.dispose()
    registered.clear()
  }
}

// Collections that hold sign-in data or decide what the host loads. Plugin settings have their own nodes, which know each plugin's secret fields.
const closed = /^(?:\$|auth(?:$|[-_.:])|plugin|external-plugins$|webui$|initialization$)|session|token|credential|secret|password/iu
const credentialKey = /pass(?:word|wd)?|secret|token|send-?key|api[-_]?key|authorization|cookie|credential/iu
const hostCollections = ['scripts', 'accounts', 'queues', 'plans', 'runs', 'emulators', 'games', 'workflows', 'workflow-runs', 'workflow-steps'] as const

const operators = new Set(['eq', 'in', 'gt', 'gte', 'lt', 'lte', 'contains'])
type Scalar = string | number | boolean | null
const isScalar = (value: unknown): value is Scalar => value === null || ['string', 'number', 'boolean'].includes(typeof value)

/** The text typed on the block also matches the number or boolean it spells, since stored fields keep their types. */
function typed(text: string): Scalar | { in: Scalar[] } {
  return /^(?:true|false|null|-?\d+(?:\.\d+)?)$/u.test(text.trim()) ? { in: [text, JSON.parse(text.trim()) as Scalar] } : text
}

function collectionOf(config: unknown, input: unknown) {
  const named = isRecord(input) && typeof input.collection === 'string' ? input.collection : isRecord(config) ? config.collection : undefined
  if (typeof named !== 'string' || !named.trim()) throw new Error('请选择集合')
  if (closed.test(named.trim())) throw new Error(`集合 ${named.trim()} 保存登录凭据或插件设置，工作流不能直接读写`)
  return named.trim()
}

/** Replaces credentials at any depth: sealed values, and keys `secret` names (field names that adapters declare as passwords). */
export function maskRecord(value: unknown, secret: (key: string) => boolean): unknown {
  if (Array.isArray(value)) return value.map(item => maskRecord(item, secret))
  if (isSealed(value)) return maskedValue
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, secret(key) && item !== undefined && item !== null && item !== '' ? maskedValue : maskRecord(item, secret)]))
}

/** The record to store: credentials always come from what is already stored, whatever the draft says about them. */
export function unmaskRecord(draft: unknown, stored: unknown, secret: (key: string) => boolean): unknown {
  if (Array.isArray(draft)) return draft.map((item, index) => unmaskRecord(item, Array.isArray(stored) ? stored[index] : undefined, secret))
  if (!isRecord(draft)) return draft
  const previous = isRecord(stored) ? stored : {}
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(draft)) {
    // A sealed value reads as masked, so it can only come back as it is stored.
    if (!secret(key) && !isSealed(previous[key])) result[key] = unmaskRecord(item, previous[key], secret)
    else if (Object.hasOwn(previous, key)) result[key] = previous[key]
  }
  // A credential the draft left out stays as well, including sealed values under keys that are not credential names.
  for (const [key, item] of Object.entries(previous)) if ((secret(key) || isSealed(item)) && !Object.hasOwn(result, key)) result[key] = item
  return result
}

/** A setting nobody has saved yet reads as its default, the way the plugin itself sees it. Private fields stay out. */
function withDefaults(node: SchemaNode | undefined, value: unknown): unknown {
  if (!node || node.meta?.hidden === true || ['secret', 'password'].includes(String(node.meta?.role))) return value
  if (node.type === 'intersect') return (node.list ?? []).reduce<unknown>((result, part) => withDefaults(part, result), value ?? {})
  if (node.type !== 'object') return value === undefined ? node.meta?.default : value
  const result: Record<string, unknown> = { ...(isRecord(value) ? value : {}) }
  for (const [key, child] of Object.entries(node.dict ?? {})) {
    const next = withDefaults(child, result[key])
    if (next !== undefined) result[key] = next
  }
  return result
}

type HostData = {
  database: MasDatabase
  ui: UiRegistry
  /** Form fields of every adapter. Those of kind `password` name the credentials inside script and account records. */
  fields(): Field[]
  changed(): void
}

/** The database with collections named at run time by the workflow, so they are not checked against `MasTables`. */
type AnyCollection = {
  get(collection: string, id: string): Promise<Row | undefined>
  list(collection: string, query?: DatabaseQuery): Promise<Row[]>
  put(collection: string, row: Row): Promise<Row>
  remove(collection: string, id: string): Promise<void>
}
type AnyDatabase = AnyCollection & { transaction<T>(work: (tx: AnyCollection) => Promise<T>): Promise<T> }

/** Nodes that read and write the host's own records and plugin settings. Returns a function that removes them. */
export function registerHostDataNodes(nodes: WorkflowNodeRegistry, host: HostData): () => void {
  const database = host.database as unknown as AnyDatabase
  const secret = (key: string) => credentialKey.test(key) || host.fields().some(field => field.kind === 'password' && field.key === key)
  const collection = Schema.union(hostCollections.map(name => Schema.const(name))).default('scripts').description('集合')
  const id = Schema.string().default('').description('记录 ID')
  const recordId = (config: unknown, input: unknown) => {
    const value = typeof input === 'string' ? input : isRecord(input) && typeof input.id === 'string' ? input.id : isRecord(config) ? config.id : undefined
    if (typeof value !== 'string' || !value.trim()) throw new Error('请填写记录 ID')
    return value.trim()
  }
  const call = async (operation: string, input: Input) => {
    const handler = host.ui.queries.get(operation) ?? host.ui.actions.get(operation)
    if (!handler) throw new Error('插件配置服务不可用')
    return handler(input, administrator)
  }
  const plugins = { key: 'plugin', label: '插件', list: () => {
    const handler = host.ui.queries.get('plugins.list')
    let rows: unknown
    try { rows = handler?.({}, administrator) } catch { rows = [] }
    return (Array.isArray(rows) ? rows : []).filter(isRecord).map(row => ({ value: String(row.id), label: String(row.label ?? row.name ?? row.id) }))
  } }
  const path = Schema.string().default('').description('配置项路径，用点分隔，留空表示整份配置')
  const segments = (config: unknown) => String(isRecord(config) ? config.path ?? '' : '').split('.').map(part => part.trim()).filter(Boolean)
  const pluginConfig = async (config: unknown) => {
    const plugin = isRecord(config) ? String(config.plugin ?? '') : ''
    const detail = await call('plugins.detail', { id: plugin })
    return { plugin, schema: isRecord(detail) ? detail.schema as SchemaNode | undefined : undefined, config: isRecord(detail) && isRecord(detail.config) ? detail.config : {} }
  }

  const specs: WorkflowNodeSpec[] = [
    { id: 'host:db-list', name: '读取集合', category, description: '读出一个集合里的记录。可以只留下某个字段等于给定值的记录，凭据字段显示为占位符。',
      fields: Schema.object({ collection,
        field: Schema.string().default('').description('筛选字段，留空不筛选'), equals: Schema.string().default('').description('等于'),
        only: Schema.string().default('').description('只取这些字段，逗号分隔，留空取全部'),
        limit: Schema.natural().min(1).max(500).default(50).description('最多条数') }),
      input: { label: '条件' }, output: { label: '记录列表' },
      async run({ config, input, log }) {
        const options = config as { field: string; equals: string; only: string; limit: number }
        if (input !== undefined && input !== null && !isRecord(input)) throw new Error('「条件」需要一个对象，写成 { 字段: 值 }')
        const where: NonNullable<DatabaseQuery['where']> = options.field.trim() ? { [options.field.trim()]: typed(options.equals) } : {}
        for (const [key, value] of Object.entries(isRecord(input) ? input : {})) {
          if (key === 'collection') continue
          if (!isScalar(value) && !(isRecord(value) && Object.keys(value).every(name => operators.has(name)))) {
            throw new Error(`条件里「${key}」的值需要是文本、数字、布尔值，或写成 { contains: "…" }、{ gt: 1 } 这样的比较`)
          }
          where[key] = value as NonNullable<DatabaseQuery['where']>[string]
        }
        // Otherwise a credential could be guessed one comparison at a time.
        if (Object.keys(where).some(secret)) throw new Error('不能按凭据字段筛选')
        const only = options.only.split(/[,，\s]+/u).filter(Boolean)
        const rows = await database.list(collectionOf(config, input), {
          ...(Object.keys(where).length ? { where } : {}), ...(only.length ? { fields: [...new Set(['id', ...only])] } : {}), limit: options.limit })
        return { output: fit(maskRecord(rows, secret), log) }
      } },
    { id: 'host:db-get', name: '读取记录', category, description: '按 ID 读出一条记录，不存在时得到空值。凭据字段显示为占位符。',
      fields: Schema.object({ collection, id }), input: { label: 'ID' }, output: { label: '记录' },
      async run({ config, input }) {
        const row = await database.get(collectionOf(config, input), recordId(config, input))
        return { output: row === undefined ? null : maskRecord(row, secret) }
      } },
    { id: 'host:db-put', name: '写入记录', category,
      description: '把一条带 id 的记录写入集合，同 ID 的记录被整条替换。凭据字段始终保留库里的原值。写库不经过对应插件的校验，写错可能让托管或队列无法使用。',
      fields: Schema.object({ collection }), input: { label: '记录' }, output: { label: '写入后的记录' },
      async run({ config, input }) {
        if (!isRecord(input) || typeof input.id !== 'string' || !input.id.trim()) throw new Error('「记录」需要一个带 id 的对象')
        const name = collectionOf(config, undefined)
        const id = input.id
        const next = await database.transaction(async tx => {
          const row = unmaskRecord(input, await tx.get(name, id), secret) as Row
          await tx.put(name, row)
          return row
        })
        host.changed()
        return { output: maskRecord(next, secret) }
      } },
    { id: 'host:db-remove', name: '删除记录', category, description: '按 ID 删除一条记录。删除后不能恢复。',
      fields: Schema.object({ collection, id }), input: { label: 'ID' }, output: { label: '是否删除了记录' },
      async run({ config, input }) {
        const name = collectionOf(config, input)
        const target = recordId(config, input)
        const existed = await database.transaction(async tx => {
          if (await tx.get(name, target) === undefined) return false
          await tx.remove(name, target)
          return true
        })
        host.changed()
        return { output: existed }
      } },
    { id: 'host:config-get', name: '读取配置项', category, description: '读出一个插件的配置。密码、令牌等凭据字段读不到。',
      variants: plugins, fields: Schema.object({ path }), output: { label: '配置值' },
      async run({ config }) {
        const stored = await pluginConfig(config)
        let current = withDefaults(stored.schema, stored.config)
        for (const part of segments(config)) current = isRecord(current) && Object.hasOwn(current, part) ? current[part] : Array.isArray(current) ? current[Number(part)] : undefined
        return { output: current === undefined ? null : current }
      } },
    { id: 'host:config-set', name: '修改配置项', category, description: '修改一个插件的配置项并让它按新配置重新加载。凭据字段保持原值，不能在这里修改。',
      variants: plugins, fields: Schema.object({ path: Schema.string().default('').description('配置项路径，用点分隔') }),
      input: { label: '新的值' }, output: { label: '修改后的配置' },
      async run({ config, input }) {
        const parts = segments(config)
        if (!parts.length) throw new Error('请填写配置项路径')
        if (parts.some(part => secret(part))) throw new Error('凭据字段不能由工作流修改')
        if (input === undefined) throw new Error('请接入新的值')
        const current = await pluginConfig(config)
        // Saving reloads the plugin. Reloading the scheduler would cut off the very run that asked for it.
        if (current.plugin === 'workflow') throw new Error('工作流插件的配置不能由工作流修改，重新加载会打断正在运行的工作流')
        const next = structuredClone(current.config) as Record<string, unknown>
        let cursor = next
        for (const part of parts.slice(0, -1)) {
          if (!isRecord(cursor[part])) cursor[part] = {}
          cursor = cursor[part] as Record<string, unknown>
        }
        cursor[parts.at(-1)!] = input
        await call('plugins.save', { id: current.plugin, config: next })
        const saved = await pluginConfig(config)
        return { output: withDefaults(saved.schema, saved.config) }
      } },
  ]
  const disposers = specs.map(spec => nodes.registerNode(spec))
  return () => { for (const dispose of disposers) dispose() }
}
