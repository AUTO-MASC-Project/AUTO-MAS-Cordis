import type { Row } from './storage.ts'
import type { ModelReference } from './database.ts'

export const queueScriptReference: ModelReference = {
  path: 'items[].scriptId', fallbackPath: 'scriptIds[]', target: 'scripts', sourceLabel: '队列', targetLabel: '托管',
}

/** Per adapter at most one plan, applied only while this queue runs (docs/contracts/plans.md §2.5). */
export const queuePlanReference: ModelReference = {
  path: 'planIds[]', target: 'plans', sourceLabel: '队列', targetLabel: '计划',
}

export type QueueItem = { id: string; scriptId: string; weekdays?: number[] }
export type DailySlot = { id: string; time: string; enabled: boolean; weekdays?: number[] }
export type QueueTriggers = {
  startup: 'never' | 'always' | 'daily-first'
  daily: { enabled: boolean; slots: DailySlot[] }
  interval: { enabled: boolean; minutes: number; anchor: 'start' | 'finish' }
}

export type Queue = Row & {
  name: string
  enabled?: boolean
  executionTarget?: 'desktop-session'
  /** Programs the user wants run once before the first and after the last task of a queue run. */
  scriptBefore?: string
  scriptAfter?: string
  /** Values of fields other plugins add to the queue editor, see queue-extensions.ts. */
  extensions?: Record<string, string | number | boolean>
  items?: QueueItem[]
  triggers?: QueueTriggers
  /** Plans used while this queue runs, at most one per adapter. */
  planIds?: string[]
  scriptIds?: string[]
  mode?: 'manual' | 'daily' | 'interval' | 'startup'
  time?: string
  times?: string[]
  intervalMinutes?: number
  weekdays?: number[]
  anchor?: 'start' | 'finish'
}

export const localTimePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/u

export function queueItems(queue: Queue): QueueItem[] {
  return queue.items ?? (queue.scriptIds ?? []).map((scriptId, index) => ({ id: `legacy-${index + 1}`, scriptId }))
}

export function queueTriggers(queue: Queue): QueueTriggers {
  if (queue.triggers) return queue.triggers
  const times = queue.times?.length ? queue.times : queue.time ? [queue.time] : []
  return {
    startup: queue.mode === 'startup' ? 'always' : 'never',
    daily: { enabled: queue.mode === 'daily', slots: times.map((time, index) => ({
      id: `legacy-${index + 1}`, time, enabled: true, weekdays: queue.weekdays?.length ? queue.weekdays : undefined,
    })) },
    interval: { enabled: queue.mode === 'interval', minutes: queue.intervalMinutes ?? 60, anchor: queue.anchor ?? 'start' },
  }
}

export function runsOnWeekday(weekdays: number[] | undefined, day: number): boolean {
  return weekdays === undefined || weekdays.includes(day)
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}格式无效`)
  return value as Record<string, unknown>
}

function rowId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[\w-]+$/u.test(value)) throw new Error(`${label} ID 无效`)
  return value
}

function readWeekdays(value: unknown): number[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(day => !Number.isInteger(day) || day < 0 || day > 6)) throw new Error('星期范围无效')
  return [...new Set<number>(value)].sort((left, right) => left - right)
}

function uniqueRows<T extends { id: string }>(rows: T[], label: string): T[] {
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error(`${label} ID 重复`)
  return rows
}

export function readQueueItems(value: unknown): QueueItem[] {
  if (!Array.isArray(value) || !value.length) throw new Error('请添加队列托管')
  return uniqueRows(value.map(item => {
    const row = record(item, '队列项')
    return { id: rowId(row.id, '队列项'), scriptId: rowId(row.scriptId, '托管'), weekdays: readWeekdays(row.weekdays) }
  }), '队列项')
}

export function readQueueTriggers(value: unknown): QueueTriggers {
  const settings = record(value, '触发规则')
  const { startup } = settings
  if (startup !== 'never' && startup !== 'always' && startup !== 'daily-first') throw new Error('启动规则无效')
  const daily = record(settings.daily, '定时规则')
  const interval = record(settings.interval, '间隔规则')
  if (typeof daily.enabled !== 'boolean' || !Array.isArray(daily.slots)) throw new Error('定时规则无效')
  const slots = uniqueRows(daily.slots.map(slot => {
    const row = record(slot, '定时时刻')
    if (typeof row.time !== 'string' || !localTimePattern.test(row.time)) throw new Error('时间必须为 HH:MM')
    if (typeof row.enabled !== 'boolean') throw new Error('定时时刻的启用状态无效')
    return { id: rowId(row.id, '定时时刻'), time: row.time, weekdays: readWeekdays(row.weekdays), enabled: row.enabled }
  }), '定时时刻')
  if (daily.enabled && !slots.length) throw new Error('请添加定时时刻')
  const { enabled, minutes, anchor } = interval
  if (typeof enabled !== 'boolean' || typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
    throw new Error('间隔必须介于 1 至 10080 分钟')
  }
  if (anchor !== 'start' && anchor !== 'finish') throw new Error('间隔计时起点无效')
  return { startup, daily: { enabled: daily.enabled, slots }, interval: { enabled, minutes, anchor } }
}
