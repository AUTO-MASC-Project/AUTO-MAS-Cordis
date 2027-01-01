import { errorText, type LogLevel, type SystemLogger } from './logging.ts'
import type { Initiator } from './access.ts'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { runBlocklyProgram, type BlocklyProgram } from './blockly-compiler.ts'
import type { MasDatabase } from './database.ts'
import { ResourceBusyError, type Run, type Runner, type Script } from './execution.ts'
import type { QueueFinished } from './scheduler.ts'
import type { ScriptManager } from './script-manager.ts'
import type { Row } from './storage.ts'
import {
  activeRunStatuses, copyWorkflowValue, encodeWorkflowValue, evaluateWorkflowValue, interruptWorkflowRun, isWorkflow, isWorkflowRun,
  matchesVariableType, readWorkflow, statementBranches, walkStatements, workflowLimits, workflowTruthy,
  type Json, type Workflow, type WorkflowFrame, type WorkflowRun, type WorkflowStatement, type WorkflowStep, type WorkflowThread,
  type WorkflowScriptResult, type WorkflowThreadState, type WorkflowTrigger, type WorkflowValue,
} from './workflow-model.ts'
import type { WorkflowNodeRegistry } from './workflow-nodes.ts'

export type WorkflowNodeLibrary = {
  list(): { id: string; name: string; versions: number[] }[] | Promise<{ id: string; name: string; versions: number[] }[]>
  program(id: string, version: number): Promise<{ program: BlocklyProgram; name: string }>
}

type WorkflowEngineOptions = {
  changed: () => void; warn: (error: unknown) => void; logger?: SystemLogger; library?: () => WorkflowNodeLibrary | undefined
  registry?: WorkflowNodeRegistry
  /** A wake-up later than this counts as overdue. */
  overdueToleranceMs?: number
  /** How long a script step waits for a busy script, directory or device when the block sets no limit. */
  busyWaitSeconds?: number
}

type HostEvents = { 'run-finished': Run; 'queue-finished': Readonly<QueueFinished>; 'scheduler-idle': unknown }
type Wake = { kind: 'time'; now: number } | { kind: 'event'; payload: Json } | { kind: 'confirm' }
type Live = {
  run: WorkflowRun; workflow: Workflow; controller: AbortController; reason?: 'cancel' | 'end' | 'close' | 'failure'
  waiters: Map<string, (result: Wake) => void>; done: Promise<void>
  /** The thread that reached the "end workflow" block. */
  endedBy?: string
}
/** Timed starts already fired on `day`, one record per workflow. The id is the workflow id. */
type Reservation = Row & { day: string; times: string[] }

declare module './database.ts' {
  interface MasTables {
    'workflow-schedule': Reservation
  }
}
type Outcome = { id: string; status: 'started' | 'queued' | 'skipped' }

/** Not catchable by a try block: the run exceeded one of its limits. */
class LimitError extends Error {}

