import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { AdapterProgress, restoreTaskProgress } from './adapter-progress.ts'
import type { MasDatabase, ModelReference } from './database.ts'
import type { Store, Row, RunStorageQueries } from './storage.ts'
import { runPhases, type PreparedTargets, type RunOptions, type RunOutcome, type RunPhase, type RunnerLifecycle, type RunStageEvent, type TargetRunOptions } from './run-lifecycle.ts'
import type { WorkflowContext } from './workflow-model.ts'

export type Script = Row & {
  name: string
  adapter: string
  command?: string
  args?: string[]
  cwd?: string
  projectPath?: string
  env?: Record<string, string>
  emulatorId?: string
  emulatorInstance?: string
  gameId?: string
  accountId?: string
  loginAccount?: string
  enabled?: boolean
  timeoutSeconds?: number
  executionTarget?: 'desktop-session'
  workflow?: WorkflowContext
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
  executionTarget?: Script['executionTarget']
  workflow?: WorkflowContext
}

declare module 'cordis' {
  interface Events {
    'mas/run-finished'(run: Run): void
  }
}

export type Adapter = (script: Script, options: RunOptions) => Promise<void>

export type Account = Row & { name: string; loginAccount?: string; scriptId: string; enabled: boolean; args?: string[]; planId?: string;
  emulatorId?: string; emulatorInstance?: string }

export const accountPlanReference: ModelReference = {
  path: 'planId', target: 'plans', sourceLabel: '账号', targetLabel: '计划',
}

export function forAccount(store: Store, script: Script, account: Account): Script {
  if (account.scriptId !== script.id || account.enabled === false) throw new Error('账号已停用或不属于此托管')
  const plan = account.planId ? store.get('plans', account.planId) : undefined
  if (account.planId && !plan) throw new Error(`账号「${account.name}」引用的计划「${account.planId}」不存在，请重新选择计划`)
  return { ...script, name: `${script.name} · ${account.name}`, accountId: account.id, accountConfig: account.accountConfig, loginAccount: account.loginAccount,
    args: [...script.args ?? [], ...account.args ?? []], tasks: plan?.tasks ?? script.tasks,
    ...(account.emulatorId ? { emulatorId: account.emulatorId, emulatorInstance: account.emulatorInstance } : {}) }
}

