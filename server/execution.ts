import type { Initiator } from './access.ts'
import type { TargetClose, TargetRunning } from './adapters.ts'
import type { SealedField } from './field-secrets.ts'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { contractLimits, normalizeNotice, normalizeRunResult } from './adapter-contract.ts'
import { AdapterProgress } from './adapter-progress.ts'
import { accountActive, runPolicy } from './run-policy.ts'
import type { GameDay } from './game-clock.ts'
import type { PlanTrace } from './plans.ts'
import { runUserScript } from './user-scripts.ts'
import type { MasDatabase } from './database.ts'
import type { Row, RunStorageQueries } from './storage.ts'
import { runPhases, runStageLabels, runStageStatusLabels, type PreparedTargets, type RunOptions, type RunResult, type RunOutcome, type RunPhase, type RunnerLifecycle, type RunStageEvent, type TargetRunOptions } from './run-lifecycle.ts'
import type { TargetPlan } from './environment/games.ts'
import type { InstallationSnapshot } from './environment/installations.ts'
import type { WorkflowContext } from './workflow-model.ts'
import { parseNoticeKind } from './notifications/types.ts'
import { createRunLogger, errorText, mapRunLogger } from './logging.ts'

export type Script = Row & {
  name: string
  /** Position in lists, set by moving rows up or down. */
  order?: number
  adapter: string
  command?: string
  args?: string[]
  cwd?: string
  projectPath?: string
  env?: Record<string, string>
  /** Emulator profile; a managed profile names the one instance it starts. */
  emulatorId?: string
  gameId?: string
  /** Close policy for the game and emulator after the run. Unset follows the adapter's declaration. */
  targetClose?: TargetClose
  /** What to do with a pc game that already runs. Unset follows the adapter's declaration. */
  targetRunning?: TargetRunning
  /** The resolved launch target, set by the run snapshot (ScriptManager.prepareRun). */
  target?: TargetPlan
  /** Script program (`installations` row) this script runs. */
  installationId?: string
  /** Run snapshot: the script program, set by ScriptManager.prepareRun. Its version is refreshed after a pre-run update. */
  installation?: InstallationSnapshot
  accountId?: string
  loginAccount?: string
  enabled?: boolean
  timeoutSeconds?: number
  /** Attempts per run (original RunTimesLimit). Unset uses the adapter default. */
  runTimesLimit?: number
  /** Minutes without output before an attempt is stopped (original RunTimeLimit). 0 disables. */
  runIdleMinutes?: number
  /** Successful runs per account per day in queue runs (original ProxyTimesLimit). 0 is unlimited. */
  proxyTimesLimit?: number
  /** Program the user runs once before this account's first attempt, and after it ends (original ScriptBeforeTask/ScriptAfterTask). */
  userScriptBefore?: string
  userScriptAfter?: string
  executionTarget?: 'desktop-session'
  workflow?: WorkflowContext
  /** Plan bound to the script (docs/contracts/plans.md §2.5). */
  planId?: string
  /** Set by the scheduler for queue runs, so the queue's plan applies. */
  queueId?: string
  /** Who started this run by hand. */
  initiator?: Initiator
  /** Script field keys a manual run overrides; plans do not override them. */
  runOverrides?: string[]
  /** Per-kind notification override for this 托管 (docs/contracts/notifications.md §2.6). */
  notify?: ScriptNotify
  /** Run snapshot: the game day of this run. */
  day?: GameDay
  /** Run snapshot: how plans applied. */
  plan?: PlanTrace
}

export type Run = Row & {
  name: string
  scriptId: string
  accountId?: string
  status: 'running' | 'success' | 'error' | 'cancelled'
  started: string
  finished?: string
  error?: string
  logs: string[]
  stages?: RunStageEvent[]
  output?: unknown
  /** What the adapter says about how the run ended, see RunResult. */
  result?: RunResult
  executionTarget?: Script['executionTarget']
  workflow?: WorkflowContext
  /** The queue that started this run, if any. */
  queueId?: string
  /** Who started it by hand. Runs started by a schedule or a workflow have none. */
  initiator?: Initiator
}

export type ScriptNotify = {
  /** Per-kind override for this 托管: true forces on, false mutes on every route. */
  kinds?: Record<string, boolean>
}

