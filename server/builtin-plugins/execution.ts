import type { AccessPrincipal } from '../access.ts'
import { describeResult } from '../adapter-contract.ts'
import type { Input } from '../ui.ts'
import type { Context } from 'cordis'
import { adapterTargets, desktopSessionIssue, type AdapterCatalog } from '../adapters.ts'
import type { DesktopSession } from '../desktop-session.ts'
import { Runner, type Run } from '../execution.ts'
import { defaultGameClock, gameDay, type GameDay } from '../game-clock.ts'
import { errorText, runLogger } from '../logging.ts'
import { applyRun } from '../run-policy.ts'
import type { MasDatabase } from '../database.ts'
import { definePlugin, text, ui } from '../features.ts'
import { runStageLabels, runStageStatusLabels } from '../run-lifecycle.ts'
import { historyAccess } from '../history-access.ts'
import { Schema } from '../schema.ts'
import type { ScriptManager } from '../script-manager.ts'
import type { Environment } from '../environment/index.ts'
import type { Feature, FeatureRuntime } from '../features.ts'
import { textParams } from '../operations.ts'

const executionConfig = Schema.object({
  logLineLimit: Schema.natural().min(100).max(20000).step(100).default(4000).description('单个任务在运行记录中保留的最大日志行数。'),
  defaultTimeoutSeconds: Schema.natural().min(1).max(86400).default(3600).description('托管未指定超时时使用的默认秒数。'),
})

