import type { Context } from 'cordis'
import type { AdapterCatalog } from '../adapters.ts'
import { createBlocklyProjects, createPublishedNodes } from '../blockly.ts'
import { database as databaseOf, runner, ui } from '../features.ts'
import type { Feature, FeatureRuntime } from '../features.ts'
import { Schema } from '../schema.ts'
import type { ScriptManager } from '../script-manager.ts'
import { WorkflowEngine, type WorkflowNodeLibrary } from '../workflow-engine.ts'
import { bridgeWorkflowMethods, registerHostDataNodes } from '../workflow-host-nodes.ts'
import { WorkflowNodeRegistry } from '../workflow-nodes.ts'
import { workflowPages } from '../workflow-pages.ts'

const tickMs = 1000

const workflowConfig = Schema.object({
  notices: Schema.union([
    Schema.const('all').description('全部级别'), Schema.const('warning').description('警告和错误'),
    Schema.const('error').description('仅错误'), Schema.const('off').description('不允许'),
  ]).default('all').role('radio').description('允许工作流发送的通知。「发送通知」积木的级别不在这一档之内时不发送，积木的「是否送达」为假。'),
}).description('通知')

/**
 * Workflows as one plugin: the engine, the node registry, both workspaces and their pages.
 * See docs/contracts/workflow-nodes.md §7.
 */
export default function createFeature({ dataDir, publish }: FeatureRuntime): Feature {
  return { id: 'workflow', name: '工作流', description: '用积木编排托管、等待和触发，并编写可复用的自定义节点',
    optionalServices: ['mas.published-nodes'],
    component: { Config: workflowConfig, inject: ['mas.ui', 'mas.database', 'mas.runner', 'mas.adapters', 'mas.scripts'],
      provide: ['mas.workflow', 'mas.workflow-nodes'], async apply(ctx: Context, config: ReturnType<typeof workflowConfig>) {
        const database = databaseOf(ctx)
        const warn = (error: unknown) => ctx.logger('workflow').warn(error)
        // Other plugins contribute nodes and triggers here from an optional scope, so neither side depends on the other.
        let ready = false
        const nodes = new WorkflowNodeRegistry(() => {
          if (ready) engine.rearmAll()
          publish()
        })
        nodes.setNoticePolicy(config.notices)
        const engine = new WorkflowEngine(database, runner(ctx), ctx.get('mas.scripts') as ScriptManager, { changed: publish, warn, registry: nodes,
          // Published nodes run through the Node.js module adapter. Without it the workspace still edits and publishes them.
          library: () => ctx.get('mas.published-nodes') as WorkflowNodeLibrary | undefined })
        // 初始化会恢复并启动未结束的运行。关闭动作先登记，启动途中停用时这些运行也一并中止。
        ctx.effect(() => () => engine.close())
        await engine.initialize()
        ready = true
        ctx.provide('mas.workflow', engine)
        ctx.provide('mas.workflow-nodes', nodes)
        // Operations that plugins opened to workflows, and the host's own records and plugin settings.
        ctx.effect(() => bridgeWorkflowMethods(ui(ctx), nodes, warn))
        ctx.effect(() => registerHostDataNodes(nodes, { database, ui: ui(ctx), changed: publish,
          fields: () => [...(ctx.get('mas.adapters') as AdapterCatalog).list().flatMap(spec => [...spec.scriptFields, ...spec.accountFields ?? []])] }))
        ctx.on('mas/run-finished', run => { engine.emit('run-finished', run) })
        ctx.on('mas/queue-finished', event => { engine.emit('queue-finished', event) })
        ctx.on('mas/scheduler-idle', event => { engine.emit('scheduler-idle', event) })
        ctx.effect(() => {
          const timer = setInterval(() => { void engine.tick(new Date())?.catch(warn) }, tickMs)
          timer.unref()
          return () => { clearInterval(timer) }
        })
        workflowPages(ctx, engine, { drafts: createBlocklyProjects(database), published: createPublishedNodes(database, dataDir) })
      } } }
}