export type AccountNotify = {
  enabled: boolean
  /** Kinds sent to this account's recipients. Missing means each kind's `account` default. */
  kinds?: string[]
  /** Recipient per channel id, as declared by `NotificationChannel.recipient`. Secret ones are sealed (docs/contracts/credentials.md). */
  to: Record<string, string | SealedField>
}

declare module 'cordis' {
  interface Events {
    'mas/run-finished'(run: Run): void
  }
}

/** The script, its directory or its device is held by another run. Callers may wait and try again. */
export class ResourceBusyError extends Error {
  readonly code = 'MAS_RESOURCE_BUSY'

  constructor(message = '脚本、工作目录或设备已被占用') { super(message) }
}

export type Adapter = (script: Script, options: RunOptions) => Promise<void>

export type Account = Row & { name: string; loginAccount?: string; scriptId: string; enabled: boolean; args?: string[]; planId?: string;
  emulatorId?: string; gameId?: string
  /** Position in lists, set by moving rows up or down. Unset sorts last. */
  order?: number
  /** Free-form remark shown beside the account. */
  note?: string
  /** The account's own notification recipients (docs/contracts/notifications.md §2.6). */
  notify?: AccountNotify
  /** User programs run before and after this account's task. */
  scriptBefore?: string
  scriptAfter?: string
  /** Days left on a paid account: -1 or unset is unlimited, 0 skips the account. */
  remainingDays?: number
  /** Counter state kept by the host: day key, successful runs that day, last verdict and time. */
  proxyDay?: string; proxyCount?: number; lastStatus?: string; lastRunAt?: string
  /** The latest changes of its settings, newest first: who, when and the labels of the changed fields, never their values. */
  edits?: { at: string; by: string; fields: string[] }[] }

/** Where the platform of a game profile is read; a mirror of `games` fits. */
export type GameLookup = { get(id: string): { platform?: string } | undefined }

export function forAccount(games: GameLookup, script: Script, account: Account): Script {
  if (account.scriptId !== script.id || account.enabled === false) throw new Error('账号已停用或不属于此托管')
  if (!accountActive(account)) throw new Error(`账号「${account.name}」的剩余天数已用完`)
  return { ...script, name: `${script.name} · ${account.name}`, accountId: account.id, accountConfig: account.accountConfig, loginAccount: account.loginAccount,
    userScriptBefore: account.scriptBefore, userScriptAfter: account.scriptAfter,
    args: [...script.args ?? [], ...account.args ?? []],
    ...accountTarget(script, account, id => games.get(id)?.platform) }
}

type TargetSelection = { emulatorId?: string; gameId?: string }

/**
 * The selection an account runs with: its own emulator or game replaces the script's. A game of another kind
 * than the inherited half drops that half, so an account can switch between an emulator and a pc / cloud game.
 */
export function accountTarget(script: TargetSelection, account: TargetSelection, platformOf: (gameId: string) => string | undefined): TargetSelection {
  const desktop = (id: string | undefined) => !!id && ['pc', 'cloud'].includes(platformOf(id) ?? '')
  const emulatorId = account.emulatorId || (desktop(account.gameId) ? undefined : script.emulatorId)
  const gameId = account.gameId || (account.emulatorId && desktop(script.gameId) ? undefined : script.gameId)
  const result: TargetSelection = { emulatorId, gameId }
  // Keys neither side set stay absent rather than explicitly undefined.
  for (const key of ['emulatorId', 'gameId'] as const) if (result[key] === undefined && script[key] === undefined) delete result[key]
  return result
}

/** The run targets of a script: one per active account, or the script itself when it has no accounts. `accounts` may hold other scripts' accounts. */
export function targetsFor(accounts: readonly Account[], games: GameLookup, script: Script): Script[] {
  const own = accounts.filter(account => account.scriptId === script.id)
  if (!own.length) return [script]
  return own.filter(accountActive).map(account => forAccount(games, script, account))
}