export default function createFeature({ publish, isReloading, historyQueries }: FeatureRuntime): Feature {
  return { id: 'execution', name: '任务执行', description: '执行器注册、资源互斥与统一运行阶段', required: true, component: definePlugin({ Config: executionConfig, inject: ['mas.database', 'mas.scripts', 'mas.adapters', 'mas.environment'], provide: ['mas.runner'], async apply(ctx: Context, config: ReturnType<typeof executionConfig>) {
    const adapters = ctx.get('mas.adapters') as AdapterCatalog
    const scripts = ctx.get('mas.scripts') as ScriptManager
    const environment = ctx.get('mas.environment') as Environment
    const desktop = () => {
      const target = ctx.get('mas.desktop-session') as DesktopSession | undefined
      if (!target) throw new Error('请先启用 Windows 桌面分身插件')
      return target
    }
    const logEventFailure = (error: unknown) => ctx.logger('execution').warn('处理运行事件失败：%s', errorText(error))
    const database = ctx.get('mas.database') as MasDatabase
    // The account row carries today's counter, remaining days and last verdict, so the host keeps them current.
    const recordAccount = async (run: Run) => {
      const accountId = run.accountId
      if (!accountId) return
      await database.transaction(async tx => {
        const account = await tx.get('accounts', accountId)
        if (!account) return
        // Counted on the game day of the account's own clock, falling back to the default clock.
        const script = await tx.get('scripts', account.scriptId)
        let day: GameDay
        try { day = script ? scripts.plans.dayFor({ adapter: script.adapter, adapterConfig: script.adapterConfig, accountConfig: account.accountConfig }) : gameDay(defaultGameClock) }
        catch { day = gameDay(defaultGameClock) }
        const next = applyRun(account, run, day)
        if (next !== account) await tx.put('accounts', next)
      })
    }
    const executor = new Runner(database, historyQueries, run => publish(run?.accountId ? { level: 2, scriptId: run.scriptId, accountId: run.accountId } : 3), run => {
      void recordAccount(run).catch(logEventFailure)
      void ctx.parallel('mas/run-finished', run).catch(logEventFailure)
    }, config, {
      logger: source => ctx.logger(source),
      startsPaused: isReloading,
      taskLogParser: id => adapters.get(id)?.parseTaskLog,
      logObserver: id => adapters.get(id)?.observeLog,
      runDefaults: id => adapters.get(id)?.runDefaults,
      notice: event => { void ctx.parallel('mas/run-notice', event).catch(logEventFailure) },
      snapshot(script) {
        const snapshot = scripts.prepareRun(script)
        // The run log keeps the warning; a reference to a plan that no longer exists is also turned off.
        if (snapshot.plan?.warnings) void scripts.plans.releaseMissing(snapshot).catch(logEventFailure)
        return snapshot
      },
      resourceKeys(script) {
        const keys = new Set(environment.resourceKeys(script))
        ctx.emit('mas/script-resource-keys', structuredClone(script), keys)
        return [...keys]
      },
      async prepare(script, options) {
        const spec = adapters.get(script.adapter)
        if (script.executionTarget === 'desktop-session') {
          const issue = desktopSessionIssue(spec, script.target?.kind)
          if (issue) throw new Error(issue)
          const session = desktop()
          if (typeof session.host !== 'function') throw new Error('当前桌面分身插件版本过旧，请更新后重试')
          session.ready(script)
          await session.open(options.signal)
          return environment.prepare(script, options, adapterTargets(spec), base => session.host(base))
        }
        const leases: (() => Promise<void>)[] = []
        const release = async () => {
          for (const close of leases.splice(0).reverse()) {
            try { await close() } catch (error) { runLogger(options).warn(`主机资源释放失败：${errorText(error)}`) }
          }
        }
        try {
          await ctx.serial('mas/before-targets', structuredClone(script), options, leases)
          const targets = await environment.prepare(script, options, adapterTargets(spec))
          return { ...targets, async close(outcome) {
            try { await targets.close(outcome) } finally { await release() }
          } }
        } catch (error) {
          await release()
          throw error
        }
      },
      execute(script, options, adapter) {
        if (script.executionTarget !== 'desktop-session') return adapter(script, options)
        const session = desktop()
        return adapter(script, { ...options, launchProcess: (input, config) => session.launchProcess(input, config) })
      },
      async before(script, options) {
        for (const warning of await scripts.plans.expired(script)) runLogger(options).warn(warning)
        await ctx.serial('mas/before-script', structuredClone(script), options)
      },
      after: (script, options, outcome) => ctx.serial('mas/after-script', structuredClone(script), options, outcome),
      stage: event => { void ctx.parallel('mas/run-stage', event).catch(logEventFailure) },
    })
    await executor.recoverInterrupted()
    ctx.provide('mas.runner', executor)
    ctx.effect(() => () => executor.close())
    return executor
  }, want: {
    'mas.desktop-session': true,
    'mas.access': true,
    'mas.ui': (nested, executor: Runner) => {
      const history = historyAccess(nested, executor)
      const byRun = (input: Input, actor?: AccessPrincipal) => history.runRule(input.id, actor)
      ui(nested).scope(nested, undefined, {
        'runs.logs': async (input, actor) => {
          const id = text(input, 'id', '任务 ID', false)
          if (id) await history.verifyRun(id, actor)
          return (id ? await executor.getAsync(id) : (await executor.listAsync())[0])?.logs ?? []
        },
        'runs.timeline': async (input, actor) => {
          const id = text(input, 'id', '任务 ID')
          await history.verifyRun(id, actor)
          const run = await executor.getAsync(id)
          return run?.stages?.map(event => ({ ...event, stageLabel: event.taskLabel ?? runStageLabels[event.stage], statusLabel: runStageStatusLabels[event.status],
            ...event.progress ? { progressLabel: event.progress.total === undefined ? String(event.progress.current) : `${event.progress.current}/${event.progress.total}` } : {} })) ?? []
        },
        // One run as data: what a workflow needs to judge a run it did not start itself.
        'runs.read': async (input, actor) => {
          const id = text(input, 'id', '任务 ID')
          await history.verifyRun(id, actor)
          const run = await executor.getAsync(id)
          if (!run) return null
          const { stages: _stages, logs, ...rest } = run
          return { ...rest, logs: logs.slice(-200), logLines: logs.length }
        },
        'runs.result': async (input, actor) => {
          const id = text(input, 'id', '任务 ID')
          await history.verifyRun(id, actor)
          const result = (await executor.getAsync(id))?.result
          return result ? describeResult(result) : []
        },
        'runs.output': async (input, actor) => {
          const id = text(input, 'id', '任务 ID')
          await history.verifyRun(id, actor)
          const output = (await executor.getAsync(id))?.output
          return output === undefined ? [] : JSON.stringify(output, null, 2).split('\n')
        },
      }, { 'runs.stop': input => executor.stop(text(input, 'id', '任务 ID')) }, { level: 3,
        queries: { 'runs.logs': byRun, 'runs.timeline': byRun, 'runs.output': byRun, 'runs.result': byRun, 'runs.read': byRun },
        operations: {
          'runs.result': { name: '读取专项结果', description: '读出专项上报的结果，例如掉落和各任务的完成情况。', params: textParams({ id: '运行 ID' }), output: '文本行', listedFrom: 2 },
          'runs.output': { name: '读取节点输出', description: '读出工作流节点或通用脚本输出的数据。', params: textParams({ id: '运行 ID' }), output: '文本行', listedFrom: 2 },
          'runs.read': { workflow: true, listedFrom: 2, name: '读取一次运行', category: '宿主数据', description: '读出一次运行的状态、输出、专项上报的结果和最后 200 行日志，不存在时得到空值。',
            params: Schema.object({ id: Schema.string().default('').description('运行 ID') }), output: '运行记录' },
          'runs.logs': { workflow: true, listedFrom: 2, name: '读取运行日志', category: '宿主数据', description: '读出一次运行的日志行。不填运行 ID 时取最近一次运行。',
            params: Schema.object({ id: Schema.string().default('').description('运行 ID，留空取最近一次') }), output: '日志行列表' },
          'runs.timeline': { workflow: true, listedFrom: 2, name: '读取运行步骤', category: '宿主数据', description: '读出一次运行经过的阶段和专项上报的动作。',
            params: Schema.object({ id: Schema.string().default('').description('运行 ID') }), output: '步骤列表' },
          'runs.stop': { workflow: true, effect: 'run', name: '停止运行', category: '宿主数据', description: '停止一个正在运行的任务。',
            params: Schema.object({ id: Schema.string().default('').description('运行 ID') }), output: '停止结果' },
        } })
    },
  } }) }
}
