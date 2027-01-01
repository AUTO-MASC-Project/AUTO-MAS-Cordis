import type { Context } from 'cordis'
import { guestQueueRoute } from '../access-policy.ts'
import type { DesktopSession } from '../desktop-session.ts'
import { desktopSessionIssue, type AdapterCatalog } from '../adapters.ts'
import { database as databaseOf, runner, ui } from '../features.ts'
import { QueueExtensions } from '../queue-extensions.ts'
import { runPages } from '../run-pages.ts'
import { errorText } from '../logging.ts'
import { Scheduler } from '../scheduler.ts'
import { Schema } from '../schema.ts'
import type { ScriptManager } from '../script-manager.ts'
import type { Feature, FeatureRuntime } from '../features.ts'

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
  return { id: 'scheduler', name: '调度中心', description: '一次性任务与队列调度', component: { Config: schedulerConfig, inject: ['mas.ui', 'mas.database', 'mas.runner', 'mas.adapters', 'mas.scripts'], provide: ['mas.scheduler', 'mas.queue-extensions'], want: ['mas.desktop-session'], async apply(ctx: Context, config: ReturnType<typeof schedulerConfig>) {
    const scripts = ctx.get('mas.scripts') as ScriptManager
    const database = databaseOf(ctx)
    ctx.provide('mas.queue-extensions', new QueueExtensions(database))
    const logger = ctx.logger('scheduler')
    const warn = (error: unknown) => logger.warn('处理调度事件失败：%s', errorText(error))
    const engine = new Scheduler(database, runner(ctx), scripts, { ...config, logger, changed: () => publish({ level: 2, routeId: guestQueueRoute }),
      queueFinished: event => { void ctx.parallel('mas/queue-finished', event).catch(warn) },
      schedulerIdle: event => { void ctx.parallel('mas/scheduler-idle', event).catch(warn) },
      scriptFailed: event => { void ctx.parallel('mas/queue-script-failed', event).catch(warn) },
      startupQueues: consumeSchedulerStartup() ? config.startupQueues : 'skip', validateTarget(script) {
        // The selected game may move the run into the session, which only the prepared snapshot shows.
        const snapshot = scripts.prepareRun(script)
        if (snapshot.executionTarget !== 'desktop-session') return
        const issue = desktopSessionIssue((ctx.get('mas.adapters') as AdapterCatalog).get(script.adapter), snapshot.target?.kind)
        if (issue) throw new Error(issue)
        const session = ctx.get('mas.desktop-session') as DesktopSession | undefined
        if (!session) throw new Error('请先启用 Windows 桌面分身插件')
        session.ready(snapshot)
      }, deferStartup(queue, resume, fail) {
        return (ctx.get('mas.desktop-session') as DesktopSession | undefined)?.deferStartup(queue.id, resume, fail)
      } })
    ctx.provide('mas.scheduler', engine)
    ctx.effect(() => {
      const timer = setInterval(() => { void engine.tick(new Date())?.catch(warn) }, config.checkIntervalMs)
      timer.unref()
      return async () => { clearInterval(timer); await engine.close() }
    })
    await runPages(ctx, engine)
  } } }
}