export function stopProcess(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    killer.on('error', () => child.kill())
    killer.on('exit', code => { if (code) child.kill() })
    return
  }
  const pid = child.pid
  try { process.kill(-pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
  const deadline = setTimeout(() => {
    try { process.kill(-pid, 'SIGKILL') } catch { /* process group is gone */ }
  }, 4000)
  deadline.unref()
}

export const runProcess: Adapter = async (script, options) => {
  const { signal, log, started, launchProcess } = options
  if (!script.command) throw new Error('请配置可执行文件')
  signal.throwIfAborted()
  if (launchProcess) return launchProcess({ command: script.command, args: script.args, cwd: script.cwd, env: script.env }, options)
  const child = spawn(script.command, script.args ?? [], {
    cwd: script.cwd || undefined,
    env: { ...process.env, ...script.env },
    detached: process.platform !== 'win32',
    windowsHide: true,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  options.logger?.debug(`启动程序 ${script.command}，参数 ${script.args?.length ?? 0} 个${script.cwd ? `，工作目录 ${script.cwd}` : ''}`)
  const stop = () => stopProcess(child)
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream }).on('line', log)
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => {
        try { started?.() } catch (error) { stop(); reject(error) }
      })
      child.once('error', reject)
      child.once('close', (code, interruptedBy) => {
        options.logger?.debug(`程序 ${script.command} 已退出（${code ?? interruptedBy}）`)
        if (signal.aborted) reject(signal.reason)
        else if (code === 0) resolve()
        else reject(new Error(`进程结束 (${code ?? interruptedBy})`))
      })
    })
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

function canonicalPath(path: string) {
  let result: string
  try { result = realpathSync.native(path) } catch { result = resolve(path) }
  return process.platform === 'win32' ? result.toLowerCase() : result
}

/** `path:` keys compare by canonical path, so one directory is one key however it is written. */
const resourceKey = (key: string) => key.startsWith('path:') ? `path:${canonicalPath(key.slice(5))}` : key

/** 「2 分 5 秒」，一小时以上写到分。 */
export function duration(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(seconds / 60)
  if (minutes >= 60) return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
  return minutes ? `${minutes} 分 ${seconds % 60} 秒` : `${seconds} 秒`
}

export type RunPause = { queueId: string; runId: string; phase: 'pausing' | 'paused' | 'finishing' }

export class Runner {
  private readonly executingScripts = new Set<string>()
  private hold?: { state: RunPause; gate: ReturnType<typeof Promise.withResolvers<void>>; done: Promise<Run> }
  private active = new Map<string, { controller: AbortController; done: Promise<Run>; snapshot: Run }>()
  private claimed = new Set<string>()
  private accepting = true
  private startPauses = new Set<symbol>()
  private owners = new Map<string, { execute: Adapter; owner: symbol }>()

  private readonly database: MasDatabase
  private readonly history: RunStorageQueries
  private changed: (run?: Run) => void
  private finished: (run: Run) => void
  private options: { logLineLimit?: number; defaultTimeoutSeconds?: number }
  private readonly lifecycle: RunnerLifecycle

  /** Call `recoverInterrupted` once before the first start, so runs left `running` by an earlier process are closed. */
  constructor(database: MasDatabase, history: RunStorageQueries, changed: (run?: Run) => void, finished: (run: Run) => void = () => {},
    options: { logLineLimit?: number; defaultTimeoutSeconds?: number } = {}, lifecycle: RunnerLifecycle = {}) {
    this.database = database
    this.history = history
    this.changed = changed
    this.finished = finished
    this.options = options
    this.lifecycle = lifecycle
  }

  private get system() { return this.lifecycle.logger?.('execution') }

  private interrupted(run: Run, script?: Script): Run {
    const finished = new Date().toISOString()
    const stages = [...(run.stages ?? [])]
    const adapter = stages[0]?.adapter ?? script?.adapter ?? 'unknown'
    const lastTask = stages.findLast(event => event.stage === 'adapter-task')
    let error = '上次运行中断'
    if (lastTask?.status === 'started' && !stages.some(event => event.stage === 'complete-script' && event.status !== 'started')) {
      stages.push({ ...lastTask, sequence: stages.length + 1, at: finished, status: 'failed', message: error })
      if (lastTask.taskLabel) error = `${lastTask.taskLabel}：${error}`
    }
    if (stages.some(event => event.stage === 'start-script' && event.status === 'completed') && !stages.some(event => event.stage === 'complete-script')) {
      stages.push({ runId: run.id, scriptId: run.scriptId, adapter, sequence: stages.length + 1, stage: 'complete-script', status: 'started', at: finished })
    }
    for (const stage of runPhases) {
      const last = stages.findLast(event => event.stage === stage)
      if (last && last.status !== 'started') continue
      const status = last || stage === 'finish-task' ? 'failed' : 'skipped'
      stages.push({ runId: run.id, scriptId: run.scriptId, adapter, sequence: stages.length + 1, stage, status, at: finished,
        message: stage === 'finish-task' ? '上次运行中断，未能确认清理' : '上次运行中断' })
    }
    return { ...run, stages, status: 'error', error, finished }
  }

