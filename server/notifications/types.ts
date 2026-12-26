import type { ResultSection } from '../run-lifecycle.ts'

/** Notice shapes shared by adapters, plugins and the notification center (docs/contracts/notifications.md §2.2). */

export type NoticeLevel = 'info' | 'success' | 'warning' | 'error'
export const noticeLevels: readonly NoticeLevel[] = ['info', 'success', 'warning', 'error']

/** One kind of notice a source can raise. Declared up front so users can switch it on or off. */
export type NoticeSpec = {
  /** Local key, `^[a-z0-9][a-z0-9.-]{0,63}$`. The host prefixes the source: `maa:six-star`. */
  key: string
  /** Name in the rules page and filters, for example「公招出六星」. */
  title: string
  /** Default level; a notice may raise or lower it per occurrence. */
  level: NoticeLevel
  description?: string
  /** Pushed to shared channels unless the user turns it off. Defaults to true. */
  enabled?: boolean
  /** Sent to an account's own recipients by default. Defaults to `enabled`. */
  account?: boolean
  /**
   * The source's one kind for messages of any content (§2.1 rule 9). Pushed to shared channels by default, to an account's
   * recipients only when the account picks it, to nobody once switched off in the rules, and rate-limited by the host.
   * Cannot be combined with `enabled` or `account`.
   */
  freeform?: boolean
}

export type NoticeAttachment =
  | { kind: 'image'; name: string; mime: 'image/png' | 'image/jpeg' | 'image/webp'; data: Uint8Array }
  | { kind: 'text'; name: string; text: string }

/** What an adapter passes to `options.notice`. */
export type RunNotice = {
  key: string
  /** Tells apart repeated notices of one key in a run, for example a team name. ≤ 100 characters. */
  instance?: string
  /** Defaults to the declared level. */
  level?: NoticeLevel
  title: string
  body: string
  fields?: Record<string, string | number | boolean>
  attachments?: NoticeAttachment[]
}

/** Where a notice came from. Names are snapshots taken when it was raised. */
export type NoticeContext = {
  adapter?: string
  runId?: string; runName?: string
  scriptId?: string; scriptName?: string
  accountId?: string; accountName?: string
  queueId?: string; queueName?: string
  workflowId?: string; workflowRunId?: string
}

/** What any source hands to the notification center. */
export type NoticeInput = {
  /** 'host', an adapter id or a plugin id. */
  source: string
  key: string
  /** Inbox entry id. Defaults to `<runId>:<kind>:<instance>` with a run in the context, otherwise a random one (§2.5). */
  id?: string
  instance?: string
  level?: NoticeLevel
  title: string
  body: string
  fields?: Record<string, string | number | boolean>
  /** Run results only. */
  sections?: ResultSection[]
  attachments?: NoticeAttachment[]
  context?: NoticeContext
  time?: string
}

const keyPattern = /^[a-z0-9][a-z0-9.-]{0,63}$/u

/** Whether `value` is a valid source or local key. */
export function isNoticeKey(value: unknown): value is string {
  return typeof value === 'string' && keyPattern.test(value)
}

export function noticeKind(source: string, key: string) {
  return `${source}:${key}`
}

/** Splits `<source>:<key>`, or returns undefined when either half is invalid. */
export function parseNoticeKind(kind: unknown): { source: string; key: string } | undefined {
  if (typeof kind !== 'string') return undefined
  const at = kind.indexOf(':')
  if (at < 0) return undefined
  const source = kind.slice(0, at), key = kind.slice(at + 1)
  return isNoticeKey(source) && isNoticeKey(key) ? { source, key } : undefined
}

export function isNoticeLevel(value: unknown): value is NoticeLevel {
  return noticeLevels.includes(value as NoticeLevel)
}

export function levelRank(level: NoticeLevel) {
  return noticeLevels.indexOf(level)
}

/** Host kinds raised during or at the end of one run; offered on the account and 托管 forms next to the adapter's own. */
export const hostRunKeys: readonly string[] = ['run.finished', 'user-script', 'managed-files-restore']

/** Checks a declaration list (AdapterSpec.notices or NotificationService.catalog) and throws on the first mistake. */
export function checkNoticeSpecs(specs: readonly NoticeSpec[], owner: string) {
  if (!Array.isArray(specs)) throw new Error(`${owner} 的通知声明必须是数组`)
  const keys = new Set<string>()
  let freeform: string | undefined
  for (const spec of specs) {
    if (!isNoticeKey(spec?.key)) throw new Error(`${owner} 的通知 key 无效：${String(spec?.key)}`)
    if (keys.has(spec.key)) throw new Error(`${owner} 重复声明了通知 ${spec.key}`)
    keys.add(spec.key)
    if (typeof spec.title !== 'string' || !spec.title.trim() || spec.title.length > 100) throw new Error(`${owner} 的通知 ${spec.key} 缺少名称`)
    if (!isNoticeLevel(spec.level)) throw new Error(`${owner} 的通知 ${spec.key} 级别无效`)
    if (spec.enabled !== undefined && typeof spec.enabled !== 'boolean') throw new Error(`${owner} 的通知 ${spec.key} 的 enabled 必须是布尔值`)
    if (spec.account !== undefined && typeof spec.account !== 'boolean') throw new Error(`${owner} 的通知 ${spec.key} 的 account 必须是布尔值`)
    if (spec.freeform !== undefined && typeof spec.freeform !== 'boolean') throw new Error(`${owner} 的通知 ${spec.key} 的 freeform 必须是布尔值`)
    if (!spec.freeform) continue
    if (freeform !== undefined) throw new Error(`${owner} 只能声明一个通用消息种类：${freeform}、${spec.key}`)
    if (spec.enabled !== undefined || spec.account !== undefined) throw new Error(`${owner} 的通用消息 ${spec.key} 不能声明 enabled 或 account`)
    freeform = spec.key
  }
}