export function targetsFor(store: Store, script: Script): Script[] {
  const accounts = store.list<Account>('accounts').filter(account => account.scriptId === script.id)
  if (!accounts.length) return [script]
  return accounts.filter(account => account.enabled !== false).map(account => forAccount(store, script, account))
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

export type RunPause = { queueId: string; runId: string; phase: 'pausing' | 'paused' | 'finishing' }

export class Runner {
  private readonly executingScripts = new Set<string>()
  private hold?: { state: RunPause; gate: ReturnType<typeof Promise.withResolvers<void>>; done: Promise<Run> }
  private active = new Map<string, { controller: AbortController; done: Promise<Run>; snapshot: Run }>()
  private claimed = new Set<string>()
  private accepting = true
  private startPauses = new Set<symbol>()
  private owners = new Map<string, { execute: Adapter; owner: symbol }>()

  private store: Store
  private changed: () => void
  private finished: (run: Run) => void
  private options: { logLineLimit?: number; defaultTimeoutSeconds?: number }
  private readonly lifecycle: RunnerLifecycle
  private readonly persistence?: { database: MasDatabase; history: RunStorageQueries }

  constructor(store: Store, changed: () => void, finished: (run: Run) => void = () => {}, options: { logLineLimit?: number; defaultTimeoutSeconds?: number } = {},
    lifecycle: RunnerLifecycle = {}, persistence?: { database: MasDatabase; history: RunStorageQueries }) {
    this.store = store
    this.changed = changed
    this.finished = finished
    this.options = options
    this.lifecycle = lifecycle
    this.persistence = persistence
    if (!persistence) for (const run of this.store.list<Run>('runs').filter(run => run.status === 'running')) {
      this.store.put('runs', this.interrupted(run, this.store.get<Script>('scripts', run.scriptId)))
    }
  }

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
    if (!this.persistence) return
    const { database } = this.persistence
    await database.transaction(async tx => {
      const runs = await tx.list<Run>('runs', { where: { status: 'running' } })
      for (const run of runs) await tx.put('runs', this.interrupted(run, await tx.get<Script>('scripts', run.scriptId)))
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
    if (!this.accepting || this.startsPaused) throw new Error('任务执行服务当前无法接纳维护操作')
    const key = 'path:' + canonicalPath(path)
    if (this.conflict(key)) throw new Error('安装目录已被其他操作占用')
    this.claimed.add(key)
    let held = true
    return () => {
      if (held) this.claimed.delete(key)
      held = false
    }
  }

  start(input: Script): { run: Run; done: Promise<Run> } {
    const { run, done } = this.startRun(input)
    return { run, done }
  }

  async startAsync(input: Script, mayStart?: () => boolean): Promise<{ run: Run; done: Promise<Run> }> {
    if (mayStart && !mayStart()) throw new Error('运行请求已失效')
    if (!this.persistence) return this.start(input)
    const { run, done, ready } = this.startRun(input, this.persistence.database, mayStart)
    await ready
    return { run, done }
  }

  private startRun(input: Script, database?: MasDatabase, mayStart?: () => boolean) {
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
    const address = config?.address || script.address
    if (typeof address === 'string' && address) keys.push(`adb:${address.trim().toLowerCase()}`)
    const handle = config?.windowHandle || script.windowHandle
    if (typeof handle === 'number' && handle > 0) keys.push(`win32:${handle}`)
    keys.push(...(this.lifecycle.resourceKeys?.(script) ?? []))
    if (keys.some(key => this.conflict(key))) throw new Error('脚本、工作目录或设备已被占用')
    const run: Run = { id: randomUUID(), name: script.name, scriptId: script.id, accountId: script.accountId, status: 'running', started: new Date().toISOString(), logs: [], stages: [],
      workflow: script.workflow && Object.freeze(script.workflow), executionTarget: script.executionTarget }
    if (!database) this.store.put('runs', run)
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
      if (this.hold?.state.runId === run.id) { this.hold = undefined; this.changed() }
    }
    const ready = database ? database.put('runs', run).then(async () => {
      try {
        if (mayStart && !mayStart()) throw new Error('运行请求已失效')
      } catch (error) {
        await database.remove('runs', run.id)
        throw error
      }
      this.changed()
    }) : Promise.resolve()
    const done = ready.then(async () => {
      const timeout = setTimeout(() => controller.abort(new Error('运行超时')), (script.timeoutSeconds ?? this.defaultTimeout()) * 1000)
      try {
        await this.execute(run, script, adapter, controller.signal, claimAdb, database)
      } finally {
        clearTimeout(timeout)
        run.finished = new Date().toISOString()
        if (database) await database.put('runs', run)
        else this.store.put('runs', run)
        release()
        this.changed()
        try { this.finished(run) } catch (error) { console.error('运行结束事件处理失败', error) }
      }
      return run
    }).finally(release)
    if (database) void done.catch(error => console.error('运行记录保存失败', error))
    this.active.set(run.id, { controller, done, snapshot: run })
    if (!database) this.changed()
    return { run, done, ready }
  }

  private async execute(run: Run, original: Script, adapter: Adapter, signal: AbortSignal, claimAdb: TargetRunOptions['claimAdb'],
    database?: MasDatabase) {
    const stages = run.stages!
    let writing = Promise.resolve()
    const log: RunOptions['log'] = line => {
      run.logs.push(line.slice(0, 16000))
      if (run.logs.length > (this.options.logLineLimit ?? 4000)) run.logs.shift()
      this.changed()
    }
    const report = (stage: RunStageEvent['stage'], status: RunStageEvent['status'], message?: string, taskLabel?: string) => {
      const event = Object.freeze({ runId: run.id, scriptId: run.scriptId, adapter: original.adapter,
        sequence: stages.length + 1, stage, status, at: new Date().toISOString(), ...(message ? { message: message.slice(0, 2000) } : {}),
        ...(taskLabel ? { taskLabel } : {}), ...(run.workflow ? { workflow: run.workflow } : {}) })
      stages.push(event)
      const announce = () => {
        this.changed()
        try { this.lifecycle.stage?.(event) } catch (error) { log(`运行事件处理失败: ${String(error)}`) }
      }
      if (database) {
        const snapshot = structuredClone(run)
        writing = writing.then(async () => {
          await database.put('runs', snapshot)
          announce()
        }).catch(error => console.error('运行阶段保存失败', error))
      } else {
        this.store.put('runs', run)
        announce()
      }
    }
    const options: RunOptions = { signal, log, report }
    let targets: PreparedTargets | undefined
    const progress: { phase: RunPhase } = { phase: 'prepare-game' }
    let invoked = false
    let acceptsStart = true
    let outcome: RunOutcome = 'success'
    const parse = this.lifecycle.taskLogParser?.(original.adapter)
    const tasks = parse && new AdapterProgress(parse, (event, message) => {
      started()
      report('adapter-task', event.status, message, event.label)
    })
    const started = (message?: string) => {
      if (!acceptsStart || progress.phase !== 'start-script') return
      report('start-script', 'completed', message)
      progress.phase = 'complete-script'
      if (!tasks) report('complete-script', 'started')
    }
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
      this.changed()
      const adapterOptions: RunOptions = { ...options, started, log: tasks ? line => {
        log(line)
        tasks.line(line)
      } : log, output: value => {
        const encoded = JSON.stringify(value)
        if (encoded === undefined || Buffer.byteLength(encoded) > 64 * 1024) throw new Error('运行结果必须是 64 KiB 以内的 JSON')
        run.output = JSON.parse(encoded)
      } }
      if (this.lifecycle.execute) await this.lifecycle.execute(script, adapterOptions, adapter)
      else if (script.executionTarget) throw new Error('任务执行位置不可用')
      else await adapter(script, adapterOptions)
      signal.throwIfAborted()
      started('执行器已返回结果')
      if (tasks) report('complete-script', 'started')
      report('complete-script', 'completed')
    } catch (error) {
      run.error = error instanceof Error ? error.message : String(error)
      outcome = signal.aborted && (this.hold?.state.runId === run.id || signal.reason?.message === '用户停止任务') ? 'cancelled' : 'error'
      if (tasks && progress.phase === 'complete-script') {
        run.error = tasks.interrupt(outcome === 'cancelled' ? 'cancelled' : 'failed', run.error)
        report('complete-script', 'started')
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
        this.changed()
        await hold.gate.promise
        // The script signal was cancelled. Cleanup gets its own lifetime.
        options.signal = new AbortController().signal
      }
      const failures: string[] = []
      try {
        report('finish-task', 'started')
        if (invoked) await this.lifecycle.after?.(targets?.script ?? original, options, outcome)
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error))
      }
      try { await targets?.close() } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error))
      }
      if (failures.length) {
        const message = failures.join('。')
        log(`运行收尾失败: ${message}`)
        report('finish-task', 'failed', message)
        if (outcome === 'success' || hold?.state.runId === run.id) {
          outcome = 'error'
          run.error = message
        }
      } else report('finish-task', 'completed')
      run.status = outcome
      await writing
    }
  }

  private withTaskHistory(run: Run | undefined) {
    const adapter = run?.stages?.[0]?.adapter
    const parse = adapter && this.lifecycle.taskLogParser?.(adapter)
    return run && parse ? restoreTaskProgress(run, parse) : run
  }

  get(id: string): Run | undefined { return this.active.get(id)?.snapshot ?? this.withTaskHistory(this.store.get<Run>('runs', id)) }

  async getAsync(id: string): Promise<Run | undefined> {
    if (!this.persistence) return this.get(id)
    return this.active.get(id)?.snapshot ?? this.withTaskHistory(await this.persistence.database.get<Run>('runs', id))
  }

  list(): Run[] {
    return this.store.recentRuns<Run>().map(run => this.active.get(run.id)?.snapshot ?? run)
  }

  summary() {
    return this.list().map(({ logs, stages, output, ...summary }) => summary)
  }

  async listAsync(): Promise<Run[]> {
    if (!this.persistence) return this.list()
    const runs = await this.persistence.history.recentRuns() as Run[]
    return runs.map(run => this.active.get(run.id)?.snapshot ?? run)
  }

  async summaryAsync() {
    return (await this.listAsync()).map(({ logs, stages, output, ...summary }) => summary)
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
