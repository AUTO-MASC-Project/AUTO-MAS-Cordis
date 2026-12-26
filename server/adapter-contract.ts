import type { AdapterTaskEvent, ResultSection, RunResult, TaskDetail } from './run-lifecycle.ts'
import { isNoticeKey, isNoticeLevel, parseNoticeKind, type NoticeAttachment, type RunNotice } from './notifications/types.ts'

/** Pure validation for what adapters report. No runner, storage or notification knowledge lives here. */
export const contractLimits = {
  id: 100, label: 200, message: 2000, detailEntries: 16, detailKey: 40, detailText: 200,
  summary: 1000, fieldEntries: 20,
  sections: 20, rows: 200, sectionTitle: 100, rowLabel: 100, rowValue: 500,
  /** Whole serialized result. Generous per field so adapters need not trim, bounded so a record cannot grow without end. */
  resultBytes: 64 * 1024, noticesPerRun: 10,
  /** Notices (docs/contracts/notifications.md §2.2). */
  noticeTitle: 200, noticeBody: 2000, noticeInstance: 100, noticeFields: 20, noticeFieldKey: 40, noticeFieldValue: 200,
  attachments: 4, attachmentName: 100, imageBytes: 2 * 1024 * 1024, textBytes: 64 * 1024, attachmentBytes: 4 * 1024 * 1024,
  /** Freeform messages one source may push within a minute; the rest stay in the inbox. */
  freeformPerMinute: 5,
} as const

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp'])

const taskStatuses = new Set(['started', 'completed', 'failed', 'skipped', 'cancelled'])
const outcomes = new Set(['completed', 'incomplete', 'failed'])

function text(value: unknown, name: string, max: number, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new TypeError(`${name}不能为空`)
    return undefined
  }
  if (typeof value !== 'string') throw new TypeError(`${name}必须是文本`)
  const trimmed = value.trim()
  if (!trimmed && required) throw new TypeError(`${name}不能为空`)
  if (trimmed.length > max) throw new TypeError(`${name}不能超过 ${max} 个字符`)
  return trimmed || undefined
}