  async recoverInterrupted() {
    await this.database.transaction(async tx => {
      const runs = await tx.list('runs', { where: { status: 'running' } })
      for (const run of runs) await tx.put('runs', this.interrupted(run, await tx.get('scripts', run.scriptId)))
      if (runs.length) this.system?.warn('上次退出时有 %d 个任务没有结束，已记为中断', runs.length)
    })
  }

  register(id: string, execute: Adapter): () => void {
    if (this.owners.has(id)) throw new Error(`执行器已注册: ${id}`)
    const owner = Symbol(id)
    this.owners.set(id, { execute, owner })
    return () => { if (this.owners.get(id)?.owner === owner) this.owners.delete(id) }
  }

  adapters() { return [...this.owners.keys()] }

  defaultTimeout() { return this.options.defaultTimeoutSeconds ?? 3600 }

  private conflict(key: string) {
    if (this.claimed.has(key)) return true
    if (!key.startsWith('path:')) return false
    const withSeparator = (path: string) => path.endsWith(sep) ? path : path + sep
    return [...this.claimed].some(held => held.startsWith('path:') && (held.startsWith(withSeparator(key)) || key.startsWith(withSeparator(held))))
  }

  claimInstallation(path: string): () => void {
    return this.claim([`path:${canonicalPath(path)}`], '安装目录已被其他操作占用')
  }

  /**
   * Holds resource keys (`path:`, `installation:`, `adb:`…) for maintenance outside a run, so no run uses them meanwhile.
   * Returns the release function.
   */
  claim(keys: readonly string[], busyMessage = '资源已被其他任务占用'): () => void {
    if (!this.accepting || this.startsPaused) throw new Error('任务执行服务当前无法接纳维护操作')
    const normalized = [...new Set(keys.map(resourceKey))]
    if (normalized.some(key => this.conflict(key))) throw new Error(busyMessage)
    normalized.forEach(key => this.claimed.add(key))
    let held = true
    return () => {
      if (held) normalized.forEach(key => this.claimed.delete(key))
      held = false
    }
  }

  /** Starts a run once its record is saved. `mayStart` is asked again after saving; a false answer removes the record. */
  async startAsync(input: Script, mayStart?: () => boolean): Promise<{ run: Run; done: Promise<Run> }> {
    if (mayStart && !mayStart()) throw new Error('运行请求已失效')
    const { run, done, ready } = this.startRun(input, mayStart)
    await ready
    return { run, done }
  }

