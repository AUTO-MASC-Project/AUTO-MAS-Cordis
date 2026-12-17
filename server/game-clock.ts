/**
 * Game clock and game day (docs/contracts/plans.md §2.2). Shared by the server and the browser, so this module must not import node:*.
 */
import type { Field } from './fields.ts'

export type GameClock = {
  /** For display, e.g.「国服 · 北京时间 04:00」. */
  label: string
  /** Server time offset from UTC in minutes, fixed (no daylight saving); 'local' follows the host's time zone. */
  utcOffset: number | 'local'
  /** Day change: minutes after server midnight, 0–1439. */
  reset: number
}

export type GameDay = {
  /** Game day, 'YYYY-MM-DD'. */
  date: string
  /** 0 = Sunday … 6 = Saturday, the same as queue weekdays. */
  weekday: number
  /** ISO week (Monday first) of the game day, 'YYYY-Www'. */
  week: string
  /** 'YYYY-MM'. */
  month: string
  /** Days from 1970-01-01 to the game day, used by rotations. */
  ordinal: number
  /** Start and (exclusive) end of this game day, ISO. */
  start: string; end: string
  clock: GameClock
}

const dayMs = 86_400_000
const pad = (value: number, length = 2) => String(value).padStart(length, '0')
const hhmm = (minutes: number) => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`

/** Adapters without a clock of their own use this: Beijing time 04:00 (the original's "UTC+4 day"). */
export const defaultGameClock: GameClock = Object.freeze({ label: '北京时间 04:00', utcOffset: 480, reset: 240 })

function zoneLabel(offset: number) {
  if (offset === 480) return '北京时间'
  const sign = offset < 0 ? '−' : '+'
  const hours = Math.floor(Math.abs(offset) / 60)
  const minutes = Math.abs(offset) % 60
  return `UTC${sign}${hours}${minutes ? `:${pad(minutes)}` : ''}`
}

/** A fixed offset server clock, e.g. serverClock('美服', -5, 4) →「美服 · UTC−5 04:00」. */
export function serverClock(label: string, utcOffsetHours: number, resetHour: number): GameClock {
  const utcOffset = Math.round(utcOffsetHours * 60)
  const reset = Math.round(resetHour * 60)
  return checkGameClock({ label: `${label} · ${zoneLabel(utcOffset)} ${hhmm(((reset % 1440) + 1440) % 1440)}`, utcOffset, reset })
}

/** Checks a clock (offset −720…840 minutes, reset 0…1439) and returns it; throws a Chinese message when it is invalid. */
export function checkGameClock(clock: GameClock): GameClock {
  if (!clock || typeof clock !== 'object') throw new Error('游戏时钟无效')
  if (typeof clock.label !== 'string' || !clock.label.trim()) throw new Error('游戏时钟缺少说明')
  if (clock.utcOffset !== 'local' && !(Number.isInteger(clock.utcOffset) && clock.utcOffset >= -720 && clock.utcOffset <= 840)) {
    throw new Error('游戏时钟的时区偏移必须是 −720 至 840 分钟的整数，或 local')
  }
  if (!(Number.isInteger(clock.reset) && clock.reset >= 0 && clock.reset <= 1439)) throw new Error('游戏时钟的换日时刻必须是 0 至 1439 分钟的整数')
  return clock
}

/** Days from 1970-01-01 of a 'YYYY-MM-DD' date. */
export function dateOrdinal(date: string): number {
  const [year, month, day] = date.split('-').map(Number)
  return Math.round(Date.UTC(year, month - 1, day) / dayMs)
}

/** The 'YYYY-MM-DD' date of an ordinal. */
export function ordinalDate(ordinal: number): string {
  return new Date(ordinal * dayMs).toISOString().slice(0, 10)
}

function isoWeek(ordinal: number) {
  const date = new Date(ordinal * dayMs)
  const weekday = (date.getUTCDay() + 6) % 7
  const thursday = new Date((ordinal - weekday + 3) * dayMs)
  const year = thursday.getUTCFullYear()
  const week = 1 + Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / (7 * dayMs))
  return `${year}-W${pad(week)}`
}

function describe(clock: GameClock, year: number, month: number, day: number, start: Date, end: Date): GameDay {
  const ordinal = Math.round(Date.UTC(year, month, day) / dayMs)
  const date = ordinalDate(ordinal)
  return { date, weekday: new Date(ordinal * dayMs).getUTCDay(), week: isoWeek(ordinal), month: date.slice(0, 7), ordinal,
    start: start.toISOString(), end: end.toISOString(), clock }
}

export function gameDay(clock: GameClock, now = new Date()): GameDay {
  if (clock.utcOffset === 'local') {
    let year = now.getFullYear(), month = now.getMonth(), day = now.getDate()
    // Local calendar arithmetic, so the boundary follows daylight saving changes.
    if (now.getTime() < new Date(year, month, day, 0, clock.reset).getTime()) {
      const previous = new Date(year, month, day - 1)
      year = previous.getFullYear(); month = previous.getMonth(); day = previous.getDate()
    }
    return describe(clock, year, month, day, new Date(year, month, day, 0, clock.reset), new Date(year, month, day + 1, 0, clock.reset))
  }
  const shift = (clock.utcOffset - clock.reset) * 60_000
  const shifted = new Date(now.getTime() + shift)
  const year = shifted.getUTCFullYear(), month = shifted.getUTCMonth(), day = shifted.getUTCDate()
  const start = Date.UTC(year, month, day) - shift
  return describe(clock, year, month, day, new Date(start), new Date(start + dayMs))
}

/** `count` consecutive game days starting with the one `from` falls in, for previews. */
export function gameDays(clock: GameClock, from: Date, count: number): GameDay[] {
  const days: GameDay[] = []
  let current = gameDay(clock, from)
  for (let index = 0; index < count; index++) {
    days.push(current)
    // An hour into the next day stays clear of daylight saving jumps.
    current = gameDay(clock, new Date(Date.parse(current.end) + 3_600_000))
  }
  return days
}

const dayResetPresets: Record<string, GameClock> = {
  'cn-0400': defaultGameClock,
  'cn-0500': { label: '北京时间 05:00', utcOffset: 480, reset: 300 },
  'local-0000': { label: '本地时间 0 点', utcOffset: 'local', reset: 0 },
  'local-0400': { label: '本地时间 04:00', utcOffset: 'local', reset: 240 },
}

/** Script field of generic adapters (general, maafw): when the game day changes. Defaults to Beijing time 04:00. */
export function dayResetField(key = 'dayReset'): Field {
  return { key, label: '换日时间', kind: 'select', default: 'cn-0400',
    options: Object.entries(dayResetPresets).map(([value, clock]) => ({ label: clock.label, value })),
    hint: '计划表、每日代理次数等按这个时刻切换到下一天。' }
}

export function clockFromDayReset(value: unknown): GameClock {
  return typeof value === 'string' && Object.hasOwn(dayResetPresets, value) ? dayResetPresets[value] : defaultGameClock
}
