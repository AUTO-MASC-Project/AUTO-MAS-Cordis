import type { Initiator } from './access.ts'
import type { MasDatabase } from './database.ts'
import { limitReached, runPolicy } from './run-policy.ts'
import { runUserScript } from './user-scripts.ts'
import { duration, type Runner, type Script } from './execution.ts'
import { errorText, type SystemLogger } from './logging.ts'
import { localTimePattern, queueItems, queueTriggers, runsOnWeekday, type DailySlot, type Queue, type QueueItem } from './queue-config.ts'
import { defaultGameClock, gameDay, type GameDay } from './game-clock.ts'
import { weekdayLabel } from './plans.ts'
import { sourceQueueId } from './scheduler-target.ts'
import type { ScriptManager } from './script-manager.ts'
import type { Row } from './storage.ts'

export type { Queue } from './queue-config.ts'

export type RunScope = {
  requireIdle?: boolean
  startAtItemId?: string; itemIds?: string[]; accountsByItem?: Map<string, string[]>
  startAt?: string; scriptIds?: string[]; accounts?: Map<string, string[]>
  /** Who started it by hand, kept in the records of its runs. */
  initiator?: Initiator
}
export type QueueRunTrigger = 'manual' | 'startup' | 'daily' | 'interval'
const triggerLabels: Record<QueueRunTrigger, string> = { manual: '手动', startup: '启动时触发', daily: '定时触发', interval: '间隔触发' }
const resultLabels = { success: '成功', error: '失败', cancelled: '取消', skipped: '跳过' }
type DispatchContext = { now: Date; triggers: QueueRunTrigger[] }
type TickContext = { now: Date; previous?: Date; today: string; yesterday: string; startup: boolean }

export type QueueIssue = { kind: 'script' | 'adapter' | 'emulator' | 'game' | 'target' | 'installation'; message: string; targetId?: string }
type PlannedScript = { item: QueueItem; name: string; targets: Script[]; issue?: string; skipped?: string
  /** Targets the item weekdays or a plan keep from running today (docs/contracts/plans.md §2.7). */
  resting?: { target: Script; reason: string }[] }
type PreparedQueue = { plan: PlannedScript[]; tasks: Array<{ script: Script; result: QueueResult }>; results: QueueResult[] }
type PreflightStatus = 'ready' | 'blocked' | 'skipped'
type PreflightRow = { itemId: string; scriptId: string; name: string; status: PreflightStatus; statusLabel: string; reason: string; accountId?: string; accountName?: string }
export type QueueResult = { itemId?: string; scriptId: string; status: string; id?: string; error?: string; stage?: string; accountId?: string; paused?: boolean
  /** Run name and the adapter's verdict, so a queue-level digest needs no second lookup. */
  name?: string; outcome?: string; summary?: string }
export type QueueFinished = { queueId: string; queueName: string; started: string; finished: string; triggers?: QueueRunTrigger[]; rows: QueueResult[] }

/** Every queue and run has ended. `cancelled` is true when the last queue was stopped by the user. */
export type SchedulerIdle = { at: string; cancelled: boolean }
export type QueueScriptFailure = { queueId: string; queueName: string; label: string; message: string }

declare module 'cordis' {
  interface Events {
    'mas/queue-finished'(event: Readonly<QueueFinished>): void | Promise<void>
    'mas/scheduler-idle'(event: Readonly<SchedulerIdle>): void | Promise<void>
    'mas/queue-script-failed'(event: Readonly<QueueScriptFailure>): void | Promise<void>
  }
}
type QueueProgress = { started: string; finished?: string; triggers?: QueueRunTrigger[]; results: QueueResult[] }
/** The latest result of a queue. The id is the queue id. */
export type QueueResultRecord = Row & QueueProgress

declare module './database.ts' {
  interface MasTables {
    'queue-results': QueueResultRecord
  }
}
type ScheduleState = Row & { startupDay?: string; dailySlots?: string[]; intervalStarted?: number; intervalResetAt?: number; started?: number; slot?: string }

