import type { AdapterTaskEvent, ResultSection, RunNotice, RunResult, TaskDetail } from './run-lifecycle.ts'

/** Pure validation for what adapters report. No runner, storage or notification knowledge lives here. */
export const contractLimits = {
  id: 100, label: 200, message: 2000, detailEntries: 16, detailKey: 40, detailText: 200,
  summary: 1000, fieldEntries: 20,
  sections: 20, rows: 200, sectionTitle: 100, rowLabel: 100, rowValue: 500, notice: 2000, noticeKey: 100,
  /** Whole serialized result. Generous per field so adapters need not trim, bounded so a record cannot grow without end. */
  resultBytes: 64 * 1024, noticesPerRun: 10,
} as const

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

export function normalizeNotice(input: RunNotice): RunNotice {
  if (!input || typeof input !== 'object') throw new TypeError('通知必须是对象')
  return { key: text(input.key, '通知标识', contractLimits.noticeKey, true)!, title: text(input.title, '通知标题', contractLimits.label, true)!,
    text: text(input.text, '通知正文', contractLimits.notice, true)!, ...(input.failed ? { failed: true } : {}) }
}

/** Plain-text lines for one result, shared by history and notifications so they cannot drift apart. */
export function describeResult(result: RunResult): string[] {
  return [`专项结果：${result.outcome}`, ...result.summary ? [result.summary] : [],
    ...Object.entries(result.fields ?? {}).map(([key, value]) => `${key}：${value}`),
    ...(result.sections ?? []).flatMap(({ title, rows }) => [`【${title}】`, ...rows.map(row => `${row.label}：${row.value}`)])]
}

/** Whether a finished run should be treated as a failure by consumers such as notifications. */
export function runNeedsAttention(run: { status: string; result?: RunResult }) {
  if (run.status === 'cancelled') return false
  return run.status === 'error' || (!!run.result && run.result.outcome !== 'completed')
}
