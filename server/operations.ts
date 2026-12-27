import type { AccessLevel } from './access-policy.ts'
import type { Field } from './fields.ts'
import { describeSchema, Schema, type SchemaNode } from './schema.ts'

// What operations tell about themselves, for MCP and workflows (docs/contracts/capabilities.md §2.1, §2.3).

/** What `invoke` reaches. An option source is a query that takes an OptionQuery. */
export type OperationKind = 'query' | 'action' | 'option' | 'download'
/**
 * read: only reads. write: changes settings that can be changed back. run: starts or stops tasks and occupies devices.
 * destructive: removes or overwrites for good. host: runs code, installs programs or triggers a power action on the host.
 */
export type OperationEffect = 'read' | 'write' | 'run' | 'destructive' | 'host'
const effects: readonly OperationEffect[] = ['read', 'write', 'run', 'destructive', 'host']
export type JsonSchema = { [key: string]: unknown }

/** Describes one query, action or download of a scope. Texts are Chinese. */
export type OperationSpec = {
  name: string
  category?: string
  /** What it does, when to use it and what follows from it. */
  description?: string
  /** The input fields. Actions with a form do without: the host derives them from the fields the caller may change. */
  params?: Schema
  /** What it returns. */
  output?: string
  /** The worst that can happen. 'read' for queries and downloads and 'write' for actions when left out. */
  effect?: OperationEffect
  /**
   * For guards that are functions: the lowest level whose list of operations includes this one, 4 when left out. Only for
   * the list, whether a call is allowed is still up to the guard.
   */
  listedFrom?: AccessLevel
  /** Also offered to workflows, which call it as an administrator. */
  workflow?: true
}

export type OperationEntry = {
  id: string
  kind: OperationKind
  name?: string
  category?: string
  description?: string
  params?: JsonSchema
  output?: string
  effect: OperationEffect
}

export type AccessibleAccount = { scriptId: string; script: string; accountId: string; account: string; edit: boolean; run: boolean }
/** What a caller can reach right now. For finding things: every call is checked again. */
export type Capabilities = {
  level: AccessLevel
  /** The game accounts the caller may work with. 'all' stands for every one. */
  accounts: 'all' | AccessibleAccount[]
  pages: { id: string; title: string; path: string; description?: string }[]
  operations: OperationEntry[]
}

export function checkOperation(id: string, spec: OperationSpec) {
  if (!spec.name?.trim()) throw new Error(`操作说明缺少名称: ${id}`)
  if (spec.effect !== undefined && !effects.includes(spec.effect)) throw new Error(`操作说明的影响无效: ${id}`)
  if (spec.listedFrom !== undefined && ![1, 2, 3, 4, 5].includes(spec.listedFrom)) throw new Error(`操作说明的 listedFrom 无效: ${id}`)
}

/** The effect of an operation, with or without a description. */
export function operationEffect(kind: OperationKind, spec?: OperationSpec): OperationEffect {
  return spec?.effect ?? (kind === 'action' ? 'write' : 'read')
}

const scalar = (value: unknown) => value === null || ['string', 'number', 'boolean'].includes(typeof value)

function nodeParams(node: SchemaNode, nodes: Map<number | string, SchemaNode>, open: ReadonlySet<SchemaNode>): JsonSchema | undefined {
  const target = node.type === 'ref' && node.ref !== undefined ? nodes.get(node.ref) : node
  if (!target || open.has(target)) return {}
  const meta = target.meta ?? {}
  if (meta.hidden === true) return
  const inside = new Set([...open, target])
  const child = (item: SchemaNode | undefined) => item && nodeParams(item, nodes, inside) || {}
  const secret = ['secret', 'password'].includes(String(meta.role))
  const result: JsonSchema = {}
  const text = typeof meta.description === 'string' ? meta.description : undefined
  if (text) result.description = text
  // Schemastery gives every object and list an empty default, which says nothing.
  const { default: preset } = meta
  if (!secret && preset !== undefined && !(preset && typeof preset === 'object' && !Object.keys(preset).length)) result.default = preset
  if (secret) result.writeOnly = true
  switch (target.type) {
    case 'string':
      result.type = 'string'
      if (typeof meta.min === 'number') result.minLength = meta.min
      if (typeof meta.max === 'number') result.maxLength = meta.max
      break
    case 'number':
      result.type = meta.step === 1 ? 'integer' : 'number'
      if (typeof meta.min === 'number') result.minimum = meta.min
      if (typeof meta.max === 'number') result.maximum = meta.max
      break
    case 'boolean': result.type = 'boolean'; break
    case 'const': result.const = target.value; break
    case 'array': Object.assign(result, { type: 'array', items: child(target.inner) }); break
    case 'tuple': Object.assign(result, { type: 'array', prefixItems: (target.list ?? []).map(child) }); break
    case 'dict': Object.assign(result, { type: 'object', additionalProperties: child(target.inner) }); break
    case 'object': {
      const properties = Object.entries(target.dict ?? {}).flatMap(([key, item]) => {
        const described = nodeParams(item, nodes, inside)
        return described ? [[key, described] as const] : []
      })
      const required = properties.filter(([key]) => target.dict![key].meta?.required === true).map(([key]) => key)
      Object.assign(result, { type: 'object', properties: Object.fromEntries(properties), ...required.length ? { required } : {} })
      break
    }
    case 'union': {
      const branches = target.list ?? []
      if (branches.length && branches.every(item => item.type === 'const' && scalar(item.value))) {
        result.enum = branches.map(item => item.value)
        const labels = branches.flatMap(item => typeof item.meta?.description === 'string' ? [`${item.value}：${item.meta.description}`] : [])
        if (labels.length) result.description = [text, labels.join('；')].filter(Boolean).join('。')
      } else result.anyOf = branches.map(child)
      break
    }
    case 'intersect': result.allOf = (target.list ?? []).map(child); break
    case 'transform': return { ...child(target.inner), ...result }
  }
  return result
}