const timestamp = () => new Date().toISOString()
const endings: Partial<Record<WorkflowRun['status'], { level: LogLevel; text: string }>> = {
  success: { level: 'info', text: '运行成功' }, cancelled: { level: 'info', text: '已取消' }, waiting: { level: 'info', text: '等待下次启动后继续' },
  error: { level: 'error', text: '运行失败' }, blocked: { level: 'error', text: '未能开始' }, interrupted: { level: 'warn', text: '被中断' },
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

/** Turns a finished script run into the value a workflow stores. Old log lines are dropped first when it would exceed the value limit. */
function scriptResult(child: Run): WorkflowScriptResult {
  let output: Json | undefined
  let problem: string | undefined
  if (child.output !== undefined) {
    try { output = copyWorkflowValue(child.output, '脚本输出') } catch (error) { problem = message(error) }
  }
  const success = child.status === 'success' && !problem
  const result: WorkflowScriptResult = {
    success, status: success ? 'success' : child.status === 'cancelled' ? 'cancelled' : 'error',
    ...(child.result?.outcome ? { outcome: child.result.outcome } : {}), ...(child.result?.summary ? { summary: child.result.summary } : {}),
    ...(problem ?? child.error ? { error: problem ?? child.error } : {}), ...(output === undefined ? {} : { output }),
    ...(child.result?.fields ? { fields: child.result.fields } : {}), ...(child.result?.sections ? { sections: child.result.sections } : {}),
    logs: [...child.logs ?? []], runId: child.id, started: child.started, ...(child.finished ? { finished: child.finished } : {}),
    ...(child.finished ? { seconds: Math.max(0, Math.round((Date.parse(child.finished) - Date.parse(child.started)) / 1000)) } : {}),
  }
  const size = () => Buffer.byteLength(JSON.stringify(result))
  // Keep the newest lines: the end of a log says how the run finished.
  while (result.logs.length && size() > workflowLimits.valueBytes) {
    result.logs.splice(0, Math.max(1, Math.ceil(result.logs.length / 4)))
    result.logsTruncated = true
  }
  return result
}
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/u

function payloadOf(value: unknown, fallback: Json = null): Json {
  try { return copyWorkflowValue(value, '触发载荷') } catch { return fallback }
}

export class WorkflowEngine {
  private readonly db: MasDatabase
  private readonly runner: Runner
  private readonly scripts: ScriptManager
  private readonly options: WorkflowEngineOptions
  private readonly definitions = new Map<string, Workflow>()
  private readonly active = new Map<string, Live>()
  private readonly reserving = new Set<string>()
  private readonly queues = new Map<string, WorkflowRun[]>()
  private readonly armed = new Map<string, (() => void)[]>()
  private readonly hooks = new Map<string, { workflowId: string; threadId: string }>()
  private readonly listeners: { [K in keyof HostEvents]: Set<(event: HostEvents[K]) => void> } = {
    'run-finished': new Set(), 'queue-finished': new Set(), 'scheduler-idle': new Set(),
  }
  private readonly pending = new Map<string, { kind: WorkflowTrigger['kind']; hits: Map<string, Json> }>()
  private readonly writes = new Map<string, Promise<unknown>>()
  /** Runs whose outcome is decided and whose last write is still on its way, by run ID. */
  private readonly settling = new Map<string, Live>()
  private tickTask?: Promise<void>
  private hooksListener?: () => void
  private closing = false

  constructor(database: MasDatabase, runner: Runner, scripts: ScriptManager, options: WorkflowEngineOptions) {
    this.db = database
    this.runner = runner
    this.scripts = scripts
    this.options = options
  }

  /** Loads definitions, freezes runs that were cut off mid-statement and resumes runs that were only waiting. */
  async initialize() {
    for (const workflow of await this.db.list('workflows')) if (isWorkflow(workflow)) this.definitions.set(workflow.id, workflow)
    const queued: WorkflowRun[] = []
    for (const run of await this.db.list('workflow-runs')) {
      if (!isWorkflowRun(run)) continue
      if (run.status === 'queued') queued.push(run)
      if (!activeRunStatuses.includes(run.status)) continue
      if (run.threads.some(thread => thread.status === 'running')) {
        await this.db.put('workflow-runs', interruptWorkflowRun(run, '后端在工作流结束前退出'))
        for (const step of await this.db.list('workflow-steps', { where: { runId: run.id } })) {
          if (step.status === 'running' && step.kind !== 'wait') await this.db.put('workflow-steps', { ...step, status: 'interrupted', finished: timestamp() })
        }
      } else if (this.active.has(run.workflowId)) {
        await this.db.put('workflow-runs', { ...run, status: 'cancelled', finished: timestamp(), error: '同一工作流存在另一个未结束的运行' })
      } else this.launch(run, true)
    }
    for (const run of queued.sort((first, second) => first.started.localeCompare(second.started))) {
      const queue = this.queues.get(run.workflowId) ?? []
      queue.push(run)
      this.queues.set(run.workflowId, queue)
    }
    for (const id of this.queues.keys()) this.startQueued(id)
    this.rearmAll()
  }

  private valid<T extends Row>(rows: T[], check: (row: unknown) => boolean) { return rows.filter(check) }

  async readAll() {
    return this.valid(await this.db.list('workflows'), isWorkflow).map(({ workspace, ...workflow }) => ({
      ...workflow, editable: workspace !== undefined, running: this.active.has(workflow.id),
      hooks: workflow.program.threads.flatMap(thread => thread.trigger.kind === 'http' ? [this.hookPath(workflow.id, thread.trigger.name)] : []),
    }))
  }

  async read(id: string) {
    const workflow = await this.db.get('workflows', id)
    if (!workflow || !isWorkflow(workflow)) throw new Error('工作流不存在')
    return workflow
  }

  async readRuns(workflowId?: string) {
    const rows = this.valid(await this.db.list('workflow-runs', workflowId ? { where: { workflowId } } : undefined), isWorkflowRun)
    return rows.sort((first, second) => second.started.localeCompare(first.started)).slice(0, 100).map(({ definition, variables, threads, ...run }) => ({
      ...run, threads: threads.map(({ frames, payload, logs, ...thread }) => thread) }))
  }

  async readRun(id: string) {
    const run = (this.liveRun(id) ?? this.settling.get(id))?.run ?? await this.db.get('workflow-runs', id)
    if (!run || !isWorkflowRun(run)) throw new Error('工作流运行记录不存在')
    const steps = (await this.db.list('workflow-steps', { where: { runId: id } })).sort((first, second) => first.seq - second.seq)
    return { ...structuredClone(run), stepList: steps }
  }

  private liveRun(runId: string) { return [...this.active.values()].find(live => live.run.id === runId) }

  async sources() {
    const accounts = this.scripts.listAccounts()
    const available = this.runner.adapters()
    return {
      scripts: this.scripts.list().filter(script => script.enabled !== false && available.includes(script.adapter)).map(script => {
        const rows = accounts.filter(account => account.scriptId === script.id)
        return { id: script.id, name: script.name, adapter: script.adapter, requiresAccount: rows.length > 0,
          accounts: rows.filter(account => account.enabled !== false).map(({ id, name }) => ({ id, name })) }
      }),
      published: await this.options.library?.()?.list() ?? [],
      nodes: this.options.registry?.nodes() ?? [],
      triggers: this.options.registry?.triggers() ?? [],
      queues: (await this.db.list('queues', { fields: ['name'] })).map(({ id, name }) => ({ id, name: name ?? id })),
      limits: workflowLimits,
    }
  }

  /** Verifies that everything the program refers to exists right now. Structure was checked by `readWorkflow`. */
  /**
   * Saving and enabling check everything. A run that is starting leaves scripts out: a script that has since been
   * disabled or removed makes its step complete with a failed result, like any other script failure.
   */
  private async check(workflow: Workflow, starting = false) {
    const available = this.runner.adapters()
    const library = this.options.library?.()
    const published = await library?.list() ?? []
    const registry = this.options.registry
    const trigger = (value: WorkflowTrigger) => {
      if (value.kind !== 'plugin') return
      const spec = registry?.trigger(value.trigger)
      if (!spec) throw new Error(`插件触发器 ${value.trigger} 不可用，提供它的插件可能已停用`)
      registry!.config(spec, value.config)
    }
    for (const thread of workflow.program.threads) {
      const label = thread.label ?? '线程'
      try {
        trigger(thread.trigger)
        walkStatements(thread.body, statement => {
          if (statement.kind === 'run-script') {
            if (starting) return
            const hosted = this.scripts.get(statement.scriptId)
            if (!hosted || hosted.enabled === false) throw new Error('托管已停用或不存在')
            if (!available.includes(hosted.adapter)) throw new Error(`托管「${hosted.name}」的执行插件未启用`)
            if (statement.input && !this.scripts.jsonInputField(hosted.adapter)) throw new Error(`托管「${hosted.name}」不支持 JSON 输入`)
            const accounts = this.scripts.listAccounts(hosted.id)
            if (!statement.accountId && accounts.length) throw new Error(`请为托管「${hosted.name}」选择一个启用的账号`)
            if (statement.accountId && !accounts.some(account => account.id === statement.accountId && account.enabled !== false)) {
              throw new Error(`托管「${hosted.name}」的账号已停用或不存在`)
            }
          } else if (statement.kind === 'call-node') {
            if (!published.find(entry => entry.id === statement.nodeId)?.versions.includes(statement.version)) throw new Error('已发布节点版本不存在')
          } else if (statement.kind === 'plugin') {
            const spec = registry?.node(statement.node)
            if (!spec) throw new Error(`插件节点 ${statement.node} 不可用，提供它的插件可能已停用`)
            try { registry!.config(spec, statement.config) } catch (error) { throw new Error(`${spec.name}：${message(error)}`) }
          } else if (statement.kind === 'wait' && statement.wait.mode === 'event') trigger(statement.wait.trigger)
        })
      } catch (error) { throw new Error(`${label}：${message(error)}`) }
    }
  }

  async save(input: unknown) {
    const workflow = readWorkflow(input)
    const current = workflow.id ? await this.db.get('workflows', workflow.id) : undefined
    if (workflow.id && !current) throw new Error('工作流不存在')
    if ((current?.revision ?? 0) !== workflow.revision) throw new Error('工作流已被修改，请重新打开后再保存')
    await this.check(workflow)
    const saved: Workflow = { ...workflow, id: workflow.id || randomUUID(), revision: workflow.revision + 1 }
    await this.db.put('workflows', saved)
    this.definitions.set(saved.id, saved)
    this.rearm(saved)
    this.options.changed()
    return saved
  }

  async setEnabled(id: string, enabled: boolean) {
    const workflow = await this.read(id)
    if (enabled) await this.check(workflow)
    const saved = { ...workflow, enabled }
    await this.db.put('workflows', saved)
    this.definitions.set(id, saved)
    this.rearm(saved)
    this.options.changed()
    return { id, enabled }
  }

  async remove(id: string) {
    await this.read(id)
    if (this.active.has(id) || this.reserving.has(id)) throw new Error('请先停止此工作流的运行')
    await this.db.transaction(async tx => {
      for (const run of this.queues.get(id) ?? []) await tx.put('workflow-runs', { ...run, status: 'cancelled', finished: timestamp(), error: '工作流已删除' })
      await tx.remove('workflows', id)
      await tx.remove('workflow-schedule', id)
    })
    this.queues.delete(id)
    this.definitions.delete(id)
    this.disarm(id)
    this.hooksListener?.()
    this.options.changed()
    return { id }
  }

  /** Manual run: every "manual" start block, or one chosen start block with a test payload. */
  async start(id: string, options: { threadId?: string; payload?: unknown; initiator?: Initiator } = {}) {
    const workflow = await this.read(id)
    this.definitions.set(id, workflow)
    const threads = workflow.program.threads.filter(thread => options.threadId ? thread.id === options.threadId : thread.trigger.kind === 'manual')
    if (!threads.length) throw new Error(options.threadId ? '开始积木不存在' : '此工作流没有「手动启动」积木，请对某个开始积木使用触发测试')
    const payload = options.payload === undefined ? null : copyWorkflowValue(options.payload, '触发载荷')
    return this.dispatch(id, new Map(threads.map(thread => [thread.id, payload])), 'manual', true, options.initiator)
  }

  /** Stops a live run, or closes a frozen or queued one. */
  async stop(id: string) {
    const live = this.liveRun(id)
    if (live) {
      live.reason ??= 'cancel'
      live.controller.abort()
      return { id }
    }
    const run = await this.db.get('workflow-runs', id)
    if (!run || !isWorkflowRun(run) || run.status !== 'interrupted' && run.status !== 'queued') throw new Error('此工作流当前未在运行')
    const queue = this.queues.get(run.workflowId)
    if (queue) this.queues.set(run.workflowId, queue.filter(item => item.id !== id))
    await this.db.put('workflow-runs', { ...run, status: 'cancelled', finished: timestamp(),
      threads: run.threads.map(thread => ['running', 'waiting', 'interrupted'].includes(thread.status) ? { ...thread, status: 'cancelled' as const, wait: undefined } : thread) })
    this.options.changed()
    return { id }
  }

  /** Re-runs the statements that were cut off and resumes the threads that were waiting. */
  async retry(id: string) {
    if (this.closing || this.runner.startsPaused) throw new Error('调度正在退出或热重载，请稍后重试')
    const run = await this.db.get('workflow-runs', id)
    if (!run || !isWorkflowRun(run) || run.status !== 'interrupted') throw new Error('此运行不处于中断状态')
    if (this.active.has(run.workflowId) || this.reserving.has(run.workflowId)) throw new Error('此工作流正在运行')
    for (const thread of run.threads) if (thread.status === 'interrupted') thread.status = 'running'
    run.status = 'running'
    delete run.error
    await this.db.put('workflow-runs', run)
    this.launch(run, true)
    return { id }
  }

  /** Continues threads paused because their wake-up moment had passed. */
  confirm(id: string) {
    const live = this.liveRun(id)
    const paused = live?.run.threads.filter(thread => thread.wait?.overdue) ?? []
    if (!live || !paused.length) throw new Error('此运行没有等待确认的线程')
    for (const thread of paused) live.waiters.get(thread.id)?.({ kind: 'confirm' })
    return { id }
  }

  /** Only threads that are executing block host maintenance. Runs whose threads all wait are restored from storage. */
  busy() {
    return this.reserving.size > 0 || [...this.active.values()].some(live => live.run.threads.some(thread => thread.status === 'running'))
  }

  /** Host events that built-in triggers and event waits listen to. */
  emit<K extends keyof HostEvents>(kind: K, event: HostEvents[K]) {
    for (const listener of [...this.listeners[kind]]) {
      try { listener(event) } catch (error) { this.options.warn(error) }
    }
  }

  private listen<K extends keyof HostEvents>(kind: K, listener: (event: HostEvents[K]) => void) {
    this.listeners[kind].add(listener)
    return () => { this.listeners[kind].delete(listener) }
  }

  /** The one path through which built-in and contributed triggers are armed. `source` is the raw host event. */
  private arm(trigger: WorkflowTrigger, fire: (payload: Json, source?: unknown) => void): () => void {
    switch (trigger.kind) {
      case 'run-finished': return this.listen('run-finished', run => {
        if (trigger.scriptId && run.scriptId !== trigger.scriptId || trigger.status && run.status !== trigger.status) return
        const { id, name, scriptId, accountId, status, started, finished, error } = run
        const summary = { id, name, scriptId, accountId, status, started, finished, error }
        fire(payloadOf({ ...summary, output: run.output }, payloadOf(summary)), run)
      })
      case 'queue-finished': return this.listen('queue-finished', event => {
        if (trigger.queueId && event.queueId !== trigger.queueId) return
        const { queueId, queueName, started, finished } = event
        fire(payloadOf({ queueId, queueName, started, finished,
          rows: event.rows.map(({ scriptId, accountId, name, status, error }) => ({ scriptId, accountId, name, status, error })) }, payloadOf({ queueId, queueName, started, finished })), event)
      })
      case 'scheduler-idle': return this.listen('scheduler-idle', event => fire(null, event))
      case 'plugin': {
        const registry = this.options.registry
        const spec = registry?.trigger(trigger.trigger)
        if (!spec) throw new Error(`插件触发器 ${trigger.trigger} 不可用`)
        let armed = true
        const dispose = spec.arm(registry!.config(spec, trigger.config), payload => { if (armed) fire(payloadOf(payload)) })
        return () => { armed = false; dispose() }
      }
      default: return () => {}
    }
  }

  private disarm(id: string) {
    for (const dispose of this.armed.get(id) ?? []) {
      try { dispose() } catch (error) { this.options.warn(error) }
    }
    this.armed.delete(id)
    for (const [path, hook] of this.hooks) if (hook.workflowId === id) this.hooks.delete(path)
  }

  private rearm(workflow: Workflow, notify = true) {
    this.disarm(workflow.id)
    if (workflow.enabled && !this.closing) {
      const disposers: (() => void)[] = []
      for (const thread of workflow.program.threads) {
        const trigger = thread.trigger
        if (trigger.kind === 'http') this.hooks.set(this.hookPath(workflow.id, trigger.name), { workflowId: workflow.id, threadId: thread.id })
        try {
          disposers.push(this.arm(trigger, (payload, source) => {
            // A workflow's own script steps must not start it again.
            if (trigger.kind === 'run-finished' && (source as Run | undefined)?.workflow?.workflowId === workflow.id) return
            this.hit(workflow.id, thread.id, payload, trigger.kind)
          }))
        } catch (error) { this.options.warn(new Error(`工作流「${workflow.name}」的触发器未能待命：${message(error)}`)) }
      }
      this.armed.set(workflow.id, disposers)
    }
    if (notify) this.hooksListener?.()
  }

  /** Call when contributed triggers appear or disappear. */
  rearmAll() {
    for (const id of [...this.armed.keys()]) if (!this.definitions.has(id)) this.disarm(id)
    for (const workflow of this.definitions.values()) this.rearm(workflow, false)
    this.hooksListener?.()
  }

  hookPath(workflowId: string, name: string) { return `/api/workflows/v1/hooks/${workflowId}/${name}` }

  hookPaths() { return [...this.hooks.keys()] }

  /** Called whenever the set of armed HTTP hooks may have changed. */
  onHooks(listener: (() => void) | undefined) { this.hooksListener = listener }

  /** An authenticated POST arrived at an armed hook. */
  async hook(path: string, body: unknown): Promise<Outcome> {
    const target = this.hooks.get(path)
    if (!target) throw new Error('此钩子未启用')
    return this.dispatch(target.workflowId, new Map([[target.threadId, copyWorkflowValue(body, '请求体')]]), 'http')
  }

  /** Start blocks hit by the same event share one run. */
  private hit(workflowId: string, threadId: string, payload: Json, kind: WorkflowTrigger['kind']) {
    let batch = this.pending.get(workflowId)
    if (!batch) {
      const created = { kind, hits: new Map<string, Json>() }
      batch = created
      this.pending.set(workflowId, created)
      queueMicrotask(() => {
        this.pending.delete(workflowId)
        void this.dispatch(workflowId, created.hits, created.kind).catch(this.options.warn)
      })
    }
    batch.hits.set(threadId, payload)
  }

  private newRun(workflow: Workflow, hits: Map<string, Json>, kind: WorkflowTrigger['kind']): WorkflowRun {
    const { workspace, ...definition } = workflow
    return { id: randomUUID(), workflowId: workflow.id, revision: workflow.revision, name: workflow.name, trigger: kind, status: 'running', started: timestamp(),
      variables: Object.fromEntries(workflow.program.variables.map(variable => [variable.id, structuredClone(variable.initial)])), executed: 0, stepCount: 0,
      threads: workflow.program.threads.filter(thread => hits.has(thread.id)).map(thread => ({
        id: thread.id, label: thread.label, trigger: thread.trigger.kind, status: 'running' as const, frames: [{ at: 0 }], payload: hits.get(thread.id) ?? null })),
      definition }
  }

  private async dispatch(workflowId: string, hits: Map<string, Json>, kind: WorkflowTrigger['kind'], manual = false, initiator?: Initiator): Promise<Outcome> {
    if (this.closing || this.runner.startsPaused) throw new Error('调度正在退出或热重载，请稍后重试')
    const workflow = this.definitions.get(workflowId)
    if (!workflow) throw new Error('工作流不存在')
    const run: WorkflowRun = { ...this.newRun(workflow, hits, kind), ...initiator && { initiator } }
    if (this.active.has(workflowId) || this.reserving.has(workflowId)) {
      const queue = this.queues.get(workflowId) ?? []
      if (workflow.options?.retrigger === 'queue' && queue.length < workflowLimits.queued) {
        run.status = 'queued'
        queue.push(run)
        this.queues.set(workflowId, queue)
        await this.db.put('workflow-runs', run)
        this.options.changed()
        return { id: run.id, status: 'queued' }
      }
      if (manual) throw new Error(workflow.options?.retrigger === 'queue' ? '此工作流正在运行，排队已满' : '此工作流正在运行')
      await this.db.put('workflow-runs', { ...run, status: 'skipped', finished: run.started, threads: [],
        error: workflow.options?.retrigger === 'queue' ? '排队的触发已达上限' : '已有同一工作流正在运行' })
      this.options.logger?.info('工作流「%s」跳过这次触发：%s', workflow.name, workflow.options?.retrigger === 'queue' ? '排队的触发已达上限' : '已有同一工作流正在运行')
      this.options.changed()
      return { id: run.id, status: 'skipped' }
    }
    this.reserving.add(workflowId)
    try {
      await this.db.put('workflow-runs', run)
      if (this.closing) {
        await this.db.put('workflow-runs', { ...run, status: 'cancelled', finished: timestamp(), error: '调度正在退出或热重载' })
        throw new Error('调度正在退出或热重载，请稍后重试')
      }
      this.launch(run, false)
    } finally { this.reserving.delete(workflowId) }
    return { id: run.id, status: 'started' }
  }

  private startQueued(workflowId: string) {
    if (this.closing || this.active.has(workflowId)) return
    const run = this.queues.get(workflowId)?.shift()
    if (!run) return
    run.status = 'running'
    run.started = timestamp()
    this.launch(run, false)
  }

  private persist(run: WorkflowRun) {
    const next = (this.writes.get(run.id) ?? Promise.resolve()).catch(() => {}).then(() => this.db.put('workflow-runs', run))
    this.writes.set(run.id, next)
    return next
  }

  private launch(run: WorkflowRun, resumed: boolean) {
    const live: Live = { run, workflow: run.definition, controller: new AbortController(), waiters: new Map(), done: Promise.resolve() }
    this.active.set(run.workflowId, live)
    this.options.logger?.info(resumed ? '工作流「%s」继续运行' : '工作流「%s」开始运行', run.name)
    live.done = (async () => {
      try {
        if (!resumed) {
          try { await this.check(run.definition, true) } catch (error) {
            run.status = 'blocked'
            run.error = message(error)
            for (const thread of run.threads) thread.status = 'cancelled'
          }
        }
        if (run.status !== 'blocked') {
          this.refresh(live)
          await this.persist(run)
          this.options.changed()
          await Promise.all(run.threads.filter(thread => thread.status === 'running' || thread.status === 'waiting').map(thread => this.thread(live, thread)))
        }
      } catch (error) {
        run.error ??= message(error)
        this.options.warn(error)
      }
      this.finish(live)
      const ending = endings[run.status]
      if (ending) this.options.logger?.[ending.level]('工作流「%s」%s%s', run.name, ending.text, run.error ? `：${errorText(run.error)}` : '')
      // The outcome can be read from here on, so the workflow is free from here on: a trigger reacting to it must not be skipped as a rerun.
      this.active.delete(run.workflowId)
      this.settling.set(run.id, live)
      this.startQueued(run.workflowId)
      try { await this.persist(run) } catch (error) { this.options.warn(error) } finally {
        this.settling.delete(run.id)
        this.writes.delete(run.id)
        this.options.changed()
      }
    })()
  }

  private refresh(live: Live) {
    live.run.status = live.run.threads.some(thread => thread.status === 'running') ? 'running' : 'waiting'
  }

  private finish(live: Live) {
    const { run } = live
    const threads = run.threads
    if (run.status === 'blocked') run.finished = timestamp()
    else if (live.reason === 'close' && threads.some(thread => thread.status === 'interrupted')) {
      run.status = 'interrupted'
      run.error = '后端在工作流结束前退出'
    } else if (live.reason === 'close' && threads.some(thread => thread.status === 'waiting')) run.status = 'waiting'
    else {
      const failed = threads.find(thread => thread.status === 'error')
      if (live.reason === 'cancel') run.status = 'cancelled'
      else if (live.reason === 'end') run.status = 'success'
      else if (failed) {
        run.status = 'error'
        run.error = `${failed.label ?? '线程'}：${failed.error}`
      } else run.status = 'success'
      run.finished = timestamp()
    }
  }

  private async thread(live: Live, state: WorkflowThreadState) {
    const { run } = live
    const thread = run.definition.program.threads.find(item => item.id === state.id)
    try {
      if (!thread) throw new Error('开始积木不存在')
      await this.interpret(live, thread, state)
      state.status = 'success'
    } catch (error) {
      if (live.endedBy === state.id) state.status = 'success'
      else if (live.controller.signal.aborted) {
        if (live.reason !== 'close') state.status = 'cancelled'
        else if (state.status !== 'waiting') state.status = 'interrupted'
      } else {
        state.status = 'error'
        state.error = message(error)
        if (run.definition.options?.stopOnThreadFailure) {
          live.reason ??= 'failure'
          live.controller.abort()
        }
      }
    }
    if (state.status !== 'waiting') delete state.wait
    if (live.reason !== 'close') this.refresh(live)
    try { await this.persist(run) } catch (error) { this.options.warn(error) }
    this.options.changed()
  }

  private listAt(thread: WorkflowThread, frames: WorkflowFrame[], depth = frames.length): WorkflowStatement[] {
    let list = thread.body
    for (let index = 1; index < depth; index++) {
      const owner = list[frames[index - 1].at]
      const branch = frames[index].branch
      list = owner.kind === 'if' ? (branch === 'then' ? owner.then : owner.else ?? [])
        : owner.kind === 'try' ? (branch === 'handler' ? owner.handler : owner.body)
        : statementBranches(owner)[0] ?? []
    }
    return list
  }

  private scope(live: Live, state: WorkflowThreadState) {
    const { run } = live
    return { variables: run.variables, payload: state.payload ?? null, now: new Date(),
      spend: () => { if (++run.executed > workflowLimits.budget) throw new LimitError(`本次运行执行的语句超过 ${workflowLimits.budget} 条`) } }
  }

  private assign(run: WorkflowRun, id: string, value: unknown) {
    const variable = run.definition.program.variables.find(item => item.id === id)
    if (!variable) throw new Error('变量不存在')
    const copy = copyWorkflowValue(value, `变量「${variable.name}」的值`)
    if (!matchesVariableType(variable.type, copy)) throw new Error(`变量「${variable.name}」需要${{ number: '数字', string: '文本', boolean: '布尔值', json: 'JSON' }[variable.type]}`)
    run.variables[id] = copy
  }

  /** Runs one thread from its saved position. The position always names the statement that is executing. */
  private async interpret(live: Live, thread: WorkflowThread, state: WorkflowThreadState) {
    const { run } = live
    const signal = live.controller.signal
    const frames = state.frames
    while (frames.length) {
      signal.throwIfAborted()
      const list = this.listAt(thread, frames)
      const top = frames.at(-1)!
      if (top.at >= list.length) {
        frames.pop()
        const parent = frames.at(-1)
        if (!parent) break
        const owner = this.listAt(thread, frames)[parent.at]
        if (owner.kind === 'repeat' || owner.kind === 'for-each') parent.count = (parent.count ?? 0) + 1
        else if (owner.kind !== 'while') parent.at++
        continue
      }
      const statement = list[top.at]
      if (++run.executed > workflowLimits.budget) throw new LimitError(`本次运行执行的语句超过 ${workflowLimits.budget} 条`)
      try {
        const task = this.execute(live, thread, state, statement, top)
        if (task) await task
      } catch (error) {
        if (signal.aborted || error instanceof LimitError) throw error
        let handled = false
        for (let depth = frames.length - 1; depth >= 1 && !handled; depth--) {
          if (frames[depth].branch !== 'body') continue
          const owner = this.listAt(thread, frames, depth)[frames[depth - 1].at]
          if (owner.kind !== 'try') continue
          frames.length = depth
          if (owner.errorVariable) {
            try { this.assign(run, owner.errorVariable, message(error)) } catch { /* A wrongly typed error variable must not hide the handler. */ }
          }
          if (owner.handler.length) frames.push({ at: 0, branch: 'handler' })
          else frames[depth - 1].at++
          handled = true
        }
        if (!handled) throw error
      }
    }
  }

  private execute(live: Live, thread: WorkflowThread, state: WorkflowThreadState, statement: WorkflowStatement, top: WorkflowFrame): Promise<void> | undefined {
    const { run } = live
    const frames = state.frames
    const read = (value: WorkflowValue) => evaluateWorkflowValue(value, this.scope(live, state))
    const leave = () => {
      delete top.count
      delete top.total
      delete top.items
      top.at++
    }
    switch (statement.kind) {
      case 'set-variable':
        this.assign(run, statement.variable, read(statement.value))
        top.at++
        return
      case 'log': {
        const line = read(statement.message)
        state.logs = [...(state.logs ?? []), `${timestamp()} ${typeof line === 'string' ? line : JSON.stringify(line)}`.slice(0, 4000)].slice(-workflowLimits.logLines)
        top.at++
        return
      }
      case 'if': {
        const branch = workflowTruthy(read(statement.condition)) ? 'then' : 'else'
        if ((branch === 'then' ? statement.then : statement.else ?? []).length) frames.push({ at: 0, branch })
        else top.at++
        return
      }
      case 'repeat': {
        if (top.count === undefined) {
          const times = read(statement.times)
          if (typeof times !== 'number' || !Number.isFinite(times)) throw new Error('重复次数需要数字')
          top.count = 0
          top.total = Math.max(0, Math.floor(times))
        }
        if (statement.body.length && top.count < (top.total ?? 0)) frames.push({ at: 0, branch: 'body' })
        else leave()
        return
      }
      case 'for-each': {
        if (top.count === undefined) {
          const items = read(statement.list)
          if (!Array.isArray(items)) throw new Error('遍历需要一个列表')
          top.count = 0
          top.items = items
        }
        if (statement.body.length && top.count < (top.items?.length ?? 0)) {
          this.assign(run, statement.variable, top.items![top.count])
          frames.push({ at: 0, branch: 'body' })
        } else leave()
        return
      }
      case 'while':
        if (!workflowTruthy(read(statement.condition))) top.at++
        else if (statement.body.length) frames.push({ at: 0, branch: 'body' })
        return
      case 'try':
        if (statement.body.length) frames.push({ at: 0, branch: 'body' })
        else top.at++
        return
      default:
        return this.action(live, thread, state, statement).then(async () => {
          top.at++
          await this.persist(run)
          this.options.changed()
        })
    }
  }

  private async label(statement: WorkflowStatement) {
    switch (statement.kind) {
      case 'run-script': return this.scripts.get(statement.scriptId)?.name ?? '运行托管'
      case 'call-node': return (await this.options.library?.()?.list())?.find(entry => entry.id === statement.nodeId)?.name ?? '调用节点'
      case 'plugin': return this.options.registry?.node(statement.node)?.name ?? statement.node
      case 'wait': return statement.wait.mode === 'event' ? '等待事件' : '等待'
      case 'end': return '结束工作流'
      case 'fail': return '主动失败'
      default: return statement.kind
    }
  }

  /** Action statements leave a step record. Everything else only counts against the budget. */
  private async action(live: Live, thread: WorkflowThread, state: WorkflowThreadState, statement: WorkflowStatement) {
    const { run } = live
    const signal = live.controller.signal
    const read = (value: WorkflowValue | undefined) => value === undefined ? undefined : evaluateWorkflowValue(value, this.scope(live, state))
    let step: WorkflowStep | undefined
    if (statement.kind === 'wait' && state.wait?.statementId === statement.id) {
      step = await this.db.get('workflow-steps', `${run.id}:${state.wait.step}`)
    }
    if (!step) {
      delete state.wait
      if (run.stepCount >= workflowLimits.steps) throw new LimitError(`本次运行的步骤记录超过 ${workflowLimits.steps} 条`)
      const label = await this.label(statement)
      const seq = ++run.stepCount
      step = { id: `${run.id}:${seq}`, runId: run.id, seq, threadId: state.id, statementId: statement.id, kind: statement.kind,
        label, status: 'running', started: timestamp() }
    }
    const record = step
    const store = async () => {
      await this.db.put('workflow-steps', record)
      this.options.changed()
    }
    try {
      let output: unknown
      // Set by a node that did not do its job and says so without stopping the thread.
      let failure: string | undefined
      switch (statement.kind) {
        case 'run-script': {
          const input = read(statement.input)
          if (input !== undefined) record.input = input
          await Promise.all([store(), this.persist(run)])
          // The step completes either way. Whatever goes wrong becomes a result the thread can inspect, and the thread goes on.
          let result: WorkflowScriptResult
          try {
            const hosted = this.scripts.get(statement.scriptId)
            if (!hosted || hosted.enabled === false) throw new Error('托管已停用或不存在')
            // The input goes to the adapter's `json` field as a run override, checked like any other override.
            const inputField = input === undefined ? undefined : this.scripts.jsonInputField(hosted.adapter)
            if (input !== undefined && !inputField) throw new Error('此托管不支持 JSON 输入')
            const config = inputField ? { [inputField]: encodeWorkflowValue(input, '节点输入') } : undefined
            // The configuration is captured here, not when the run began: a wait may have spanned a restart.
            const target = await this.scripts.snapshot(hosted.id, { accountId: statement.accountId, ...config ? { config } : {} })
            await this.scripts.validateRun(target, signal)
            result = scriptResult(await this.task(live, state, statement, record, target, store))
          } catch (error) {
            if (signal.aborted) throw error
            result = { success: false, status: 'error', error: message(error), logs: [] }
          }
          signal.throwIfAborted()
          if (result.output !== undefined) record.output = result.output
          if (statement.output) this.assign(run, statement.output, result.output ?? null)
          if (statement.result) this.assign(run, statement.result, result as unknown as Json)
          record.status = result.success ? 'success' : 'error'
          if (!result.success) record.error = result.error ?? (result.status === 'cancelled' ? '任务被取消' : '任务失败')
          record.finished = timestamp()
          await store()
          return
        }
        case 'call-node': {
          // Only a block without an input gets the empty object. A computed null stays null.
          const given = read(statement.input)
          const input = given === undefined ? {} : given
          record.input = input
          await Promise.all([store(), this.persist(run)])
          const library = this.options.library?.()
          if (!library) throw new Error('已发布节点不可用')
          const { program } = await library.program(statement.nodeId, statement.version)
          signal.throwIfAborted()
          // A node is a function call, interpreted right here: its failure fails the thread unless a try block catches it.
          output = runBlocklyProgram(program, input, line => { record.logs = [...record.logs ?? [], line.slice(0, 4000)].slice(-workflowLimits.logLines) }) ?? null
          break
        }
        case 'plugin': {
          const input = read(statement.input)
          const inputs = Object.fromEntries(Object.entries(statement.inputs ?? {}).map(([name, item]) => [name, read(item)!]))
          // The step shows what went in: the single socket, or the named ones.
          if (input !== undefined) record.input = input
          else if (Object.keys(inputs).length) record.input = inputs
          await Promise.all([store(), this.persist(run)])
          const result = await this.pluginNode(live, state, statement, record, input, inputs)
          output = result?.output
          failure = result?.error
          break
        }
        case 'wait':
          await this.wait(live, state, statement, record, store)
          break
        case 'end':
          if (!live.reason) {
            live.reason = 'end'
            live.endedBy = state.id
          }
          break
        case 'fail': {
          const text = read(statement.message)
          throw new Error(typeof text === 'string' && text ? text : text === null || text === '' ? '工作流主动失败' : JSON.stringify(text))
        }
      }
      if (output !== undefined) record.output = copyWorkflowValue(output, '节点输出')
      const target = 'output' in statement ? statement.output : undefined
      if (target) this.assign(run, target, output ?? null)
      record.status = failure === undefined ? 'success' : 'error'
      if (failure !== undefined) record.error = String(failure).slice(0, 4000) || '节点报告失败'
    } catch (error) {
      // A wait cut off by shutdown is still waiting and resumes from storage.
      if (signal.aborted && live.reason === 'close' && state.status === 'waiting') throw error
      record.status = signal.aborted ? (live.reason === 'close' ? 'interrupted' : 'cancelled') : 'error'
      record.error = message(error)
      record.finished = timestamp()
      await store().catch(this.options.warn)
      throw error
    }
    record.finished = timestamp()
    await store()
    if (statement.kind === 'end') live.controller.abort()
  }

  private async task(live: Live, state: WorkflowThreadState, statement: WorkflowStatement & { busyWaitSeconds?: number }, step: WorkflowStep, target: Script, store: () => Promise<void>) {
    const { run } = live
    const signal = live.controller.signal
    const workflow = { workflowId: run.workflowId, workflowRunId: run.id, workflowNodeId: statement.id, workflowThreadId: state.id }
    // Unset waits until the script, directory or device is free.
    const minutes = run.definition.options?.busyWaitMinutes
    const deadline = Date.now() + (statement.busyWaitSeconds ?? (minutes === undefined ? undefined : minutes * 60) ?? this.options.busyWaitSeconds ?? Infinity) * 1000
    let task: Awaited<ReturnType<Runner['startAsync']>>
    for (;;) {
      if (this.runner.pauseState) await this.runner.waitForResume(signal)
      signal.throwIfAborted()
      try {
        task = await this.runner.startAsync({ ...target, workflow }, () => !this.closing && !signal.aborted)
        break
      } catch (error) {
        signal.throwIfAborted()
        // Only the check at start waits. A conflict that appears while the script runs fails as before.
        if (!(error instanceof ResourceBusyError) || Date.now() >= deadline) throw error
        if (!step.warning) {
          step.warning = '脚本、工作目录或设备被占用，正在等待空闲'
          await store()
        }
        await delay(500, undefined, { signal })
      }
    }
    const taskId = task.run.id
    const stop = () => {
      try { if (this.runner.activeRun(taskId)?.status === 'running') this.runner.stop(taskId) } catch (error) { this.options.warn(error) }
    }
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    try {
      step.taskId = taskId
      delete step.warning
      await store().catch(async error => {
        stop()
        await task.done
        throw error
      })
      const child = await task.done
      signal.throwIfAborted()
      return child
    } finally { signal.removeEventListener('abort', stop) }
  }

  private async pluginNode(live: Live, state: WorkflowThreadState, statement: Extract<WorkflowStatement, { kind: 'plugin' }>, step: WorkflowStep, input: unknown, inputs: Record<string, unknown> = {}) {
    const registry = this.options.registry
    const spec = registry?.node(statement.node)
    if (!spec) throw new Error(`插件节点 ${statement.node} 不可用，提供它的插件可能已停用`)
    const config = registry!.config(spec, statement.config)
    const timeout = AbortSignal.timeout(spec.timeoutMs ?? workflowLimits.nodeTimeoutMs)
    const signal = AbortSignal.any([live.controller.signal, timeout])
    const aborted = Promise.withResolvers<never>()
    const abort = () => aborted.reject(timeout.aborted && !live.controller.signal.aborted ? new Error('插件节点执行超时') : signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    aborted.promise.catch(() => {})
    try {
      const result = await Promise.race([aborted.promise, Promise.resolve().then(() => spec.run({
        config, input, inputs, signal,
        // A failing step explains itself at the end, so the tail is what stays.
        log: line => { step.logs = [...step.logs ?? [], String(line).slice(0, 4000)].slice(-workflowLimits.logLines) },
        context: { workflowId: live.run.workflowId, runId: live.run.id, threadId: state.id },
      }))])
      return result
    } finally { signal.removeEventListener('abort', abort) }
  }

  private moment(value: Json, now: Date) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && clock.test(value)) {
      const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(value.slice(0, 2)), Number(value.slice(3)))
      if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1)
      return target.getTime()
    }
    const parsed = typeof value === 'string' ? Date.parse(value) : NaN
    if (!Number.isFinite(parsed)) throw new Error('等待的时刻需要「时:分」、ISO 时间或毫秒时间戳')
    return parsed
  }

  private async wait(live: Live, state: WorkflowThreadState, statement: Extract<WorkflowStatement, { kind: 'wait' }>, step: WorkflowStep, store: () => Promise<void>): Promise<void> {
    const { run } = live
    const signal = live.controller.signal
    const spec = statement.wait
    if (state.wait?.statementId !== statement.id) {
      const now = Date.now()
      let until: number
      if (spec.mode === 'duration') {
        const seconds = evaluateWorkflowValue(spec.seconds, this.scope(live, state))
        if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) throw new Error('等待时长需要不小于 0 的秒数')
        until = (spec.from === 'run-start' ? Date.parse(run.started) : now) + seconds * 1000
      } else if (spec.mode === 'until') until = this.moment(evaluateWorkflowValue(spec.at, this.scope(live, state)), new Date(now))
      else until = spec.timeoutSeconds ? now + spec.timeoutSeconds * 1000 : Infinity
      // Already satisfied on arrival, for example a moment counted from the start of the run.
      if (until <= now) return
      // An event wait without a limit has no moment to wake at.
      state.wait = { statementId: statement.id, step: step.seq, arrived: new Date(now).toISOString(), ...(Number.isFinite(until) ? { until } : {}),
        ...(spec.mode === 'event' ? { event: true } : {}) }
      state.status = 'waiting'
      this.refresh(live)
      await Promise.all([store(), this.persist(run)])
    } else if (state.status !== 'waiting') {
      state.status = 'waiting'
      this.refresh(live)
    }
    const pending = state.wait!
    const result = await new Promise<Wake>((resolve, reject) => {
      let disarm = () => {}
      const cleanup = () => {
        live.waiters.delete(state.id)
        signal.removeEventListener('abort', abort)
        try { disarm() } catch (error) { this.options.warn(error) }
      }
      const abort = () => { cleanup(); reject(signal.reason) }
      live.waiters.set(state.id, wake => { cleanup(); resolve(wake) })
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) return abort()
      if (spec.mode === 'event' && !pending.overdue) {
        try { disarm = this.arm(spec.trigger, payload => live.waiters.get(state.id)?.({ kind: 'event', payload })) }
        catch (error) { cleanup(); reject(error) }
      }
    })
    const resume = async () => {
      delete state.wait
      state.status = 'running'
      this.refresh(live)
      await this.persist(run)
    }
    if (result.kind === 'time') {
      const late = result.now - (pending.until ?? result.now)
      if (late > (this.options.overdueToleranceMs ?? 5 * 60_000)) {
        const policy = statement.overdue ?? run.definition.options?.overdue ?? 'continue'
        const note = `唤醒时刻已过去 ${Math.round(late / 60_000)} 分钟`
        if (policy === 'pause') {
          pending.overdue = true
          delete pending.until
          step.warning = `${note}，等待确认后继续`
          await Promise.all([store(), this.persist(run)])
          return this.wait(live, state, statement, step, store)
        }
        if (policy === 'fail') {
          await resume()
          throw new Error(`${note}，按积木设置记为失败`)
        }
        step.warning = `${note}，已继续执行`
      }
    }
    await resume()
    if (spec.mode !== 'event') return
    if (result.kind === 'event') {
      step.output = result.payload
      if (spec.output) this.assign(run, spec.output, result.payload)
    } else if (spec.onTimeout === 'fail') throw new Error('在最长时限内没有等到事件')
    else step.warning = [step.warning, '在最长时限内没有等到事件'].filter(Boolean).join('；')
  }

  /** Called by the scheduler's check loop: wakes threads whose moment has come and fires timed start blocks. */
  tick(now = new Date()) {
    if (this.closing || this.runner.startsPaused) return
    for (const live of this.active.values()) {
      for (const thread of live.run.threads) {
        if (thread.status === 'waiting' && thread.wait?.until !== undefined && now.getTime() >= thread.wait.until) {
          live.waiters.get(thread.id)?.({ kind: 'time', now: now.getTime() })
        }
      }
    }
    if (this.tickTask) return this.tickTask
    const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
    const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
    const due = [...this.definitions.values()].flatMap(workflow => {
      if (!workflow.enabled) return []
      const threads = workflow.program.threads.filter(({ trigger }) => trigger.kind === 'schedule' && trigger.times.includes(time)
        && (!trigger.weekdays.length || trigger.weekdays.includes(now.getDay())))
      return threads.length ? [{ workflow, threads }] : []
    })
    if (!due.length) return
    const task = (async () => {
      for (const { workflow, threads } of due) {
        try {
          // One reservation per workflow and day keeps a timed start from firing twice.
          const reserved = await this.db.transaction(async tx => {
            const prior = await tx.get('workflow-schedule', workflow.id)
            const times = prior?.day === day ? prior.times : []
            if (times.includes(time) || this.closing) return false
            await tx.put('workflow-schedule', { id: workflow.id, day, times: [...times, time] })
            return true
          })
          if (!reserved) continue
          await this.dispatch(workflow.id, new Map(threads.map(thread => [thread.id, { time: now.toISOString() }])), 'schedule')
        } catch (error) { this.options.warn(error) }
      }
    })().finally(() => { this.tickTask = undefined })
    this.tickTask = task
    return task
  }

  /** Threads cut off here are recorded as interrupted so that they can be retried. Waiting threads stay as they are. */
  async close() {
    this.closing = true
    for (const id of [...this.armed.keys()]) this.disarm(id)
    this.hooksListener?.()
    const runs = [...this.active.values(), ...this.settling.values()]
    for (const live of runs) {
      live.reason ??= 'close'
      live.controller.abort()
    }
    await this.tickTask?.catch(() => {})
    await Promise.allSettled(runs.map(live => live.done))
  }
}
