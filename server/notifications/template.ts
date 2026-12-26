import { fieldLines, sectionLines } from '../adapter-contract.ts'
import type { ResultSection } from '../run-lifecycle.ts'
import type { NoticeContext, NoticeLevel } from './types.ts'

/** Message templates (docs/contracts/notifications.md §2.7): `{title}` and the like, filled once and never evaluated. */

export type NoticeTemplate = {
  /** Missing means the notice's own title. */
  title?: string
  /** Missing means the default text. */
  body?: string
}

export const templateLimits = { title: 200, body: 4000 } as const

/** Every placeholder with the text shown for it. `{field:名称}` takes one field of the notice by its name. */
export const templatePlaceholders = [
  { name: 'title', label: '标题' },
  { name: 'content', label: '完整内容（正文、字段、分节、托管和账号）' },
  { name: 'body', label: '正文' },
  { name: 'fields', label: '全部字段' },
  { name: 'sections', label: '全部分节' },
  { name: 'field:名称', label: '指定名称的字段' },
  { name: 'level', label: '级别' },
  { name: 'kind', label: '种类' },
  { name: 'source', label: '来源' },
  { name: 'script', label: '托管' },
  { name: 'account', label: '账号' },
  { name: 'queue', label: '队列' },
  { name: 'datetime', label: '日期和时间' },
  { name: 'date', label: '日期' },
  { name: 'time', label: '时间' },
] as const

const fieldsOf = Symbol('fields')
/** What the placeholders of one notice become, from `templateValues`. The fields themselves serve `{field:名称}`. */
export type TemplateValues = Record<string, string> & { [fieldsOf]?: Record<string, string | number | boolean> }

export type TemplateNotice = {
  title: string; body: string; level: NoticeLevel; kind: string; source: string
  kindTitle?: string; sourceLabel?: string
  fields?: Record<string, string | number | boolean>
  sections?: ResultSection[]
  context: NoticeContext
  time: string
}

const levelNames: Record<NoticeLevel, string> = { info: '信息', success: '成功', warning: '警告', error: '错误' }
const placeholder = /\{(\p{L}[\p{L}\p{N}_-]*(?::[^{}\r\n]*)?)\}/gu
const names = new Set<string>(templatePlaceholders.map(item => item.name).filter(name => !name.includes(':')))
const two = (value: number) => String(value).padStart(2, '0')

/** Values for `fillTemplate`. `content` is the text the notice would have without a template. */
export function templateValues(notice: TemplateNotice, content: string,
  parts: { fields?: string; sections?: string } = {}): TemplateValues {
  const at = new Date(notice.time)
  const valid = !Number.isNaN(at.getTime())
  const date = valid ? `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}` : ''
  const time = valid ? `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}` : ''
  return {
    title: notice.title, content, body: notice.body,
    fields: parts.fields ?? fieldLines(notice.fields).join('\n'), sections: parts.sections ?? sectionLines(notice.sections).join('\n'),
    level: levelNames[notice.level], kind: notice.kindTitle ?? notice.kind, source: notice.sourceLabel ?? notice.source,
    script: notice.context.scriptName ?? '', account: notice.context.accountName ?? '', queue: notice.context.queueName ?? '',
    datetime: valid ? `${date} ${time}` : '', date, time, [fieldsOf]: notice.fields ?? {},
  }
}

/** Fills the placeholders once: text that came from a value is not looked at again. Lines left blank by their placeholders are dropped. */
export function fillTemplate(template: string, values: TemplateValues): string {
  const fields = values[fieldsOf] ?? {}
  return template.split(/\r?\n/u).flatMap(line => {
    const filled = line.replace(placeholder, (whole, name: string) => {
      if (name.startsWith('field:')) {
        const key = name.slice('field:'.length).trim()
        return Object.hasOwn(fields, key) ? String(fields[key]) : ''
      }
      return names.has(name) ? values[name] ?? '' : whole
    })
    return line.trim() && !filled.trim() ? [] : [filled]
  }).join('\n')
}

/** Throws when the text has a placeholder that does not exist, so a typo is reported on saving rather than sent. */
export function checkPlaceholders(text: string) {
  for (const [whole, name] of text.matchAll(placeholder)) {
    if (names.has(name) || (name.startsWith('field:') && name.slice('field:'.length).trim())) continue
    throw new TypeError(`模板里没有这个占位符：${whole}`)
  }
}

/** Checks a template typed by a user. Resolves to undefined when it changes nothing. */
export function checkTemplate(value: unknown): NoticeTemplate | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('通知模板无效')
  const result: NoticeTemplate = {}
  for (const [key, label] of [['title', '标题模板'], ['body', '正文模板']] as const) {
    const text = (value as Record<string, unknown>)[key]
    if (text === undefined || text === null) continue
    if (typeof text !== 'string') throw new TypeError(`${label}必须是文本`)
    if (!text.trim()) continue
    if (text.length > templateLimits[key]) throw new TypeError(`${label}不能超过 ${templateLimits[key]} 个字符`)
    checkPlaceholders(text)
    result[key] = text
  }
  return result.title || result.body ? result : undefined
}

/** Fills every string inside a parsed JSON template, keys excluded. Values never change the JSON's structure. */
export function fillJsonTemplate(template: unknown, values: TemplateValues): unknown {
  if (typeof template === 'string') return fillTemplate(template, values)
  if (Array.isArray(template)) return template.map(item => fillJsonTemplate(item, values))
  if (template && typeof template === 'object') {
    return Object.fromEntries(Object.entries(template).map(([key, item]) => [key, fillJsonTemplate(item, values)]))
  }
  return template
}

/** Parses a JSON template and checks its placeholders. Throws a message for the user. */
export function parseJsonTemplate(text: string): unknown {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new TypeError('JSON 模板不是有效的 JSON') }
  if (!parsed || typeof parsed !== 'object') throw new TypeError('JSON 模板必须是对象或数组')
  const visit = (value: unknown) => {
    if (typeof value === 'string') checkPlaceholders(value)
    else if (value && typeof value === 'object') Object.values(value).forEach(visit)
  }
  visit(parsed)
  return parsed
}
