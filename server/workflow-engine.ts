import { randomUUID } from 'node:crypto'
import type { MasDatabase } from './database.ts'
import { type Runner, type Script } from './execution.ts'
import { decodeNodeModuleInput } from './node-module.ts'
import { isScheduleConflict } from './scheduler.ts'
import type { ScriptManager } from './script-manager.ts'
import { type Row, type Store } from './storage.ts'
import { encodeWorkflowValue, interruptWorkflowRun, readWorkflow, readWorkflowOutput, type Workflow, type WorkflowNode, type WorkflowRun, type WorkflowStep } from './workflow-model.ts'

export type WorkflowNodeLibrary = {
  list(): { id: string; name: string; versions: number[] }[]
  resolve(id: string, version: number): Promise<{ modulePath: string; name: string }>
}

type ActiveWorkflow = { runId: string; controller: AbortController; done: Promise<void> }
type DailyReservation = Row & { day: string; times: string[] }
type WorkflowOptions = { changed: () => void; warn: (error: unknown) => void; library?: () => WorkflowNodeLibrary | undefined; database?: MasDatabase }

const timestamp = () => new Date().toISOString()
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export class WorkflowEngine {
  private readonly store: Store
  private readonly runner: Runner
  private readonly scripts: ScriptManager
  private readonly options: WorkflowOptions
  private readonly database?: MasDatabase
  private active = new Map<string, ActiveWorkflow>()
  private readonly reserving = new Set<string>()
  private tickTask?: Promise<void>
  private closing = false

  constructor(store: Store, runner: Runner, scripts: ScriptManager, options: WorkflowOptions) {
    this.store = store
    this.runner = runner
    this.scripts = scripts
    this.options = options
    this.database = options.database
    if (!this.database) for (const run of store.list<WorkflowRun>('workflow-runs')) {
      if (run.status === 'running') store.put('workflow-runs', interruptWorkflowRun(run, '后端在工作流结束前退出'))
    }
  }

  async initialize() {
    if (!this.database) return
    await this.database.transaction(async tx => {
      const unfinished = await tx.list<WorkflowRun>('workflow-runs', { where: { status: 'running' } })
      for (const run of unfinished) await tx.put('workflow-runs', interruptWorkflowRun(run, '后端在工作流结束前退出'))
    })
  }

  list() { return this.store.list<Workflow>('workflows') }

  get(id: string) {
    const workflow = this.store.get<Workflow>('workflows', id)
    if (!workflow) throw new Error('工作流不存在')
    return workflow
  }

  runs(workflowId?: string) {
    return this.store.list<WorkflowRun>('workflow-runs')
      .filter(run => !workflowId || run.workflowId === workflowId)
      .sort((first, second) => second.started.localeCompare(first.started)).slice(0, 100)
      .map(run => this.runSummary(run))
  }

  run(id: string) {
    const run = this.store.get<WorkflowRun>('workflow-runs', id)
    if (!run) throw new Error('工作流运行记录不存在')
    return run
  }

  async readAll() { return this.database ? this.database.list<Workflow>('workflows') : this.list() }

  async read(id: string) {
    const workflow = await (this.database ?? this.store).get<Workflow>('workflows', id)
    if (!workflow) throw new Error('工作流不存在')
    return workflow
  }

  async readRuns(workflowId?: string) {
    if (!this.database) return this.runs(workflowId)
    const rows = await this.database.list<WorkflowRun>('workflow-runs', {
      where: workflowId ? { workflowId } : undefined, orderBy: { started: 'desc' }, limit: 100,
    })
    return rows.map(run => this.runSummary(run))
  }

  async readRun(id: string) {
    const run = await (this.database ?? this.store).get<WorkflowRun>('workflow-runs', id)
    if (!run) throw new Error('工作流运行记录不存在')
    return run
  }

  private runSummary({ definition, steps, ...run }: WorkflowRun) {
    return { ...run, steps: steps.map(({ input, output, ...step }) => step) }
  }

  sources() {
    const accounts = this.scripts.listAccounts()
    const available = this.runner.adapters()
    return {
      scripts: this.scripts.list().filter(script => script.enabled !== false && available.includes(script.adapter)).map(script => {
        const rows = accounts.filter(account => account.scriptId === script.id)
        return { id: script.id, name: script.name, adapter: script.adapter, requiresAccount: rows.length > 0,
          accounts: rows.filter(account => account.enabled !== false).map(({ id, name }) => ({ id, name })) }
      }),
      published: this.options.library?.()?.list() ?? [],
    }
  }

  async save(input: unknown) {
    const workflow = readWorkflow(input)
    const nextRevision = (current: Workflow | undefined) => {
      if (workflow.id && !current) throw new Error('工作流不存在')
      const revision = current?.revision ?? 0
      if (revision !== workflow.revision) throw new Error('工作流已被修改，请重新打开后再保存')
      return revision + 1
    }
    nextRevision(workflow.id ? await this.read(workflow.id) : undefined)
    await this.prepare(workflow)
    const id = workflow.id || randomUUID()
    const saved = this.database ? await this.database.transaction(async tx => {
      const current = workflow.id ? await tx.get<Workflow>('workflows', id) : undefined
      return tx.put('workflows', { ...workflow, id, revision: nextRevision(current) })
    }) : this.store.put('workflows', { ...workflow, id, revision: nextRevision(workflow.id ? this.get(id) : undefined) })
    this.options.changed()
    return saved
  }

  async start(id: string) {
    if (this.closing || this.runner.startsPaused) throw new Error('调度正在退出或热重载，请稍后重试')
    if (this.active.has(id) || this.reserving.has(id)) throw new Error('此工作流正在运行')
    this.reserving.add(id)
    try {
      const workflow = readWorkflow(this.database ? await this.read(id) : this.get(id))
      if (this.closing || this.runner.startsPaused) throw new Error('调度正在退出或热重载，请稍后重试')
      const run = this.newRun(workflow, 'manual', timestamp())
      if (this.database) await this.saveRun(run)
      else this.store.put('workflow-runs', run)
      if (this.closing || this.runner.startsPaused) {
        await this.saveRun(interruptWorkflowRun(run, '调度正在退出或热重载'))
        throw new Error('调度正在退出或热重载，请稍后重试')
      }
      await this.launch(workflow, run)
      return { id: run.id }
    } finally { this.reserving.delete(id) }
  }

  stop(id: string) { return this.stopRun(this.run(id)) }

  async stopSaved(id: string) { return this.stopRun(await this.readRun(id)) }

  private stopRun(run: WorkflowRun) {
    const { id } = run
    const active = this.active.get(run.workflowId)
    if (run.status !== 'running' || active?.runId !== id) throw new Error('此工作流当前未在运行')
    active.controller.abort()
    return { id }
  }

  busy() { return this.active.size > 0 || this.reserving.size > 0 }

  tick(now = new Date()) {
    if (this.closing || this.runner.startsPaused) return
    if (this.tickTask) return this.tickTask
    const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
    const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
    if (this.database) {
      const task = this.tickDatabase(this.database, now, day, time).finally(() => { this.tickTask = undefined })
      this.tickTask = task
      return task
    }
    for (const saved of this.list()) {
      if (!this.isDue(saved, time, now.getDay())) continue
      try {
        const due = this.store.transaction(() => {
          const reservationId = `${saved.id}:${day}`
          const reservation = this.store.get<DailyReservation>('workflow-schedule', reservationId) ??
            this.store.get<DailyReservation>('workflow-schedule', saved.id)
          const claim = this.dailyRun(saved, now, day, time, reservation, this.active.has(saved.id))
          if (!claim) return
          this.store.put('workflow-schedule', claim.reservation)
          this.store.put('workflow-runs', claim.run)
          return claim.run
        })
        if (due) this.launchScheduled(saved, due)
      } catch (error) { this.options.warn(error) }
    }
  }

  private isDue(workflow: Workflow, time: string, weekday: number) {
    const rule = workflow.schedule
    return !!rule?.times?.includes(time) && rule.enabled !== false && (!rule.weekdays?.length || rule.weekdays.includes(weekday))
  }

  private dailyRun(workflow: Workflow, now: Date, day: string, time: string, prior: DailyReservation | undefined, running: boolean) {
    const times = prior?.day === day ? prior.times : []
    if (times.includes(time)) return
    const run = this.newRun(workflow, 'daily', now.toISOString())
    if (running) {
      run.status = 'skipped'
      run.finished = run.started
      run.error = '已有同一工作流正在运行'
      for (const step of run.steps) step.status = 'skipped'
    }
    return { run, reservation: { id: `${workflow.id}:${day}`, day, times: [...times, time] } }
  }

  private async tickDatabase(database: MasDatabase, now: Date, day: string, time: string) {
    for (const snapshot of await database.list<Workflow>('workflows')) {
      if (this.closing || this.runner.startsPaused) return
      if (!this.isDue(snapshot, time, now.getDay())) continue
      const { id } = snapshot
      const wasReserving = this.reserving.has(id)
      this.reserving.add(id)
      try {
        const due = await database.transaction(async tx => {
          const workflow = await tx.get<Workflow>('workflows', id)
          if (!workflow || !this.isDue(workflow, time, now.getDay()) || this.closing || this.runner.startsPaused) return
          const reservationId = `${id}:${day}`
          const prior = await tx.get<DailyReservation>('workflow-schedule', reservationId) ?? await tx.get<DailyReservation>('workflow-schedule', id)
          const claim = this.dailyRun(workflow, now, day, time, prior, wasReserving || this.active.has(id))
          if (!claim) return
          await tx.put('workflow-schedule', claim.reservation)
          await tx.put('workflow-runs', claim.run)
          return { workflow, run: claim.run }
        })
        if (!due) continue
        if (due.run.status === 'running' && (this.closing || this.runner.startsPaused)) {
          await this.saveRun(interruptWorkflowRun(due.run, '调度正在退出或热重载'))
          continue
        }
        this.launchScheduled(due.workflow, due.run)
      } catch (error) {
        if (!isScheduleConflict(error)) this.options.warn(error)
      } finally {
        if (!wasReserving) this.reserving.delete(id)
      }
    }
  }

  private launchScheduled(workflow: Workflow, run: WorkflowRun) {
    if (run.status === 'running') void this.launch(workflow, run).catch(this.options.warn)
    else this.options.changed()
  }

  async close() {
    this.closing = true
    const runs = [...this.active.values()]
    for (const run of runs) run.controller.abort()
    await this.tickTask?.catch(() => {})
    await Promise.allSettled(runs.map(run => run.done))
  }

  private newRun(workflow: Workflow, trigger: WorkflowRun['trigger'], started: string): WorkflowRun {
    return { id: randomUUID(), workflowId: workflow.id, revision: workflow.revision, name: workflow.name, trigger, started,
      status: 'running', definition: workflow, steps: workflow.nodes.map(node => ({ nodeId: node.id, label: node.label, status: 'pending' })) }
  }

  private async prepare(workflow: Workflow, run?: WorkflowRun, signal?: AbortSignal) {
    const snapshots = new Map<string, Script>()
    const available = this.runner.adapters()
    const library = this.options.library?.()
    const published = library?.list() ?? []
    for (const node of workflow.nodes) {
      signal?.throwIfAborted()
      try {
        let target: Script
        if (node.kind === 'published') {
          if (!library || !available.includes('node-module')) throw new Error('Node.js 执行插件未启用')
          const artifact = published.find(entry => entry.id === node.nodeId)
          if (!artifact?.versions.includes(node.version!)) throw new Error('已发布节点版本不存在')
          if (!run) continue
          const { modulePath } = await library.resolve(node.nodeId!, node.version!)
          target = { id: `workflow-${run.id}-${node.id}`, name: node.label, adapter: 'node-module', adapterConfig: { modulePath } }
        } else {
          const hosted = this.scripts.get(node.scriptId!)
          if (!hosted || hosted.enabled === false) throw new Error('托管已停用或不存在')
          if (!available.includes(hosted.adapter)) throw new Error('执行插件未启用')
          if (node.input && hosted.adapter !== 'node-module') throw new Error('此托管不支持 JSON 输入')
          if (!node.accountId && this.scripts.listAccounts(hosted.id).length) throw new Error('请选择一个启用的账号')
          target = await this.scripts.snapshot(hosted.id, { accountId: node.accountId })
        }
        await this.scripts.validateRun(target, signal)
        snapshots.set(node.id, target)
      } catch (error) {
        signal?.throwIfAborted()
        throw new Error(`${node.label}：${message(error)}`)
      }
    }
    return snapshots
  }

  private launch(workflow: Workflow, run: WorkflowRun) {
    const controller = new AbortController()
    const checked = Promise.resolve().then(() => this.prepare(readWorkflow(workflow), run, controller.signal))
    const visited: WorkflowStep[] = []
    const done = checked.then(async snapshots => {
      const nodes = new Map(workflow.nodes.map(node => [node.id, node]))
      let current = nodes.get(workflow.entry)
      while (current && !controller.signal.aborted) {
        const nodeId = current.id
        const step = run.steps.find(item => item.nodeId === nodeId)!
        visited.push(step)
        run.steps = [...visited, ...run.steps.filter(item => !visited.includes(item))]
        await this.executeStep(run, current, step, snapshots.get(nodeId)!, controller.signal)
        if (step.status === 'cancelled') { controller.abort(); break }
        const next = step.status === 'success' ? current.success : current.failure
        if (!next) {
          run.status = step.status === 'success' ? 'success' : 'error'
          run.error = step.error
          break
        }
        current = nodes.get(next)
      }
    }, error => {
      if (!controller.signal.aborted) {
        run.status = 'blocked'
        run.error = message(error)
      }
    }).catch(error => {
      run.status = 'error'
      run.error = message(error)
      this.options.warn(error)
    }).finally(async () => {
      if (controller.signal.aborted) run.status = 'cancelled'
      try { await this.finish(run, visited) } finally { this.active.delete(workflow.id) }
      this.options.changed()
    })
    this.active.set(workflow.id, { runId: run.id, controller, done })
    void done.catch(this.options.warn)
    this.options.changed()
    return checked
  }

  private async executeStep(run: WorkflowRun, node: WorkflowNode, step: WorkflowStep, target: Script, signal: AbortSignal) {
    step.started = timestamp()
    const workflow = { workflowId: run.workflowId, workflowRunId: run.id, workflowNodeId: node.id }
    try {
      if (node.kind === 'published') {
        const library = this.options.library?.()
        if (!library) throw new Error('已发布节点服务不可用')
        const { modulePath } = await library.resolve(node.nodeId!, node.version!)
        target = { ...target, adapterConfig: { ...target.adapterConfig as object | undefined, modulePath } }
      }
      if (target.adapter === 'node-module') {
        const config = { ...target, ...target.adapterConfig as object | undefined }
        const binding = node.input
        if (binding?.kind === 'output') {
          const upstream = run.steps.find(source => source.nodeId === binding.nodeId)
          if (upstream?.status !== 'success') throw new Error('上游节点尚未成功输出结果')
          step.input = readWorkflowOutput(upstream.output, binding.pointer)
        } else step.input = binding ? binding.value : decodeNodeModuleInput(config.nodeInput)
        target = { ...target, adapterConfig: { ...target.adapterConfig as object | undefined, nodeInput: encodeWorkflowValue(step.input) } }
      }
      if (this.runner.pauseState) await this.runner.waitForResume(signal)
      signal.throwIfAborted()
      const task = this.database
        ? await this.runner.startAsync({ ...target, workflow }, () => !this.closing && !signal.aborted)
        : this.runner.start({ ...target, workflow })
      const stop = () => { if (this.runner.get(task.run.id)?.status === 'running') this.runner.stop(task.run.id) }
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted) stop()
      step.status = 'running'
      step.runId = task.run.id
      try {
        try {
          await this.saveRun(run)
          this.options.changed()
        } catch (error) {
          stop()
          await task.done
          throw error
        }
        const child = await task.done
        step.status = child.status === 'running' ? 'interrupted' : child.status
        step.output = child.output
        step.error = child.error
      } finally { signal.removeEventListener('abort', stop) }
    } catch (error) {
      step.status = signal.aborted ? 'cancelled' : 'error'
      step.error = message(error)
    }
    step.finished = timestamp()
    await this.saveRun(run)
    this.options.changed()
  }

  private async finish(run: WorkflowRun, visited: WorkflowStep[]) {
    for (const step of run.steps) {
      if (step.status === 'pending') step.status = 'skipped'
      if (step.status === 'running') step.status = 'interrupted'
    }
    const path = new Set(visited)
    run.steps = [...visited, ...run.steps.filter(step => !path.has(step))]
    run.finished = timestamp()
    await this.saveRun(run)
  }

  private saveRun(run: WorkflowRun) {
    if (this.database) return this.database.put('workflow-runs', run)
    return this.store.put('workflow-runs', run)
  }
}