  private startRun(input: Script, mayStart?: () => boolean) {
    const database = this.database
    if (!this.accepting) throw new Error('执行服务正在退出')
    if (this.hold) throw new Error('调度已锁定，请先取消暂停并等待任务收尾')
    if (this.startsPaused) throw new Error('插件正在热重载，请稍后启动任务')
    const script = this.lifecycle.snapshot?.(input) ?? structuredClone(input)
    if (script.enabled === false) throw new Error('该托管已停用')
    const adapter = this.owners.get(script.adapter)?.execute
    if (!adapter) throw new Error(`执行器不可用: ${script.adapter}`)
    const config = script.adapterConfig as Record<string, unknown> | undefined
    const directory = script.projectPath || script.cwd || config?.installRoot
    const keys = [`script:${script.id}`]
    if (typeof directory === 'string' && directory) keys.push(`path:${canonicalPath(directory)}`)
    if (typeof script.device === 'string' && script.device) keys.push(`device:${script.device}`)
    keys.push(...(this.lifecycle.resourceKeys?.(script) ?? []).map(resourceKey).filter(key => !keys.includes(key)))
    if (keys.some(key => this.conflict(key))) throw new ResourceBusyError()
    const run: Run = { id: randomUUID(), name: script.name, scriptId: script.id, accountId: script.accountId, status: 'running', started: new Date().toISOString(), logs: [], stages: [],
      workflow: script.workflow && Object.freeze(script.workflow), executionTarget: script.executionTarget, ...script.queueId ? { queueId: script.queueId } : {},
      ...script.initiator ? { initiator: script.initiator } : {} }
    keys.forEach(key => this.claimed.add(key))
    const claimAdb = (address: string, serverPort?: number) => {
      const key = serverPort && serverPort !== 5037 ? `adb:${serverPort}:${address.trim().toLowerCase()}` : `adb:${address.trim().toLowerCase()}`
      if (keys.includes(key)) return
      if (this.claimed.has(key)) throw new Error(`ADB 设备 ${address} 已被其他任务占用`)
      keys.push(key)
      this.claimed.add(key)
    }
    const controller = new AbortController()
    let released = false
    const release = () => {
      if (released) return
      released = true
      keys.forEach(key => this.claimed.delete(key))
      this.active.delete(run.id)
      if (this.hold?.state.runId === run.id) { this.hold = undefined; this.changed(run) }
    }
    const ready = database.put('runs', run).then(async () => {
      try {
        if (mayStart && !mayStart()) throw new Error('运行请求已失效')
      } catch (error) {
        await database.remove('runs', run.id)
        throw error
      }
      this.changed(run)
    })
    const done = ready.then(async () => {
      const timeout = setTimeout(() => controller.abort(new Error('运行超时')), (script.timeoutSeconds ?? this.defaultTimeout()) * 1000)
      try {
        await this.execute(run, script, adapter, controller.signal, claimAdb)
      } finally {
        clearTimeout(timeout)
        run.finished = new Date().toISOString()
        await database.put('runs', run)
        release()
        this.changed(run)
        try { this.finished(run) } catch (error) { this.system?.error('运行结束事件处理失败：%s', errorText(error)) }
      }
      return run
    }).finally(release)
    void done.catch(error => this.system?.error('%s 的运行记录保存失败：%s', script.name, errorText(error)))
    this.active.set(run.id, { controller, done, snapshot: run })
    return { run, done, ready }
  }

