import { normalizeTaskEvent } from './adapter-contract.ts'
import type { Script } from './execution.ts'
import type { AdapterTaskEvent, TaskLogParser } from './run-lifecycle.ts'

export type RecordedTask = AdapterTaskEvent & { id: string }
type RecordTask = (event: RecordedTask) => void

/**
 * One tracker per script invocation. Events arrive either from a log parser or straight from the adapter,
 * and both take the same path so the timeline cannot tell them apart.
 */
export class AdapterProgress {
  private active?: { id: string; label: string }
  private failed?: string
  private stopped?: string
  private last?: { id: string; status: string }

  private readonly parse?: TaskLogParser
  private readonly record: RecordTask
  private readonly script: Readonly<Script>

  constructor(parse: TaskLogParser | undefined, record: RecordTask, script: Readonly<Script>) {
    this.parse = parse
    this.record = record
    this.script = script
  }

  line(line: string) {
    if (!this.parse) return
    let events: AdapterTaskEvent | AdapterTaskEvent[] | undefined
    try { events = this.parse(line, { script: this.script }) } catch { return } // A display parser must not interrupt the child process.
    for (const event of events === undefined ? [] : Array.isArray(events) ? events : [events]) {
      try { this.push(event) } catch { /* a bad marker is dropped, the run goes on */ }
    }
  }

  /** Throws TypeError for an invalid event so direct callers can report it. */
  push(input: AdapterTaskEvent) {
    const event = normalizeTaskEvent(input)
    if (event.id === this.last?.id && event.status === this.last.status) return
    this.last = { id: event.id, status: event.status }
    if (event.status === 'started') this.active = { id: event.id, label: event.label }
    else {
      if (this.active?.id === event.id) this.active = undefined
      if (event.status === 'failed') this.failed = event.label
      if (event.status === 'cancelled') this.stopped = event.label
    }
    this.record(event)
  }

  interrupt(status: 'failed' | 'cancelled', message: string, at?: string) {
    const label = this.active?.label ?? (status === 'failed' ? this.failed ?? this.stopped : this.stopped)
    if (this.active) this.record({ ...this.active, status, at, message })
    return label ? `${label}：${message}` : message
  }
}
