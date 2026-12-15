import type { Context } from 'cordis'
import type { MasDatabase } from '../database.ts'
import type { DesktopSession } from '../desktop-session.ts'
import { desktopSessionIssue, type AdapterCatalog } from '../adapters.ts'
import { runner, store, ui } from '../features.ts'
import { QueueExtensions } from '../queue-extensions.ts'
import { runPages } from '../run-pages.ts'
import { Scheduler } from '../scheduler.ts'
import { Schema } from '../schema.ts'
import type { ScriptManager } from '../script-manager.ts'
import type { Feature, FeatureRuntime } from '../features.ts'
import { WorkflowEngine, type WorkflowNodeLibrary } from '../workflow-engine.ts'
import { bridgeWorkflowMethods, registerHostDataNodes } from '../workflow-host-nodes.ts'
import { WorkflowNodeRegistry } from '../workflow-nodes.ts'
import { workflowPages } from '../workflow-pages.ts'
import { accountNotifyFields } from '../workspace.ts'

const schedulerConfig = Schema.intersect([
  Schema.object({
    checkIntervalMs: Schema.natural().min(250).max(5000).step(250).default(1000).role('slider').description('检查调度的时间间隔（毫秒）。'),
    startupQueues: Schema.union([Schema.const('enabled').description('运行启用的启动队列'), Schema.const('skip').description('仅处理后续定时触发')])
      .default('enabled').role('radio').description('加载调度插件时的启动队列策略。'),
  }).description('调度设置'),
  Schema.object({
    excludedStartupQueues: Schema.array(Schema.string().required()).default([]).description('启动时跳过这些队列。填写队列名称或 ID。'),
  }).description('启动例外'),
])

export default function createFeature({ consumeSchedulerStartup, publish }: FeatureRuntime): Feature {
  return { id: 'scheduler', name: '调度中心', description: '一次性任务、队列与工作流调度', component: { Config: schedulerConfig, inject: ['mas.ui', 'mas.database', 'mas.storage-core', 'mas.runner', 'mas.adapters', 'mas.scripts'], provide: ['mas.scheduler', 'mas.workflow', 'mas.workflow-nodes', 'mas.queue-extensions'], async apply(ctx: Context, config: ReturnType<typeof schedulerConfig>) {
    ctx.provide('mas.queue-extensions', new QueueExtensions())
    const scripts = ctx.get('mas.scripts') as ScriptManager
    const database = ctx.get('mas.database') as MasDatabase
    const warn = (error: unknown) => ctx.logger('scheduler').warn(error)
    const engine = new Scheduler(store(ctx), runner(ctx), { ...config, changed: publish, database,
      queueFinished: event => { void ctx.parallel('mas/queue-finished', event).catch(warn) },
      schedulerIdle: event => { void ctx.parallel('mas/scheduler-idle', event).catch(warn) },
      scriptFailed: event => { void ctx.parallel('mas/queue-script-failed', event).catch(warn) },
      startupQueues: consumeSchedulerStartup() ? config.startupQueues : 'skip', scripts, validateTarget(script) {
        if (script.executionTarget !== 'desktop-session') return
        const issue = desktopSessionIssue((ctx.get('mas.adapters') as AdapterCatalog).get(script.adapter), scripts.prepareRun(script).target?.kind)
        if (issue) throw new Error(issue)
        const session = ctx.get('mas.desktop-session') as DesktopSession | undefined
        if (!session) throw new Error('请先启用 Windows 桌面分身插件')
        session.ready(script)
      }, deferStartup(queue, resume, fail) {
        return (ctx.get('mas.desktop-session') as DesktopSession | undefined)?.deferStartup(queue.id, resume, fail)
      } })
    // Other plugins contribute nodes and triggers here from an optional scope, so neither side depends on the other.
    let ready = false
    const nodes = new WorkflowNodeRegistry(() => {
      if (ready) workflow.rearmAll()
      publish()
    })
    const workflow = new WorkflowEngine(store(ctx), runner(ctx), scripts, { changed: publish, database, warn, registry: nodes,
      library: () => ctx.get('mas.published-nodes') as WorkflowNodeLibrary | undefined })
    await workflow.initialize()
    ready = true
    ctx.provide('mas.scheduler', engine)
    ctx.provide('mas.workflow', workflow)
    ctx.provide('mas.workflow-nodes', nodes)
    // Operations that plugins opened to workflows, and the host's own records and plugin settings.
    ctx.effect(() => bridgeWorkflowMethods(ui(ctx), nodes, warn))
    ctx.effect(() => registerHostDataNodes(nodes, { database, ui: ui(ctx), changed: publish,
      fields: () => [...accountNotifyFields, ...(ctx.get('mas.adapters') as AdapterCatalog).list().flatMap(spec => [...spec.scriptFields, ...spec.accountFields ?? []])] }))
    ctx.on('mas/run-finished', run => { workflow.emit('run-finished', run) })
    ctx.on('mas/queue-finished', event => { workflow.emit('queue-finished', event) })
    ctx.on('mas/scheduler-idle', event => { workflow.emit('scheduler-idle', event) })
    ctx.effect(() => {
      const timer = setInterval(() => {
        const now = new Date()
        void engine.tick(now)?.catch(warn)
        void workflow.tick(now)?.catch(warn)
      }, config.checkIntervalMs)
      timer.unref()
      return async () => { clearInterval(timer); await Promise.all([engine.close(), workflow.close()]) }
    })
    runPages(ctx, engine)
    workflowPages(ctx, workflow)
  } } }
}
