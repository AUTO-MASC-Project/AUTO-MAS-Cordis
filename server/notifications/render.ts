import { fieldLines, sectionLines } from '../adapter-contract.ts'
import type { ResultSection } from '../run-lifecycle.ts'
import { fillTemplate, templateValues, type NoticeTemplate } from './template.ts'
import type { NoticeContext, NoticeLevel } from './types.ts'

/** Per-channel rendering (docs/contracts/notifications.md §2.7). Pure: no channel, store or file knowledge. */

export type ChannelCapabilities = {
  format: 'text' | 'markdown'
  images?: boolean
  /** Takes the content of text attachments (run logs). */
  texts?: boolean
  /** Characters; the host cuts longer content. */
  maxTitle?: number
  maxBody?: number
}

export type OutgoingNotification = {
  id: string; kind: string; source: string; level: NoticeLevel
  /** Names of the kind and the source for display, such as「运行结束」and「宿主」. */
  kindTitle: string; sourceLabel: string
  title: string; text: string; markdown?: string
  /** The notice's own body, without fields, sections and context, and before any template. */
  body: string
  fields?: Record<string, string | number | boolean>
  sections?: ResultSection[]
  context: NoticeContext
  images: { name: string; mime: string; data: Uint8Array }[]
  /** Credentials of the run are already redacted. */
  texts: { name: string; text: string }[]
  /** Every attachment of the notice, described only; contents reach `images` and `texts` on channels that take them. */
  attachments: { name: string; kind: 'image' | 'text'; mime: string; bytes: number }[]
  time: string
  /** Console address of this notice in the notification center, for administrators. Missing on tests and account recipients. */
  path?: string
  /** A test send from the rules page. */
  test?: boolean
}

export type RenderSource = {
  id: string; kind: string; source: string; level: NoticeLevel
  kindTitle?: string; sourceLabel?: string
  title: string; body: string
  fields?: Record<string, string | number | boolean>
  sections?: ResultSection[]
  context: NoticeContext
  attachments?: readonly { name: string; kind: 'image' | 'text'; mime: string; bytes: number }[]
  time: string
}

export const truncatedSuffix = '…（内容过长，完整内容见 AUTO-MASC 通知中心）'

/** The「托管 · 账号」line closing a notice, or the queue it belongs to. */
export function contextLine(context: NoticeContext): string | undefined {
  const parts = [context.scriptName, context.accountName].filter(Boolean)
  if (parts.length) return parts.join(' · ')
  return context.queueName ? `队列：${context.queueName}` : undefined
}

export function cut(text: string, max: number | undefined, suffix = truncatedSuffix): string {
  if (!max || max <= 0 || text.length <= max) return text
  if (max <= suffix.length) return text.slice(0, max)
  return text.slice(0, max - suffix.length) + suffix
}

export function plainText(source: RenderSource): string {
  const context = contextLine(source.context)
  return [source.body, ...fieldLines(source.fields), ...sectionLines(source.sections), ...context ? [context] : []].filter(line => line !== '').join('\n')
}

const markdownFields = (source: RenderSource) => Object.entries(source.fields ?? {}).map(([key, value]) => `- ${key}：${value}`)
const markdownSections = (source: RenderSource) =>
  (source.sections ?? []).flatMap(({ title, rows }) => ['', `**${title}**`, ...rows.map(row => `- ${row.label}：${row.value}`)])

export function markdownText(source: RenderSource): string {
  const context = contextLine(source.context)
  const fields = markdownFields(source)
  const sections = markdownSections(source)
  return [source.body, ...fields.length ? ['', ...fields] : [], ...sections, ...context ? ['', `> ${context}`] : []].join('\n')
}

/** The title, text and Markdown of a notice, through the channel's template when it has one. A part that comes out empty keeps its default. */
function written(source: RenderSource, template: NoticeTemplate | undefined, markdown: boolean) {
  const text = plainText(source)
  const rich = markdown ? markdownText(source) : undefined
  if (!template) return { title: source.title, text, markdown: rich }
  const values = templateValues(source, text)
  const fill = (part: string | undefined, from: typeof values) => part && fillTemplate(part, from).trim()
  return {
    title: fill(template.title, values)?.replace(/\s*\n\s*/gu, ' ') || source.title,
    text: fill(template.body, values) || text,
    markdown: rich === undefined ? undefined : fill(template.body, templateValues(source, rich, {
      fields: markdownFields(source).join('\n'), sections: markdownSections(source).join('\n').trim() })) || rich,
  }
}

/** What one channel receives. Attachment contents reach only channels that declare `images` or `texts`. */
export function renderNotice(source: RenderSource, capabilities: ChannelCapabilities,
  files: Partial<Pick<OutgoingNotification, 'images' | 'texts'>> = {}, test = false, template?: NoticeTemplate): OutgoingNotification {
  const { title, text, markdown } = written(source, template, capabilities.format === 'markdown')
  return {
    id: source.id, kind: source.kind, source: source.source, level: source.level,
    kindTitle: source.kindTitle ?? source.kind, sourceLabel: source.sourceLabel ?? source.source,
    title: cut(title, capabilities.maxTitle, '…'), text: cut(text, capabilities.maxBody),
    ...markdown === undefined ? {} : { markdown: cut(markdown, capabilities.maxBody) },
    body: cut(source.body, capabilities.maxBody),
    ...source.fields ? { fields: source.fields } : {}, ...source.sections ? { sections: source.sections } : {},
    context: source.context, images: capabilities.images && files.images || [], texts: capabilities.texts && files.texts || [],
    attachments: (source.attachments ?? []).map(({ name, kind, mime, bytes }) => ({ name, kind, mime, bytes })), time: source.time, ...test ? { test: true } : {},
  }
}
