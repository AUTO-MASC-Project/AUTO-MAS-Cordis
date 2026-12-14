import type { Context } from 'cordis'
import { describeSchema, parseConfig, type Schema, type SchemaNode } from './schema.ts'

/** Contract for nodes and triggers that plugins contribute to workflows. See docs/workflow-node-contract.md. */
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
  /** When declared, the block offers "store in variable". */
  output?: { label: string }
  /** Defaults to 60 seconds. */
  timeoutMs?: number
  run(args: {
    config: unknown; input: unknown; signal: AbortSignal; log(line: string): void
    context: { workflowId: string; runId: string; threadId: string }
  }): Promise<{ output?: unknown } | void>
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

export type WorkflowNodeSummary = { id: string; name: string; category: string; description?: string; fields?: SchemaNode; input?: { label: string }; output?: { label: string } }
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

  /** Validates and normalises a block's static configuration. */
  config(spec: { fields?: Schema }, value: unknown): unknown {
    return spec.fields ? parseConfig(spec.fields, value ?? {}) : value ?? {}
  }

  nodes(): WorkflowNodeSummary[] {
    return [...this.nodeSpecs.values()].map(({ id, name, category, description, fields, input, output }) => ({
      id, name, category, description, fields: fields && describeSchema(fields), input, output }))
  }

  triggers(): WorkflowTriggerSummary[] {
    return [...this.triggerSpecs.values()].map(({ id, name, category, description, fields }) => ({
      id, name, category, description, fields: fields && describeSchema(fields) }))
  }
}

/** For use inside `ctx.inject(['mas.workflow-nodes'], scope => …)`. */
export const workflowNodes = (ctx: Context) => ctx.get('mas.workflow-nodes') as WorkflowNodeRegistry