const minute = 60_000
const timedGrace = 10 * minute
const localDay = (now: Date) => `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
const wallTime = (now: Date) => Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds())

export function isScheduleConflict(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'MAS_STORAGE_CONFLICT'
}

function dueDailySlots(slots: DailySlot[], now: Date, previous: Date | undefined, consumed: string[]): string[] {
  const current = wallTime(now)
  const floor = Math.floor(current / minute) * minute
  const elapsed = previous ? now.getTime() - previous.getTime() : Number.POSITIVE_INFINITY
  const since = previous && elapsed >= 0 ? Math.min(wallTime(previous), floor - 1) : floor - 1
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const days = [new Date(today - 24 * 60 * minute), new Date(today)]
  return [...new Set(days.flatMap(day => slots.flatMap(slot => {
    if (!slot.enabled || !localTimePattern.test(slot.time) || !runsOnWeekday(slot.weekdays, day.getUTCDay())) return []
    const [hours, minutes] = slot.time.split(':').map(Number)
    const planned = day.getTime() + (hours * 60 + minutes) * minute
    const key = `${day.getUTCFullYear()}-${day.getUTCMonth() + 1}-${day.getUTCDate()}:${slot.time}`
    return planned > since && planned <= current && Math.min(current - planned, elapsed) <= timedGrace && !consumed.includes(key) ? [key] : []
  })))]
}

class QueuePreflightError extends Error {
  readonly blocked: PreflightRow[]

  constructor(blocked: PreflightRow[]) {
    const details = blocked.map(row => `${row.name}${row.accountName ? ` · ${row.accountName}` : ''}：${row.reason}`).join('；')
    super(details ? `队列执行预检未通过：${details}` : '队列没有可执行的托管')
    this.blocked = blocked
  }
}

export class Scheduler {
  readonly supportsGuardedManualStart = true
  private readonly database: MasDatabase
  private runner: Runner
  private readonly scripts: ScriptManager
  private readonly validateTarget?: (script: Script) => void
  private readonly deferStartup?: (queue: Queue, resume: () => void, fail: (reason: string) => void) => (() => void) | undefined
  private readonly pendingStartups = new Map<string, () => void>()
  private active = new Map<string, { done: Promise<void>; controller: AbortController; progress: QueueProgress }>()
  private closing = false
  private startup: boolean
  private startupExclusions: Set<string>
  private previousTick?: Date
  private tickTask?: Promise<void>
  private readonly reservedStartups = new Set<string>()
  private readonly reserving = new Set<string>()
  private readonly changed: () => void
  private readonly queueFinished?: (event: QueueFinished) => void
  private readonly schedulerIdle?: (event: SchedulerIdle) => void
  private readonly scriptFailed?: (event: QueueScriptFailure) => void
  private readonly logger?: SystemLogger
  /** The last failure logged per queue: a check that keeps failing every second is logged once. */
  private readonly failures = new Map<string, string>()

  constructor(database: MasDatabase, runner: Runner, scripts: ScriptManager, options: { startupQueues?: 'enabled' | 'skip'; excludedStartupQueues?: string[]; changed?: () => void;
    validateTarget?: (script: Script) => void; deferStartup?: Scheduler['deferStartup']; queueFinished?: (event: QueueFinished) => void;
    schedulerIdle?: (event: SchedulerIdle) => void; scriptFailed?: (event: QueueScriptFailure) => void; logger?: SystemLogger } = {}) {
    this.logger = options.logger
    this.queueFinished = options.queueFinished
    this.schedulerIdle = options.schedulerIdle
    this.scriptFailed = options.scriptFailed
    this.database = database
    this.runner = runner
    this.scripts = scripts
    this.validateTarget = options.validateTarget
    this.deferStartup = options.deferStartup
    this.startup = options.startupQueues !== 'skip'
    this.startupExclusions = new Set(options.excludedStartupQueues)
    this.changed = options.changed ?? (() => {})
  }

  configurationIssues(script: Script): QueueIssue[] {
    const issues: QueueIssue[] = []
    const registered = this.runner.adapters().includes(script.adapter)
    if (!registered) issues.push({ kind: 'adapter', message: script.adapter === 'legacy'
      ? '从旧 AUTO-MAS 导入，尚未配置执行插件。' : `执行插件 ${script.adapter} 未加载。请检查插件状态。` })
    if (script.enabled === false) issues.push({ kind: 'script', message: '托管已停用。请在配置中开启「允许调度执行」。' })
    return issues.concat(this.scripts.configurationIssues(script).filter(issue => registered || issue.kind !== 'adapter'))
  }

  /**
   * A target's game day: by its adapter's clock (docs/contracts/plans.md §2.7). A broken adapter clock fails the target's own
   * run (PlanService.apply); deciding skips and limits here falls back to the default clock so it cannot stop the whole queue.
   */
  private dayOf(target: Script, now: Date): GameDay {
    try { return this.scripts.plans.dayFor(target, now) } catch { return gameDay(defaultGameClock, now) }
  }

  /** The game day of a script without a target (its static or script-level clock), for items that cannot resolve targets. */
  private scriptDay(script: Script | undefined, now: Date): GameDay {
    return gameDay(script ? this.scripts.plans.adapterClock(script.adapter, script) : defaultGameClock, now)
  }

  /**
   * Plans' rest days only skip whole-queue runs, timed or clicked: narrowing the queue to items or accounts, or running a
   * script or a selection, is a manual run that still executes (docs/contracts/plans.md §2.7).
   */
  private wholeQueue(queue: Queue, scope: RunScope) {
    if (sourceQueueId(queue.id) !== queue.id || scope.scriptIds || scope.startAt || scope.startAtItemId) return false
    if (scope.accounts?.size || scope.accountsByItem?.size) return false
    const listed = scope.itemIds
    // The scheduler page always lists the items it runs and leaves out those that cannot run at all.
    return !listed || queueItems(queue).every(item => listed.includes(item.id) || !this.selectable(item.scriptId))
  }

  private selectable(scriptId: string) {
    const script = this.scripts.get(scriptId)
    if (!script || script.enabled === false) return false
    const accounts = this.scripts.listAccounts(scriptId)
    return !accounts.length || accounts.some(account => account.enabled !== false)
  }

  /** Runs with a picked scope are not held to daily limits. */
  private static picked(scope: RunScope) {
    return !!(scope.scriptIds || scope.itemIds || scope.accounts || scope.accountsByItem)
  }

  private plan(queue: Queue, scope: RunScope, now: Date): PlannedScript[] {
    const queueId = sourceQueueId(queue.id)
    const wholeQueue = this.wholeQueue(queue, scope)
    const items = queueItems(queue)
    const start = scope.startAtItemId ? items.findIndex(item => item.id === scope.startAtItemId)
      : scope.startAt ? items.findIndex(item => item.scriptId === scope.startAt) : 0
    if (start < 0) throw new Error('运行起点已经不存在')
    if (scope.itemIds?.some(id => !items.some(item => item.id === id))) throw new Error('所选项目不属于当前队列')
    if (scope.scriptIds?.some(id => !items.some(item => item.scriptId === id))) throw new Error('所选托管不属于当前队列')
    return items.slice(start).filter(item => (!scope.itemIds || scope.itemIds.includes(item.id)) &&
      (!scope.scriptIds || scope.scriptIds.includes(item.scriptId))).map(item => {
      const { scriptId } = item
      const script = this.scripts.get(scriptId)
      const entry: PlannedScript = { item, name: script?.name ?? scriptId, targets: [] as Script[] }
      const offDay = (day: GameDay) => `此队列项今天（游戏日 ${weekdayLabel(day.weekday)}）不执行。`
      // An item that cannot resolve its targets is judged by the script-level game day, so a broken item that would
      // not run today anyway is skipped instead of blocking the whole queue.
      const problem = (issue: string): PlannedScript => {
        if (item.weekdays === undefined) return { ...entry, issue }
        const day = this.scriptDay(script, now)
        return runsOnWeekday(item.weekdays, day.weekday) ? { ...entry, issue } : { ...entry, skipped: offDay(day) }
      }
      if (!script) return problem('托管已不存在，请编辑队列。')
      const selected = scope.accountsByItem?.get(item.id) ?? scope.accounts?.get(scriptId)
      if (selected && !selected.length) return { ...entry, skipped: '本次未选择账号。' }
      const issues = this.configurationIssues(script)
      if (script.enabled === false && !scope.scriptIds && !scope.itemIds) return { ...entry, skipped: issues.map(issue => issue.message).join(' ') }
      if (issues.length) return problem(issues.map(issue => issue.message).join(' '))
      try {
        entry.targets = this.scripts.targetsFor(script, selected).map(target => ({ ...target,
          ...queue.executionTarget ? { executionTarget: queue.executionTarget } : {}, ...queueId ? { queueId } : {}, ...scope.initiator ? { initiator: scope.initiator } : {} }))
      } catch (error) {
        return problem(error instanceof Error ? error.message : '无法读取账号范围。')
      }
      if (!entry.targets.length) return problem('没有启用的账号。')
      const resting: { target: Script; reason: string }[] = []
      // Item weekdays follow each target's own game day, so accounts on different servers may differ.
      if (item.weekdays !== undefined) {
        const days = entry.targets.map(target => this.dayOf(target, now))
        const kept = entry.targets.filter((_, index) => runsOnWeekday(item.weekdays, days[index].weekday))
        if (!kept.length) return { ...entry, targets: [], skipped: offDay(days[0]) }
        entry.targets.forEach((target, index) => { if (!kept.includes(target)) resting.push({ target, reason: offDay(days[index]) }) })
        entry.targets = kept
      }
      if (wholeQueue) {
        entry.targets = entry.targets.filter(target => {
          let resolution
          // A missing plan or a broken clock is reported by the preflight of the target itself.
          try { resolution = this.scripts.plans.resolve(target, now) } catch { return true }
          if (resolution.run !== false) return true
          const source = resolution.runSource?.plan.name
          resting.push({ target, reason: `计划「${source ?? ''}」设为今天（${weekdayLabel(resolution.day.weekday)}）不运行` })
          return false
        })
      }
      if (resting.length) entry.resting = resting
      return entry
    })
  }

  private row(entry: PlannedScript, status: PreflightStatus, reason = '', target?: Script): PreflightRow {
    const accountId = typeof target?.accountId === 'string' ? target.accountId : undefined
    const accountName = accountId ? this.scripts.getAccount(accountId)?.name : undefined
    return { itemId: entry.item.id, scriptId: entry.item.scriptId, name: entry.name, accountId, accountName, status, reason,
      statusLabel: { ready: '通过', blocked: '待处理', skipped: '跳过' }[status] }
  }

  private async inspect(plan: PlannedScript[], signal?: AbortSignal): Promise<PreflightRow[]> {
    const rows: PreflightRow[] = []
    for (const entry of plan) {
      if (entry.issue || entry.skipped) {
        rows.push(entry.issue ? this.row(entry, 'blocked', entry.issue) : this.row(entry, 'skipped', entry.skipped))
        continue
      }
      for (const { target, reason } of entry.resting ?? []) rows.push(this.row(entry, 'skipped', reason, target))
      for (const target of entry.targets) {
        signal?.throwIfAborted()
        try {
          this.validateTarget?.(target)
          await this.scripts.validateRun(target, signal)
          // Plan problems only warn: an unusable reference is skipped and the adapter handles an expired value.
          const snapshot = this.scripts.prepareRun(target)
          const warnings = [...snapshot.plan?.warnings ?? [], ...await this.scripts.plans.expired(snapshot)]
          rows.push(this.row(entry, 'ready', warnings.join('；'), target))
        } catch (error) {
          signal?.throwIfAborted()
          rows.push(this.row(entry, 'blocked', error instanceof Error ? error.message : '执行配置检查失败。', target))
        }
      }
    }
    return rows
  }

  preflight(queue: Queue, scope: RunScope = {}, now = new Date()): Promise<PreflightRow[]> {
    return this.inspect(this.plan(queue, scope, now))
  }

  run(queue: Queue, scope: RunScope = {}): { id: string } {
    this.dispatch(queue, scope)
    return { id: queue.id }
  }

  async start(queue: Queue, scope: RunScope = {}, mayStart?: () => boolean): Promise<{ id: string }> {
    if (mayStart?.() === false) throw new Error('当前账号没有立即运行此托管的权限')
    await this.dispatch(queue, scope, undefined, mayStart)
    return { id: queue.id }
  }

  private prepare(queue: Queue, scope: RunScope, now: Date, triggers: QueueRunTrigger[]): PreparedQueue {
    const plan = this.plan(queue, scope, now)
    const invalid = plan.filter(entry => entry.issue).map(entry => this.row(entry, 'blocked', entry.issue))
    if (invalid.length) throw new QueuePreflightError(invalid)
    const tasks: Array<{ script: Script; result: QueueResult }> = []
    const results: QueueResult[] = []
    const picked = Scheduler.picked(scope)
    for (const { item, targets, skipped, resting } of plan) {
      if (skipped) results.push({ itemId: item.id, scriptId: item.scriptId, status: 'skipped', error: skipped })
      for (const { target, reason } of resting ?? []) {
        results.push({ itemId: item.id, scriptId: target.id, status: 'skipped', accountId: target.accountId, name: target.name, error: reason })
      }
      for (const script of targets) {
        const accountId = typeof script.accountId === 'string' ? script.accountId : undefined
        const account = accountId ? this.scripts.getAccount(accountId) : undefined
        const limit = runPolicy(script).dailyLimit
        if (!picked && account && limit > 0 && limitReached(account, limit, this.dayOf(script, now))) {
          results.push({ itemId: item.id, scriptId: script.id, status: 'skipped', accountId, name: script.name, error: '今日代理次数已达上限，跳过该账号' })
          continue
        }
        const result = { itemId: item.id, scriptId: script.id, status: 'pending', accountId }
        results.push(result)
        tasks.push({ script, result })
      }
    }
    if (!tasks.length && (triggers.includes('manual') || !plan.some(entry => entry.skipped || entry.resting?.length))) {
      throw new QueuePreflightError(plan.map(entry => this.row(entry, 'blocked', entry.skipped ?? entry.resting?.[0]?.reason ?? '队列没有可执行的托管。')))
    }
    return { plan, tasks, results }
  }

  private dispatch(queue: Queue, scope: RunScope, { now, triggers }: DispatchContext = { now: new Date(), triggers: ['manual'] },
    mayStart?: () => boolean, prepared?: PreparedQueue): Promise<void> {
    if (this.closing) throw new Error('调度正在退出')
    if (scope.requireIdle && !this.idleForManualStart()) throw new Error('调度忙碌，请等待当前任务结束')
    if (this.runner.pauseState) throw new Error('调度已锁定，请先取消暂停并等待任务收尾')
    if (this.runner.startsPaused) throw new Error('插件正在热重载，请稍后运行队列')
    if (this.unavailable(queue.id)) throw new Error('队列已在运行')
    const { plan, tasks, results } = prepared ?? this.prepare(queue, scope, now, triggers)
    const started = now.toISOString()
    const progress: QueueProgress = { started, triggers, results }
    const controller = new AbortController()
    const admitted = scope.requireIdle ? Promise.withResolvers<void>() : undefined
    const checked = Promise.resolve().then(async () => {
      const blocked = (await this.inspect(plan, controller.signal)).filter(row => row.status === 'blocked')
      if (mayStart?.() === false) {
        controller.abort()
        throw new Error('当前账号没有立即运行此托管的权限')
      }
      if (blocked.length) throw new QueuePreflightError(blocked)
    })
    const queueScript = async (path: string | undefined, label: string) => {
      const failure = await runUserScript(path, label, { signal: controller.signal.aborted ? new AbortController().signal : controller.signal,
        log: line => this.logger?.debug('队列「%s」%s', queue.name, line) }).catch(() => undefined)
      if (failure) this.logger?.warn('队列「%s」%s', queue.name, failure)
      if (failure) this.scriptFailed?.({ queueId: queue.id, queueName: queue.name, label, message: failure })
    }
    const execute = checked.then(async () => {
      const skipped = results.filter(result => result.status === 'skipped')
      this.logger?.info('队列「%s」开始：%s，%d 项%s', queue.name, triggers.map(trigger => triggerLabels[trigger]).join('、'), tasks.length, skipped.length ? `，另跳过 ${skipped.length} 项` : '')
      for (const result of skipped) this.logger?.debug('队列「%s」跳过 %s：%s', queue.name, result.name ?? result.scriptId, result.error)
      await queueScript(queue.scriptBefore, '队列任务前脚本')
      for (const { script, result } of tasks) {
        if (admitted && !this.idleForManualStart(queue.id)) {
          admitted.reject(new Error('调度忙碌，请等待当前任务结束'))
          break
        }
        if (this.runner.pauseState) await this.runner.waitForResume(controller.signal)
        if (this.closing || controller.signal.aborted || mayStart?.() === false) {
          admitted?.reject(new Error('运行请求已失效'))
          break
        }
        try {
          const task = await this.runner.startAsync(script, () => !this.closing && !controller.signal.aborted && mayStart?.() !== false)
          Object.assign(result, { id: task.run.id, status: 'running' })
          admitted?.resolve()
          const stop = () => { try { this.runner.stop(task.run.id) } catch { /* task has already finished */ } }
          controller.signal.addEventListener('abort', stop, { once: true })
          if (controller.signal.aborted) stop()
          let run
          try { run = await task.done } finally { controller.signal.removeEventListener('abort', stop) }
          const cleanupFailure = result.paused && run.stages?.find(stage => stage.stage === 'finish-task' && stage.status === 'failed')
          const failedStage = cleanupFailure || run.stages?.find(stage => stage.status === 'failed' || stage.status === 'cancelled')
          Object.assign(result, { status: run.status, error: run.error, stage: failedStage?.taskLabel ?? failedStage?.stage,
            name: run.name, outcome: run.result?.outcome, summary: run.result?.summary })
          if (cleanupFailure) break
        } catch (error) {
          admitted?.reject(error)
          if (!controller.signal.aborted) this.logger?.warn('队列「%s」未能运行 %s：%s', queue.name, script.name, errorText(error))
          Object.assign(result, { status: controller.signal.aborted ? 'cancelled' : 'skipped',
            error: error instanceof Error ? error.message : String(error), stage: 'start' })
        }
      }
      await queueScript(queue.scriptAfter, '队列任务后脚本')
      await this.recordProgress(queue, progress)
    }, async error => {
      admitted?.reject(error)
      if (error instanceof QueuePreflightError) await this.recordBlocked(queue, started, triggers, error)
      else if (controller.signal.aborted) await this.recordProgress(queue, progress)
      else throw error
    }).finally(() => {
      this.active.delete(queue.id)
      this.changed()
      if (!this.active.size && !this.closing && !this.runner.activeRuns().some(run => run.status === 'running')) {
        this.schedulerIdle?.({ at: new Date().toISOString(), cancelled: controller.signal.aborted })
      }
    })
    this.active.set(queue.id, { done: execute, controller, progress })
    this.changed()
    void execute.catch(error => {
      admitted?.reject(error)
      this.logger?.error('队列「%s」执行失败：%s', queue.name, errorText(error))
    })
    return admitted?.promise ?? checked
  }

  private checkFailed(queue: Pick<Queue, 'id' | 'name'>, error: unknown) {
    const reason = errorText(error)
    if (this.failures.get(queue.id) === reason) return
    this.failures.set(queue.id, reason)
    this.logger?.error('队列「%s」的定时检查失败：%s', queue.name, reason)
  }

  private recordProgress(queue: Pick<Queue, 'id' | 'name'>, progress: QueueProgress) {
    for (const result of progress.results) {
      if (result.status === 'pending') result.status = 'cancelled'
    }
    const counts = Object.entries(resultLabels).map(([status, label]) => [label, progress.results.filter(result => result.status === status).length] as const).filter(([, count]) => count)
    const failed = progress.results.some(result => result.status === 'error')
    this.logger?.[failed ? 'warn' : 'info']('队列「%s」结束：%s，用时 %s', queue.name, counts.map(([label, count]) => `${label} ${count}`).join('，') || '没有执行任何托管', duration(Date.now() - Date.parse(progress.started)))
    return this.saveAndAnnounce(queue, { id: queue.id, ...progress, finished: new Date().toISOString() })
  }

  private async saveAndAnnounce(queue: Pick<Queue, 'id' | 'name'>, result: QueueResultRecord) {
    await this.saveProgress(result)
    try {
      this.queueFinished?.({ queueId: queue.id, queueName: queue.name, started: result.started, finished: result.finished ?? new Date().toISOString(),
        triggers: result.triggers, rows: structuredClone(result.results) })
    } catch (error) { this.logger?.error('队列「%s」的结束事件处理失败：%s', queue.name, errorText(error)) }
  }

  /** Progress of a queue that is running now. Stored results of finished queues are read with `readProgress`. */
  progress(id: string) {
    const active = this.active.get(id)
    return this.formatProgress(active, active?.progress)
  }

  /** Progress of a running queue, otherwise its latest stored result. */
  async readProgress(id: string) {
    const active = this.active.get(id)
    if (active) return this.formatProgress(active, active.progress)
    const result = await this.database.get('queue-results', id)
    const current = this.active.get(id)
    return this.formatProgress(current, current?.progress ?? result)
  }

  private formatProgress(active: { controller: AbortController } | undefined, result: QueueProgress | undefined) {
    return { running: !!active, stopping: active?.controller.signal.aborted ?? false, started: result?.started, finished: result?.finished, triggers: result?.triggers,
      rows: Array.isArray(result?.results) ? result.results.map(row => {
        const stages = row.status === 'running' && row.id ? this.runner.activeRun(row.id)?.stages : undefined
        return { ...row, stage: stages?.at(-1)?.stage ?? row.stage }
      }) : [] }
  }

  private saveProgress(result: QueueResultRecord) {
    return this.database.put('queue-results', result)
  }

  private recordBlocked(queue: Queue, started: string, triggers: QueueRunTrigger[], error: QueuePreflightError) {
    return this.saveAndAnnounce(queue, this.blockedResult(queue, started, triggers, error))
  }

  private blockedResult(queue: Queue, started: string, triggers: QueueRunTrigger[], error: QueuePreflightError): QueueResultRecord {
    this.logger?.warn('队列「%s」没有运行（%s）：%s', queue.name, triggers.map(trigger => triggerLabels[trigger]).join('、'), errorText(error))
    return { id: queue.id, started, finished: new Date().toISOString(), triggers, results: error.blocked.map(row => ({
      itemId: row.itemId, scriptId: row.scriptId, accountId: row.accountId, status: 'blocked', stage: 'preflight', error: row.reason,
    })) }
  }

  busy(): boolean { return this.active.size > 0 || this.reserving.size > 0 }

  idleForManualStart(ownQueue?: string): boolean {
    return !this.closing && !this.runner.startsPaused && !this.runner.busy() && !this.reserving.size && !this.pendingStartups.size
      && [...this.active.keys()].every(id => id === ownQueue)
  }

  activeIds(): string[] { return [...this.active.keys()] }

  running(id: string): boolean { return this.active.has(id) }

  private unavailable(id: string): boolean { return this.running(id) || this.reserving.has(id) }

  get pauseState() { return this.runner.pauseState }

  pause(id: string, runId: string) {
    const queue = this.active.get(id)
    const result = queue?.progress.results.find(row => row.id === runId && row.status === 'running')
    if (!queue || queue.controller.signal.aborted || !result) {
      throw new Error('此脚本已不在当前队列中运行')
    }
    this.runner.pauseScript(id, runId)
    result.paused = true
  }

  stop(id: string): void {
    if (this.pauseState?.queueId === id) throw new Error('请先取消暂停并等待任务收尾')
    const queue = this.active.get(id)
    if (!queue) throw new Error('队列当前未在运行')
    queue.controller.abort()
    this.logger?.info('队列已收到停止请求，等待当前任务收尾')
    this.changed()
  }

  private intervalDueAt(queue: Queue, state: ScheduleState, lastFinish: unknown): number | undefined {
    const { interval } = queueTriggers(queue)
    if (!interval.enabled) return undefined
    const previousStart = state.intervalStarted ?? (queue.mode === 'interval' ? state.started : undefined) ?? 0
    const finish = interval.anchor === 'finish' && typeof lastFinish === 'string' ? Date.parse(lastFinish) || 0 : 0
    const anchor = Math.max(finish, previousStart, state.intervalResetAt ?? 0)
    return anchor ? anchor + interval.minutes * minute : 0
  }

  async nextInterval(queue: Queue, now = new Date()): Promise<string | undefined> {
    const interval = queueTriggers(queue).interval
    if (queue.enabled === false || !interval.enabled) return undefined
    const state = await this.database.get('schedule', queue.id) as ScheduleState | undefined
    const result = interval.anchor === 'finish' ? await this.database.get('queue-results', queue.id) : undefined
    const next = this.intervalDueAt(queue, state ?? { id: queue.id }, result?.finished)
    return next === undefined ? undefined : new Date(Math.max(now.getTime(), next)).toISOString()
  }

  /**
   * When enabled queues will next start by themselves, soonest first. Plugins use it, for example,
   * to wake the machine before a timed queue. Startup triggers have no fixed time and are left out.
   */
  async upcoming(now = new Date(), days = 8): Promise<Array<{ queueId: string; queueName: string; at: string; kind: 'daily' | 'interval' }>> {
    const queues = await this.database.list('queues')
    const found: Array<{ queueId: string; queueName: string; at: string; kind: 'daily' | 'interval' }> = []
    for (const queue of queues) {
      if (queue.enabled === false) continue
      const { daily } = queueTriggers(queue)
      if (daily.enabled) {
        for (let offset = 0; offset < days; offset++) {
          const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset)
          for (const slot of daily.slots) {
            if (!slot.enabled || !localTimePattern.test(slot.time) || !runsOnWeekday(slot.weekdays, day.getDay())) continue
            const [hours, minutes] = slot.time.split(':').map(Number)
            const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes)
            if (at.getTime() > now.getTime()) found.push({ queueId: queue.id, queueName: queue.name, at: at.toISOString(), kind: 'daily' })
          }
        }
      }
      const interval = await this.nextInterval(queue, now)
      if (interval) found.push({ queueId: queue.id, queueName: queue.name, at: interval, kind: 'interval' })
    }
    return found.sort((left, right) => left.at.localeCompare(right.at))
  }

  async resetInterval(queue: Queue, now = new Date()): Promise<void> {
    if (this.unavailable(queue.id)) throw new Error('请在队列运行结束后重置计时')
    if (!queueTriggers(queue).interval.enabled) throw new Error('队列未启用间隔触发')
    await this.database.transaction(async tx => {
      const current = await tx.get('queues', queue.id)
      if (!current) throw new Error('队列不存在')
      if (!queueTriggers(current).interval.enabled) throw new Error('队列未启用间隔触发')
      const state = await tx.get('schedule', queue.id)
      if (this.unavailable(queue.id)) throw new Error('请在队列运行结束后重置计时')
      await tx.put('schedule', { ...state, id: queue.id, intervalResetAt: now.getTime() })
    })
    this.changed()
  }

  async remove(id: string, waiting: () => boolean) {
    if (this.unavailable(id) || waiting()) throw new Error('请在队列运行结束后删除')
    this.reserving.add(id)
    try {
      // The schedule state goes with the queue (core-models.ts); workflows that still name the queue refuse the removal.
      await this.database.transaction(async tx => {
        if (!await tx.get('queues', id)) throw new Error('队列不存在')
        await tx.remove('queues', id)
        await tx.remove('queue-results', id)
      })
    } finally { this.reserving.delete(id) }
  }

  private waitForStartup(queue: Queue, context: DispatchContext) {
    const recordFailure = async (reason: string) => {
      if (this.closing || this.unavailable(queue.id)) return
      await this.saveProgress({ id: queue.id, started: context.now.toISOString(), finished: new Date().toISOString(),
        triggers: context.triggers, results: queueItems(queue).map(item => ({ itemId: item.id, scriptId: item.scriptId,
          status: 'blocked', stage: 'preflight', error: reason })) })
      this.logger?.warn('队列「%s」没有运行（启动时触发）：%s', queue.name, reason)
      this.changed()
    }
    const fail = (reason: string) => {
      if (this.pendingStartups.delete(queue.id)) void recordFailure(reason).catch(error => this.checkFailed(queue, error))
    }
    const resume = async () => {
      if (!this.pendingStartups.delete(queue.id) || this.closing || this.unavailable(queue.id)) return
      this.reserving.add(queue.id)
      let current
      try { current = await this.database.get('queues', queue.id) }
      finally { this.reserving.delete(queue.id) }
      if (!current || current.enabled === false || current.executionTarget !== 'desktop-session' || queueTriggers(current).startup === 'never') return
      const now = new Date()
      try { this.dispatch(current, {}, { now, triggers: context.triggers }) }
      catch (error) { await recordFailure(error instanceof Error ? error.message : String(error)) }
    }
    const cancel = this.deferStartup?.(queue, () => { void resume().catch(error => this.checkFailed(queue, error)) }, fail)
    if (!cancel) return false
    this.pendingStartups.set(queue.id, cancel)
    return true
  }

  private reservation(queue: Queue, state: ScheduleState, result: Row | undefined, timing: TickContext) {
    const { now, previous, today, yesterday, startup } = timing
    const settings = queueTriggers(queue)
    const previousSlots = state.dailySlots ?? (state.slot && queue.mode === 'daily' ? [state.slot] : [])
    const dailySlots = settings.daily.enabled ? dueDailySlots(settings.daily.slots, now, previous, previousSlots) : []
    const nextInterval = this.intervalDueAt(queue, state, result?.finished)
    const triggers: QueueRunTrigger[] = []
    if (startup && settings.startup !== 'never' && (settings.startup === 'always' || state.startupDay !== today) &&
      !this.startupExclusions.has(queue.id) && !this.startupExclusions.has(queue.name) && !this.reservedStartups.has(queue.id)) triggers.push('startup')
    if (dailySlots.length) triggers.push('daily')
    if (nextInterval !== undefined && nextInterval <= now.getTime()) triggers.push('interval')
    if (triggers.length) return { triggers, state: { ...state,
      ...(triggers.includes('startup') ? { startupDay: today } : {}),
      ...(triggers.includes('interval') ? { intervalStarted: now.getTime() } : {}),
      ...(dailySlots.length ? { dailySlots: [...previousSlots.filter(slot => slot.startsWith(`${today}:`) || slot.startsWith(`${yesterday}:`)), ...dailySlots] } : {}),
    } }
  }

  tick(now = new Date()): void | Promise<void> {
    if (this.closing || this.runner.startsPaused) return
    if (this.tickTask) return this.tickTask
    const timing = { now, previous: this.previousTick, today: localDay(now), startup: this.startup,
      yesterday: localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)) }
    const task = this.checkQueues(timing).finally(() => { this.tickTask = undefined })
    this.tickTask = task
    return task
  }

  private async checkQueues(timing: TickContext) {
    const database = this.database
    let shouldRetry = false
    for (const snapshot of await database.list('queues')) {
      const { id, enabled } = snapshot
      if (this.closing || this.runner.startsPaused) return
      if (enabled === false || this.unavailable(id) || this.pendingStartups.has(id)) continue
      const schedule = queueTriggers(snapshot)
      if (!schedule.daily.enabled && !schedule.interval.enabled && (!timing.startup || schedule.startup === 'never')) continue
      try {
        this.reserving.add(id)
        let due
        try {
          due = await database.transaction(async tx => {
            const queue = await tx.get('queues', id)
            if (!queue || queue.enabled === false || this.closing || this.runner.startsPaused) return
            const state: ScheduleState = await tx.get('schedule', id) ?? { id }
            const interval = queueTriggers(queue).interval
            const result = interval.enabled && interval.anchor === 'finish' ? await tx.get('queue-results', id) : undefined
            const next = this.reservation(queue, state, result, timing)
            if (!next) return
            await tx.put('schedule', next.state)
            const { triggers } = next
            const defer = triggers.includes('startup') && queue.executionTarget === 'desktop-session'
            if (defer) return { queue, triggers, defer }
            try {
              const prepared = this.prepare(queue, {}, timing.now, triggers)
              return { queue, triggers, prepared }
            } catch (error) {
              if (!(error instanceof QueuePreflightError)) throw error
              await tx.put('queue-results', this.blockedResult(queue, timing.now.toISOString(), triggers, error))
              return { queue, triggers, blocked: true }
            }
          })
        } finally { this.reserving.delete(id) }
        this.failures.delete(id)
        if (!due || this.closing || this.runner.startsPaused) continue
        const { queue, triggers } = due
        if (triggers.includes('startup')) this.reservedStartups.add(id)
        if (due.blocked) {
          this.changed()
          continue
        }
        const context = { now: timing.now, triggers }
        try {
          if (due.defer && this.waitForStartup(queue, context)) continue
          this.dispatch(queue, {}, context, undefined, due.prepared)
        } catch (error) {
          if (!(error instanceof QueuePreflightError)) throw error
          await this.recordBlocked(queue, timing.now.toISOString(), triggers, error)
          this.changed()
        }
      } catch (error) {
        shouldRetry = true
        if (!isScheduleConflict(error)) this.checkFailed(snapshot, error)
      }
    }
    if (!shouldRetry) {
      this.previousTick = new Date(timing.now)
      this.startup = false
      this.reservedStartups.clear()
    }
  }

  async close(): Promise<void> {
    this.closing = true
    if (this.pauseState && this.active.has(this.pauseState.queueId)) this.runner.releasePause()
    for (const cancel of this.pendingStartups.values()) cancel()
    this.pendingStartups.clear()
    const queues = [...this.active.values()]
    for (const queue of queues) queue.controller.abort()
    await this.tickTask?.catch(() => {})
    await Promise.allSettled(queues.map(queue => queue.done))
  }
}