/** The input of an operation from its `params`. */
export function schemaParams(schema: Schema): JsonSchema {
  const root = describeSchema(schema)
  const nodes = new Map<number | string, SchemaNode>()
  const walk = (node?: SchemaNode) => {
    if (!node || node.type === 'ref') return
    if (node.id !== undefined) nodes.set(node.id, node)
    walk(node.inner)
    walk(node.key)
    node.list?.forEach(walk)
    Object.values(node.dict ?? {}).forEach(walk)
  }
  walk(root)
  return nodeParams(root, nodes, new Set()) ?? {}
}

function fieldParam(field: Field): JsonSchema {
  const notes = [field.label, field.hint, field.inherit !== undefined ? `留空表示${field.inherit}` : undefined,
    field.source ? `可选值来自选项源 ${field.source}${field.sourceBy || field.sourceInputs?.length
      ? `，查询时在 values 里带上 ${[field.sourceBy, ...field.sourceInputs ?? []].filter(Boolean).join('、')}` : ''}` : undefined,
    field.patternHint]
  const result: JsonSchema = {}
  const choices = field.options?.filter(option => !option.disabled)
  const closed = !!choices?.length && !field.allowCustom && !field.source
  const listed = choices?.length ? choices.map(option => option.label === String(option.value) ? option.label : `${option.value}（${option.label}）`).join('、') : undefined
  switch (field.kind ?? 'text') {
    case 'number':
      Object.assign(result, { type: field.step !== undefined && Number.isInteger(field.step) && Number.isInteger(field.min ?? 0) ? 'integer' : 'number',
        ...field.min !== undefined ? { minimum: field.min } : {}, ...field.max !== undefined ? { maximum: field.max } : {} })
      break
    case 'boolean': result.type = 'boolean'; break
    case 'select':
      if (closed) result.enum = choices.map(option => option.value)
      else result.type = ['string', 'number', 'boolean']
      if (listed) notes.push(`选项：${listed}`)
      break
    case 'multiselect':
      Object.assign(result, { type: 'array', items: closed ? { enum: choices.map(option => option.value) } : { type: 'string' } })
      if (listed) notes.push(`选项：${listed}`)
      break
    case 'json-object': case 'form': result.type = ['object', 'string']; break
    case 'list': result.type = ['array', 'string']; break
    case 'json': break
    case 'archive': Object.assign(result, { type: 'string', contentEncoding: 'base64' }); break
    case 'color': Object.assign(result, { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' }); break
    case 'textarea': result.type = ['string', 'array']; result.items = { type: 'string' }; break
    default:
      result.type = 'string'
      if (field.maxLength !== undefined) result.maxLength = field.maxLength
      if (field.pattern) result.pattern = `^(?:${field.pattern})$`
  }
  // An override field left empty keeps the setting of the script.
  if (field.inherit !== undefined) {
    if (typeof result.type === 'string') result.type = [result.type, 'null']
    else if (Array.isArray(result.type)) result.type = [...result.type as string[], 'null']
    else if (Array.isArray(result.enum)) result.enum = [...result.enum, null]
  }
  if (field.kind === 'password') result.writeOnly = true
  else if (field.default !== undefined) result.default = field.default
  result.description = notes.flatMap(note => note ? [note.replace(/。$/u, '')] : []).join('。')
  return result
}

/** The input of an action from the form that submits to it. `fields` are already limited to what the caller sees. */
export function fieldParams(fields: readonly Field[], fixed: Readonly<Record<string, unknown>> = {}): JsonSchema {
  const shown = fields.filter(field => !field.readonly && !Object.hasOwn(fixed, field.key))
  const required = [...Object.keys(fixed).filter(key => scalar(fixed[key])), ...shown.filter(field => field.required && field.default === undefined && !field.visibleWhen).map(field => field.key)]
  return { type: 'object', properties: {
    ...Object.fromEntries(Object.entries(fixed).filter(([, value]) => scalar(value)).map(([key, value]) => [key, { const: value }])),
    ...Object.fromEntries(shown.map(field => [field.key, fieldParam(field)])),
  }, ...required.length ? { required } : {} }
}

/** What every option source takes. */
export const optionParams: JsonSchema = { type: 'object', properties: {
  values: { type: 'object', description: '表单里影响选项的当前值，以及 scriptId、accountId' },
  selected: { type: 'array', description: '字段当前的值' },
  refresh: { type: 'boolean', description: '跳过缓存重新读取' },
} }

/** `params` made of text fields: key to description. Those in `optional` may be left out. */
export function textParams(required: Record<string, string>, optional: Record<string, string> = {}): Schema {
  return Schema.object({
    ...Object.fromEntries(Object.entries(required).map(([key, text]) => [key, Schema.string().required().description(text)])),
    ...Object.fromEntries(Object.entries(optional).map(([key, text]) => [key, Schema.string().description(text)])),
  })
}