function scalars(value: unknown, name: string, entries: number, keyMax: number, textMax: number) {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${name}必须是对象`)
  const pairs = Object.entries(value)
  if (pairs.length > entries) throw new TypeError(`${name}最多 ${entries} 项`)
  const result: Record<string, string | number | boolean> = {}
  for (const [key, item] of pairs) {
    if (!key || key.length > keyMax) throw new TypeError(`${name}的键长度必须介于 1 至 ${keyMax}`)
    if (typeof item === 'string') {
      if (item.length > textMax) throw new TypeError(`${name}的值不能超过 ${textMax} 个字符`)
    } else if (typeof item === 'number' ? !Number.isFinite(item) : typeof item !== 'boolean') {
      throw new TypeError(`${name}的值只能是文本、数字或布尔值`)
    }
    result[key] = item as string | number | boolean
  }
  return Object.keys(result).length ? result : undefined
}

/** Returns a clean copy or throws TypeError. Callers decide whether a bad event may break a run. */
export function normalizeTaskEvent(input: AdapterTaskEvent): AdapterTaskEvent & { id: string } {
  if (!input || typeof input !== 'object') throw new TypeError('专项事件必须是对象')
  const label = text(input.label, '动作名称', contractLimits.label, true)!
  const id = text(input.id, '动作标识', contractLimits.id) ?? label
  if (!taskStatuses.has(input.status)) throw new TypeError('动作状态无效')
  const at = text(input.at, '时间', 40)
  if (at !== undefined && !Number.isFinite(Date.parse(at))) throw new TypeError('时间格式无效')
  const message = text(input.message, '说明', contractLimits.message)
  let progress
  if (input.progress !== undefined) {
    const { current, total } = input.progress ?? {} as Partial<NonNullable<AdapterTaskEvent['progress']>>
    if (!Number.isInteger(current) || current < 0) throw new TypeError('进度必须是非负整数')
    if (total !== undefined && (!Number.isInteger(total) || total < current)) throw new TypeError('总数必须是不小于进度的整数')
    progress = total === undefined ? { current } : { current, total }
  }
  const detail = scalars(input.detail, '细节', contractLimits.detailEntries, contractLimits.detailKey, contractLimits.detailText) as TaskDetail | undefined
  return { id, label, status: input.status, ...(at ? { at: new Date(at).toISOString() } : {}),
    ...(message ? { message } : {}), ...(progress ? { progress } : {}), ...(detail ? { detail } : {}) }
}

export function normalizeRunResult(input: RunResult): RunResult {
  if (!input || typeof input !== 'object') throw new TypeError('运行结果必须是对象')
  if (!outcomes.has(input.outcome)) throw new TypeError('outcome 必须是 completed、incomplete 或 failed')
  if (input.notify !== undefined && input.notify !== 'default' && input.notify !== 'suppress') throw new TypeError('notify 必须是 default 或 suppress')
  const summary = text(input.summary, '摘要', contractLimits.summary)
  const fields = scalars(input.fields, '字段', contractLimits.fieldEntries, contractLimits.detailKey, contractLimits.detailText)
  const sections = normalizeSections(input.sections)
  const result: RunResult = { outcome: input.outcome, ...(summary ? { summary } : {}), notify: input.notify ?? 'default',
    ...(fields ? { fields } : {}), ...(sections ? { sections } : {}) }
  if (Buffer.byteLength(JSON.stringify(result)) > contractLimits.resultBytes) throw new TypeError('运行结果不能超过 64 KiB')
  return result
}

function normalizeSections(value: unknown): ResultSection[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new TypeError('分节必须是数组')
  if (value.length > contractLimits.sections) throw new TypeError(`分节最多 ${contractLimits.sections} 个`)
  const sections = value.map((section): ResultSection => {
    if (!section || typeof section !== 'object' || !Array.isArray(section.rows)) throw new TypeError('分节必须包含 title 与 rows')
    const title = text(section.title, '分节标题', contractLimits.sectionTitle, true)!
    if (section.rows.length > contractLimits.rows) throw new TypeError(`每个分节最多 ${contractLimits.rows} 行`)
    return { title, rows: section.rows.map((row: { label?: unknown; value?: unknown }) => {
      const label = text(row?.label, '行名称', contractLimits.rowLabel, true)!
      const item = row.value
      if (typeof item === 'string') {
        if (item.length > contractLimits.rowValue) throw new TypeError(`行的值不能超过 ${contractLimits.rowValue} 个字符`)
      } else if (typeof item === 'number' ? !Number.isFinite(item) : typeof item !== 'boolean') throw new TypeError('行的值只能是文本、数字或布尔值')
      return { label, value: item as string | number | boolean }
    }) }
  })
  return sections.length ? sections : undefined
}

/**
 * Returns a clean copy of a notice or throws TypeError. `prefixed` notices carry the full kind `<source>:<key>` in `key`,
 * as the host passes them on; adapters write the local key only. `host` notices are generated by the host itself: their title
 * and instance are cut to the limits instead of refused, and their body may be empty or longer than `noticeBody`.
 */
export function normalizeNotice(input: RunNotice, options: { prefixed?: boolean; host?: boolean } = {}): RunNotice {
  if (!input || typeof input !== 'object') throw new TypeError('通知必须是对象')
  const key = options.prefixed ? parseNoticeKind(input.key) && input.key : isNoticeKey(input.key) && input.key
  if (!key) throw new TypeError(`通知标识无效：${String(input.key)}`)
  if (input.level !== undefined && !isNoticeLevel(input.level)) throw new TypeError('通知级别必须是 info、success、warning 或 error')
  const cut = (value: unknown, max: number) => options.host && typeof value === 'string' ? value.trim().slice(0, max) : value
  const instance = text(cut(input.instance, contractLimits.noticeInstance), '通知实例', contractLimits.noticeInstance)
  const title = text(cut(input.title, contractLimits.noticeTitle), '通知标题', contractLimits.noticeTitle, true)!
  if (options.host && typeof input.body !== 'string') throw new TypeError('通知正文必须是文本')
  const body = options.host ? input.body.trim() : text(input.body, '通知正文', contractLimits.noticeBody, true)!
  const fields = scalars(input.fields, '通知字段', contractLimits.noticeFields, contractLimits.noticeFieldKey, contractLimits.noticeFieldValue)
  const attachments = normalizeAttachments(input.attachments)
  return { key, ...(instance ? { instance } : {}), ...(input.level ? { level: input.level } : {}), title, body,
    ...(fields ? { fields } : {}), ...(attachments ? { attachments } : {}) }
}

function normalizeAttachments(value: unknown): NoticeAttachment[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new TypeError('通知附件必须是数组')
  if (value.length > contractLimits.attachments) throw new TypeError(`通知附件最多 ${contractLimits.attachments} 个`)
  let total = 0
  const attachments = value.map((item: Partial<NoticeAttachment> & Record<string, unknown>): NoticeAttachment => {
    if (!item || typeof item !== 'object') throw new TypeError('通知附件必须是对象')
    const name = text(item.name, '附件名称', contractLimits.attachmentName, true)!
    if (/[/\\]/u.test(name)) throw new TypeError('附件名称不能包含路径分隔符')
    if (item.kind === 'image') {
      if (!imageTypes.has(String(item.mime))) throw new TypeError('图片附件只支持 PNG、JPEG 和 WebP')
      if (!(item.data instanceof Uint8Array)) throw new TypeError('图片附件的 data 必须是 Uint8Array')
      if (item.data.byteLength > contractLimits.imageBytes) throw new TypeError('图片附件不能超过 2 MiB')
      total += item.data.byteLength
      return { kind: 'image', name, mime: item.mime as 'image/png', data: item.data }
    }
    if (item.kind === 'text') {
      if (typeof item.text !== 'string') throw new TypeError('文本附件的 text 必须是文本')
      const bytes = Buffer.byteLength(item.text)
      if (bytes > contractLimits.textBytes) throw new TypeError('文本附件不能超过 64 KiB')
      total += bytes
      return { kind: 'text', name, text: item.text }
    }
    throw new TypeError('附件类型必须是 image 或 text')
  })
  if (total > contractLimits.attachmentBytes) throw new TypeError('单条通知的附件合计不能超过 4 MiB')
  return attachments.length ? attachments : undefined
}

/** Plain-text lines for one result, shared by history and notifications so they cannot drift apart. */
export function describeResult(result: RunResult): string[] {
  return [`专项结果：${result.outcome}`, ...result.summary ? [result.summary] : [], ...fieldLines(result.fields), ...sectionLines(result.sections)]
}

/** `键：值` lines, shared by results and notices. */
export function fieldLines(fields: Record<string, string | number | boolean> | undefined): string[] {
  return Object.entries(fields ?? {}).map(([key, value]) => `${key}：${value}`)
}

/** `【标题】` followed by its rows, shared by results and notices. */
export function sectionLines(sections: readonly ResultSection[] | undefined): string[] {
  return (sections ?? []).flatMap(({ title, rows }) => [`【${title}】`, ...rows.map(row => `${row.label}：${row.value}`)])
}