  private async execute(run: Run, original: Script, adapter: Adapter, signal: AbortSignal, claimAdb: TargetRunOptions['claimAdb']) {
    const database = this.database
    const stages = run.stages!
    let writing = Promise.resolve()
    const log: RunOptions['log'] = line => {
      run.logs.push(line.slice(0, 16000))
      if (run.logs.length > (this.options.logLineLimit ?? 4000)) run.logs.shift()
      this.changed(run)
    }
    const system = this.lifecycle.logger?.(original.adapter)
    /** Lines that the timeline and the run's own record already show only go to the system log. */
    const announced = createRunLogger({ system, label: run.name })
    const logger = createRunLogger({ line: log, system, label: run.name })
    const report = (stage: RunStageEvent['stage'], status: RunStageEvent['status'], message?: string, taskLabel?: string,
      extra: Pick<RunStageEvent, 'taskId' | 'progress' | 'detail'> = {}) => {
      const event = Object.freeze({ runId: run.id, scriptId: run.scriptId, adapter: original.adapter,
        sequence: stages.length + 1, stage, status, at: new Date().toISOString(), ...(message ? { message: message.slice(0, 2000) } : {}),
        ...(taskLabel ? { taskLabel } : {}), ...(extra.taskId ? { taskId: extra.taskId } : {}),
        ...(extra.progress ? { progress: extra.progress } : {}), ...(extra.detail ? { detail: extra.detail } : {}),
        ...(run.workflow ? { workflow: run.workflow } : {}) })
      stages.push(event)
      if (stage === 'adapter-task') {
        const text = `任务「${taskLabel}」${runStageStatusLabels[status]}${message ? `：${message}` : ''}`
        if (status === 'failed') announced.warn(text)
        else if (status === 'completed' || status === 'skipped') announced.info(text)
        else announced.debug(text)
      } else announced.debug(`${runStageLabels[stage]}：${runStageStatusLabels[status]}${message ? `，${message}` : ''}`)
      const announce = () => {
        this.changed(run)
        try { this.lifecycle.stage?.(event) } catch (error) { logger.warn(`运行事件处理失败：${errorText(error)}`) }
      }
      const snapshot = structuredClone(run)
      writing = writing.then(async () => {
        await database.put('runs', snapshot)
        announce()
      }).catch(error => this.system?.error('%s 的运行阶段保存失败：%s', run.name, errorText(error)))
    }
    const options: RunOptions = { signal, log, logger, report }
    let targets: PreparedTargets | undefined
    const progress: { phase: RunPhase } = { phase: 'prepare-game' }
    let invoked = false
    let acceptsStart = true
    let outcome: RunOutcome = 'success'
    const parse = this.lifecycle.taskLogParser?.(original.adapter)
    // Log-driven adapters keep the older layout: complete-script opens after the last task. Others open it on start.
    const logDriven = !!parse
    let completeOpened = false
    const openComplete = () => {
      if (completeOpened) return
      completeOpened = true
      report('complete-script', 'started')
    }
    let observer: ReturnType<NonNullable<ReturnType<NonNullable<RunnerLifecycle['logObserver']>>>> | undefined
    try { observer = this.lifecycle.logObserver?.(original.adapter)?.(original) } catch (error) { logger.warn(`专项日志观察器不可用：${errorText(error)}`) }
    const notices = new Set<string>()
    let userBeforeRan = false
    let userScript: ((path: string | undefined, label: string, signal: AbortSignal) => Promise<void>) | undefined
    const tasks = new AdapterProgress(parse, ({ id, label, status, message, progress, detail }) => {
      started()
      report('adapter-task', status, message, label, { taskId: id, progress, detail })
    }, original)
    const started = (message?: string) => {
      if (!acceptsStart || progress.phase !== 'start-script') return
      report('start-script', 'completed', message)
      progress.phase = 'complete-script'
      if (!logDriven) openComplete()
    }
    announced.info('开始运行')
    try {
      report(progress.phase, 'started')
      signal.throwIfAborted()
      targets = await this.lifecycle.prepare?.(original, { ...options, claimAdb })
      signal.throwIfAborted()
      report(progress.phase, this.lifecycle.prepare ? 'completed' : 'skipped')
      const script = targets?.script ?? original
      progress.phase = 'start-script'
      report(progress.phase, 'started')
      await this.lifecycle.before?.(script, options)
      signal.throwIfAborted()
      invoked = true
      this.executingScripts.add(run.id)
      this.changed(run)
      const policy = runPolicy(original, this.lifecycle.runDefaults?.(original.adapter))
      let lastActivity = Date.now()
      const active = (text: string) => { lastActivity = Date.now(); return text }
      const adapterOptions: RunOptions = { ...options, target: targets?.target ?? { kind: 'other' }, started, logger: mapRunLogger(logger, active), log: line => {
        lastActivity = Date.now()
        log(line)
        if (logDriven) tasks.line(line)
        try { observer?.line(line) } catch { /* a summary observer must not interrupt the script */ }
      }, notice: value => {
        if (!acceptsStart) return
        try {
          // Adapters reach this through adapterFeature, which prefixes their declared keys; the host uses `host:` kinds directly.
          const notice = normalizeNotice(value, { prefixed: true })
          const { source, key } = parseNoticeKind(notice.key)!
          if (source !== 'host' && source !== original.adapter) throw new TypeError(`通知来源 ${source} 不属于本次运行`)
          const dedup = `${notice.key}\u0000${notice.instance ?? ''}`
          if (notices.has(dedup)) return
          if (notices.size >= contractLimits.noticesPerRun) throw new TypeError(`每次运行最多发送 ${contractLimits.noticesPerRun} 条运行中通知`)
          notices.add(dedup)
          this.lifecycle.notice?.({ ...notice, key, kind: notice.key, source, runId: run.id, name: run.name, scriptId: run.scriptId, accountId: run.accountId,
            adapter: original.adapter, at: new Date().toISOString() })
        } catch (error) { logger.warn(`运行中通知无效，已忽略：${errorText(error)}`) }
      }, task: event => {
        if (!acceptsStart) return
        lastActivity = Date.now()
        try { tasks.push(event) } catch (error) { logger.warn(`专项事件无效，已忽略：${errorText(error)}`) }
      }, result: value => {
        run.result = normalizeRunResult(value)
      }, output: value => {
        const encoded = JSON.stringify(value)
        if (encoded === undefined || Buffer.byteLength(encoded) > 64 * 1024) throw new Error('运行结果必须是 64 KiB 以内的 JSON')
        run.output = JSON.parse(encoded)
      } }
      // Failure here only produces a notice. The account still runs, as in the original.
      userScript = async (path, label, signal) => {
        const failure = await runUserScript(path, label, { signal, log })
        if (!failure) return
        logger.warn(failure)
        adapterOptions.notice?.({ key: 'host:user-script', instance: label, level: 'error', title: `${run.name} ${label}失败`.slice(0, contractLimits.noticeTitle), body: failure.slice(0, contractLimits.noticeBody) })
      }
      userBeforeRan = true
      await userScript(original.userScriptBefore, '任务前脚本', signal)
      signal.throwIfAborted()
      const invoke = (attempt: RunOptions) => {
        if (this.lifecycle.execute) return this.lifecycle.execute(script, attempt, adapter)
        if (script.executionTarget) throw new Error('任务执行位置不可用')
        return adapter(script, attempt)
      }
      // One run may take several attempts. Only the adapter call repeats, the prepared devices stay as they are.
      for (let attempt = 1; ; attempt++) {
        const stalled = new AbortController()
        lastActivity = Date.now()
        const idleMs = policy.idleMinutes * 60_000
        const watch = idleMs > 0 ? setInterval(() => {
          if (Date.now() - lastActivity > idleMs) stalled.abort(new Error(`日志超时：${policy.idleMinutes} 分钟没有新的输出`))
        }, Math.max(1000, Math.min(15_000, idleMs / 4))) : undefined
        watch?.unref()
        try {
          await invoke({ ...adapterOptions, signal: AbortSignal.any([signal, stalled.signal]) })
          break
        } catch (error) {
          const failure = stalled.signal.aborted && !signal.aborted ? stalled.signal.reason : error
          if (signal.aborted || attempt >= policy.attempts || (failure as { retryable?: unknown } | undefined)?.retryable === false) throw failure
          const message = failure instanceof Error ? failure.message : String(failure)
          logger.warn(`第 ${attempt}/${policy.attempts} 次尝试失败：${message}，准备重试`)
          tasks.interrupt('failed', message)
        } finally { clearInterval(watch) }
      }
      signal.throwIfAborted()
      started('执行器已返回结果')
      openComplete()
      report('complete-script', 'completed')
    } catch (error) {
      run.error = error instanceof Error ? error.message : String(error)
      outcome = signal.aborted && (this.hold?.state.runId === run.id || signal.reason?.message === '用户停止任务') ? 'cancelled' : 'error'
      if (progress.phase === 'complete-script') {
        run.error = tasks.interrupt(outcome === 'cancelled' ? 'cancelled' : 'failed', run.error)
        openComplete()
      }
      report(progress.phase, outcome === 'cancelled' ? 'cancelled' : 'failed', run.error)
      if (progress.phase === 'prepare-game') report('start-script', 'skipped')
      if (progress.phase !== 'complete-script') report('complete-script', 'skipped')
    } finally {
      acceptsStart = false
      this.executingScripts.delete(run.id)
      const hold = this.hold
      if (hold?.state.runId === run.id) {
        if (hold.state.phase === 'pausing') hold.state.phase = 'paused'
        this.changed(run)
        await hold.gate.promise
        // The script signal was cancelled. Cleanup gets its own lifetime.
        options.signal = new AbortController().signal
      }
      const failures: string[] = []
      try {
        report('finish-task', 'started')
        if (invoked) await this.lifecycle.after?.(targets?.script ?? original, options, outcome)
        // Paired with the before script: it runs once even when the task failed or was cancelled.
        if (userBeforeRan) await userScript?.(original.userScriptAfter, '任务后脚本', options.signal.aborted ? new AbortController().signal : options.signal)
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error))
      }
      try { await targets?.close(outcome) } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error))
      }
      if (failures.length) {
        const message = failures.join('。')
        // When this decides the outcome, the closing line in the system log says it.
        createRunLogger({ line: log, system: outcome === 'success' ? undefined : system, label: run.name }).error(`运行收尾失败：${message}`)
        report('finish-task', 'failed', message)
        if (outcome === 'success' || hold?.state.runId === run.id) {
          outcome = 'error'
          run.error = message
        }
      } else report('finish-task', 'completed')
      if (observer && !run.result) {
        try {
          const summary = observer.finish(outcome)
          if (summary) run.result = normalizeRunResult(summary)
        } catch (error) { logger.warn(`专项摘要无效，已忽略：${errorText(error)}`) }
      }
      run.status = outcome
      const took = `用时 ${duration(Date.now() - Date.parse(run.started))}`
      const summary = run.result?.summary ? `：${run.result.summary}` : ''
      if (outcome === 'error') announced.error(`运行失败，${took}：${run.error}`)
      else if (outcome === 'cancelled') announced.info(`运行已取消，${took}`)
      else if (run.result && run.result.outcome !== 'completed') announced.warn(`运行结束，但${run.result.outcome === 'failed' ? '专项报告失败' : '有内容未完成'}，${took}${summary}`)
      else announced.info(`运行成功，${took}${summary}`)
      await writing
    }
  }

  /** A run of this process that has not finished yet. Finished and earlier runs are read with `getAsync`. */
  activeRun(id: string): Run | undefined { return this.active.get(id)?.snapshot }

  /** Runs of this process that have not finished yet. */
  activeRuns(): Run[] { return [...this.active.values()].map(task => task.snapshot) }

  async getAsync(id: string): Promise<Run | undefined> {
    return this.active.get(id)?.snapshot ?? await this.database.get('runs', id)
  }

  async listAsync(): Promise<Run[]> {
    const runs = await this.history.recentRuns() as Run[]
    return runs.map(run => this.active.get(run.id)?.snapshot ?? run)
  }

  async summaryAsync() {
    return (await this.listAsync()).map(({ logs, stages, output, result, ...summary }) => summary)
  }

  get pauseState() { return this.hold?.state }

  canPause(id: string) {
    const task = this.active.get(id)
    return !this.hold && !!task && !task.controller.signal.aborted && this.executingScripts.has(id)
  }

  pauseScript(queueId: string, runId: string) {
    if (!this.canPause(runId)) throw new Error('当前脚本不处于可暂停的执行阶段')
    const task = this.active.get(runId)!
    this.hold = { state: { queueId, runId, phase: 'pausing' }, gate: Promise.withResolvers<void>(), done: task.done }
    task.controller.abort(new Error('用户暂停任务'))
    this.changed()
  }

  resumeScript(queueId: string, runId: string) {
    const state = this.pauseState
    if (!state || state.queueId !== queueId || state.runId !== runId || state.phase !== 'paused') {
      throw new Error('此任务当前未处于已暂停状态')
    }
    this.releasePause()
  }

  releasePause() {
    if (!this.hold) return
    this.hold.state.phase = 'finishing'
    this.hold.gate.resolve()
    this.changed()
  }

  async waitForResume(signal: AbortSignal) {
    while (this.hold && !signal.aborted) {
      const cancelled = Promise.withResolvers<void>()
      const stop = () => cancelled.resolve()
      signal.addEventListener('abort', stop, { once: true })
      try { await Promise.race([this.hold.done.catch(() => {}), cancelled.promise]) }
      finally { signal.removeEventListener('abort', stop) }
    }
  }

  stop(id: string): void {
    if (this.hold?.state.runId === id) throw new Error('请先取消暂停并等待任务收尾')
    const task = this.active.get(id)
    if (!task) throw new Error('任务当前未在运行')
    task.controller.abort(new Error('用户停止任务'))
  }

  busy(): boolean { return this.active.size > 0 || this.claimed.size > 0 }

  get startsPaused(): boolean { return !!this.hold || this.startPauses.size > 0 || this.lifecycle.startsPaused?.() === true }

  pauseStarts(): () => void {
    const pause = Symbol()
    this.startPauses.add(pause)
    return () => { this.startPauses.delete(pause) }
  }

  async close(): Promise<void> {
    this.accepting = false
    this.releasePause()
    const active = [...this.active.values()]
    for (const task of active) task.controller.abort(new Error('用户停止任务'))
    await Promise.allSettled(active.map(task => task.done))
  }
}
