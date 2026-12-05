import type { Run } from './execution.ts'
import type { RunStageEvent, TaskLogParser } from './run-lifecycle.ts'

type TaskEvent = NonNullable<ReturnType<TaskLogParser>>
type RecordTask = (event: TaskEvent, message?: string) => void

/** One tracker per script invocation, also used to read logs saved by older runners. */
export class AdapterProgress {
  private active?: string
  private failed?: string
  private stopped?: string
  private last?: TaskEvent

  private readonly parse: TaskLogParser
  private readonly record: RecordTask

  constructor(parse: TaskLogParser, record: RecordTask) {
    this.parse = parse
    this.record = record
  }

  line(line: string) {
    let event: TaskEvent | undefined
    try { event = this.parse(line) } catch { return } // A display parser must not interrupt the child process.
    if (!event || (event.label === this.last?.label && event.status === this.last.status)) return
    this.last = event
    if (event.status === 'started') this.active = event.label
    else {
      if (this.active === event.label) this.active = undefined
      if (event.status === 'failed') this.failed = event.label
      if (event.status === 'cancelled') this.stopped = event.label
    }
    this.record(event)
  }

  interrupt(status: 'failed' | 'cancelled', message: string, at?: string) {
    const label = this.active ?? (status === 'failed' ? this.failed ?? this.stopped : this.stopped)
    if (this.active) this.record({ label: this.active, status, at }, message)
    return label ? `${label}：${message}` : message
  }
}

export function restoreTaskProgress(run: Run, parse: TaskLogParser): Run {
  const stages = run.stages ?? []
  const start = stages.findIndex(event => event.stage === 'complete-script' && event.status === 'started')
  const end = stages.findIndex(event => event.stage === 'complete-script' && event.status !== 'started')
  if (start < 0 || end <= start || run.status === 'running' || stages.some(event => event.stage === 'adapter-task')) return run
  const steps: RunStageEvent[] = []
  const terminal = stages[end]
  const tracker = new AdapterProgress(parse, ({ label, status, at }, message) => {
    steps.push({ ...stages[start], stage: 'adapter-task', taskLabel: label, status, at: at ?? '', message })
  })
  for (const line of run.logs ?? []) tracker.line(line)
  if (!steps.length) return run
  let message = terminal.message
  if (terminal.status === 'failed' || terminal.status === 'cancelled') {
    message = tracker.interrupt(terminal.status, terminal.message ?? run.error ?? '脚本已中断', terminal.at)
  }
  const timeline = [...stages.slice(0, start), ...steps, ...stages.slice(start + 1, end),
    { ...stages[start], at: terminal.at }, { ...terminal, message }, ...stages.slice(end + 1)]
  return { ...run, error: run.error && run.error === terminal.message ? message : run.error,
    stages: timeline.map((event, index) => ({ ...event, sequence: index + 1 })) }
}
