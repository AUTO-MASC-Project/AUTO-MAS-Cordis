import type { Account, Run, Script } from './execution.ts'
import type { GameDay } from './game-clock.ts'

/**
 * Account counters and per-run limits shared by every adapter. Pure functions only, so the
 * scheduler, the runner and the account pages agree on one definition of "today" and "allowed".
 */

export type ProxyStatus = '未知' | '成功' | '失败' | '维护中' | '运行中'
export const proxyStatuses: readonly ProxyStatus[] = ['未知', '成功', '失败', '维护中', '运行中']

/** A game day, either a 'YYYY-MM-DD' string or a GameDay. Callers take it from the account's game clock (docs/contracts/plans.md §2.7). */
export type DayKey = string | Pick<GameDay, 'date'>

function dayKey(day: DayKey) { return typeof day === 'string' ? day : day.date }

export type RunPolicy = {
  /** Total attempts for one run, at least 1. */
  attempts: number
  /** Minutes without any log or task event before an attempt is stopped. 0 disables the check. */
  idleMinutes: number
  /** Successful runs allowed per account per day. 0 means unlimited. */
  dailyLimit: number
}

export const defaultRunPolicy: RunPolicy = { attempts: 1, idleMinutes: 0, dailyLimit: 0 }

function whole(value: unknown, min: number, max: number, fallback: number) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof number === 'number' && Number.isInteger(number) && number >= min && number <= max ? number : fallback
}

/** Reads the limits stored on a script, falling back to what the adapter declares. */
export function runPolicy(script: Pick<Script, 'runTimesLimit' | 'runIdleMinutes' | 'proxyTimesLimit'>, defaults: Partial<RunPolicy> = {}): RunPolicy {
  const base = { ...defaultRunPolicy, ...defaults }
  return {
    attempts: whole(script.runTimesLimit, 1, 99, base.attempts),
    idleMinutes: whole(script.runIdleMinutes, 0, 9999, base.idleMinutes),
    dailyLimit: whole(script.proxyTimesLimit, 0, 9999, base.dailyLimit),
  }
}

/** Remaining days: -1 or unset means unlimited, 0 means expired. */
export function daysLeft(account: Pick<Account, 'remainingDays'>): number {
  return typeof account.remainingDays === 'number' && Number.isInteger(account.remainingDays) ? account.remainingDays : -1
}

export function accountActive(account: Pick<Account, 'enabled' | 'remainingDays'>): boolean {
  return account.enabled !== false && daysLeft(account) !== 0
}

/** Runs already counted for this account today. A counter from an earlier day reads as zero. */
export function proxiedToday(account: Pick<Account, 'proxyDay' | 'proxyCount'>, day: DayKey): number {
  return account.proxyDay === dayKey(day) && typeof account.proxyCount === 'number' ? account.proxyCount : 0
}

export function limitReached(account: Pick<Account, 'proxyDay' | 'proxyCount'>, limit: number, day: DayKey): boolean {
  return limit > 0 && proxiedToday(account, day) >= limit
}

/**
 * Applies a finished run to the account counters. Only a successful run counts, and the first success
 * of a day spends one remaining day. Cancelled runs leave everything alone.
 */
export function applyRun(account: Account, run: Pick<Run, 'status' | 'finished' | 'started' | 'result'>, day: DayKey): Account {
  if (run.status === 'cancelled') return account
  const finished = run.finished ?? run.started
  if (run.status !== 'success') return { ...account, lastStatus: '失败', lastRunAt: finished }
  const today = dayKey(day)
  const before = proxiedToday(account, today)
  const left = daysLeft(account)
  const verdict: ProxyStatus = run.result?.outcome === 'failed' ? '失败' : '成功'
  return { ...account, proxyDay: today, proxyCount: before + 1, lastStatus: verdict, lastRunAt: finished,
    ...(before === 0 && left > 0 ? { remainingDays: left - 1 } : {}) }
}
