import type { Context } from 'cordis'
import { describeSchema, parseConfig, type Schema, type SchemaNode } from './schema.ts'

/** Contract for nodes and triggers that plugins contribute to workflows. See docs/contracts/workflow-nodes.md. */
export type WorkflowNodeSpec = {
  /** Must start with "<plugin id>:", for example 'notification-center:send'. */
  id: string
  name: string
  /** Toolbox group. */
  category: string
  description?: string
  /** Static configuration shown on the block. Only top-level string, number, boolean and constant-union fields are rendered. */
  fields?: Schema
  /** One JSON value socket. */
  input?: { label: string }
  /** Named value sockets, passed to `run` as `inputs`. Use these when a node takes more than one value. */
  inputs?: { key: string; label: string }[]
  /**
   * A choice on the block that brings its own fields, for example a notification channel and its recipient.
   * `list` is read whenever the toolbox is built. Call `refresh()` on the registry when its answer changes.
   * The chosen value arrives in `config` under `key`, next to the fields of that option.
   */
  variants?: { key: string; label: string; list(): WorkflowNodeVariant[] }
  /** When declared, the block offers "store in variable". */
  output?: { label: string }
  /** Defaults to 60 seconds. */
  timeoutMs?: number
  run(args: {
    config: unknown; input: unknown; inputs: Record<string, unknown>; signal: AbortSignal; log(line: string): void
    context: { workflowId: string; runId: string; threadId: string }
    /** Returning `error` records the step as failed with that message while the thread goes on and `output` is still stored. */
  }): Promise<{ output?: unknown; error?: string } | void>
}

export type WorkflowNodeVariant = { value: string; label: string; fields?: Schema }

/** The level a block gives to a notification it sends. Same values as NoticeLevel of the notification contract. */
export type WorkflowNoticeLevel = 'info' | 'success' | 'warning' | 'error'
/** Which of those levels the user lets workflows send. Set in the workflow plugin's settings. */
export type WorkflowNoticePolicy = 'all' | 'warning' | 'error' | 'off'
const noticeFloor: Record<WorkflowNoticePolicy, readonly WorkflowNoticeLevel[]> = {
  all: ['info', 'success', 'warning', 'error'], warning: ['warning', 'error'], error: ['error'], off: [],
}

export type WorkflowTriggerSpec = {
  /** Must start with "<plugin id>:". */
  id: string
  name: string
  category: string
  description?: string
  fields?: Schema
  /** Starts listening. `fire` may be called any number of times until the returned function runs. */
  arm(config: unknown, fire: (payload?: unknown) => void): () => void
}

export type WorkflowNodeSummary = {
  id: string; name: string; category: string; description?: string; fields?: SchemaNode; input?: { label: string }; output?: { label: string }
  inputs?: { key: string; label: string }[]
  variants?: { key: string; label: string; options: { value: string; label: string; fields?: SchemaNode }[] }
}
export type WorkflowTriggerSummary = Pick<WorkflowNodeSummary, 'id' | 'name' | 'category' | 'description' | 'fields'>

const validId = /^[\w.-]{1,64}:[\w.-]{1,64}$/u

function check(spec: { id: string; name: string; category: string }, kind: string) {
  if (!validId.test(spec.id)) throw new Error(`${kind}标识必须是「<插件 ID>:<名称>」：${spec.id}`)
  if (!spec.name?.trim() || !spec.category?.trim()) throw new Error(`${kind} ${spec.id} 缺少名称或分组`)
}

export class WorkflowNodeRegistry {
  private readonly nodeSpecs = new Map<string, WorkflowNodeSpec>()
  private readonly triggerSpecs = new Map<string, WorkflowTriggerSpec>()
  private readonly changed: () => void
  private noticePolicy: WorkflowNoticePolicy = 'all'

  constructor(changed: () => void = () => {}) { this.changed = changed }

  /** Returns a function that removes the node again. Use it as the result of `ctx.effect`. */
  registerNode(spec: WorkflowNodeSpec): () => void {
    check(spec, '工作流节点')
    if (typeof spec.run !== 'function') throw new Error(`工作流节点 ${spec.id} 缺少 run`)
    return this.add(this.nodeSpecs, spec, '工作流节点')
  }

  registerTrigger(spec: WorkflowTriggerSpec): () => void {
    check(spec, '工作流触发器')
    if (typeof spec.arm !== 'function') throw new Error(`工作流触发器 ${spec.id} 缺少 arm`)
    return this.add(this.triggerSpecs, spec, '工作流触发器')
  }

  private add<T extends { id: string }>(map: Map<string, T>, spec: T, kind: string) {
    if (map.has(spec.id)) throw new Error(`${kind}重复注册：${spec.id}`)
    map.set(spec.id, spec)
    this.changed()
    return () => {
      if (map.get(spec.id) !== spec) return
      map.delete(spec.id)
      this.changed()
    }
  }

  node(id: string) { return this.nodeSpecs.get(id) }
  trigger(id: string) { return this.triggerSpecs.get(id) }

  /** Called by the workflow plugin with its setting. */
  setNoticePolicy(policy: WorkflowNoticePolicy) { this.noticePolicy = Object.hasOwn(noticeFloor, policy) ? policy : 'all' }

  /** Workflow notifications bypass the push rules, so a node that sends one asks here first. */
  allowsNotice(level: WorkflowNoticeLevel) { return noticeFloor[this.noticePolicy].includes(level) }

  /** Tells the editor that a node's variants changed. */
  refresh() { this.changed() }

  /** Validates and normalises a block's static configuration. With variants, the chosen option decides which further fields apply. */
  config(spec: { fields?: Schema; variants?: WorkflowNodeSpec['variants'] }, value: unknown): unknown {
    if (!spec.variants) return spec.fields ? parseConfig(spec.fields, value ?? {}) : value ?? {}
    const given = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
    const only = (schema: Schema | undefined) => {
      if (!schema) return {}
      const keys = Object.keys(describeSchema(schema).dict ?? {})
      return parseConfig(schema, Object.fromEntries(keys.filter(key => Object.hasOwn(given, key)).map(key => [key, given[key]]))) as Record<string, unknown>
    }
    const chosen = given[spec.variants.key]
    const variant = spec.variants.list().find(item => item.value === chosen)
    if (!variant) throw new Error(chosen ? `「${spec.variants.label}」选择的 ${String(chosen)} 现在不可用` : `请选择「${spec.variants.label}」`)
    return { ...only(spec.fields), ...only(variant.fields), [spec.variants.key]: variant.value }
  }

  nodes(): WorkflowNodeSummary[] {
    return [...this.nodeSpecs.values()].map(({ id, name, category, description, fields, input, output, inputs, variants }) => ({
      id, name, category, description, fields: fields && describeSchema(fields), input, output, inputs,
      variants: variants && { key: variants.key, label: variants.label,
        options: variants.list().map(item => ({ value: item.value, label: item.label, fields: item.fields && describeSchema(item.fields) })) } }))
  }

  triggers(): WorkflowTriggerSummary[] {
    return [...this.triggerSpecs.values()].map(({ id, name, category, description, fields }) => ({
      id, name, category, description, fields: fields && describeSchema(fields) }))
  }
}

/** For use inside `ctx.inject(['mas.workflow-nodes'], scope => …)`. */
export const workflowNodes = (ctx: Context) => ctx.get('mas.workflow-nodes') as WorkflowNodeRegistry
