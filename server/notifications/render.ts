import { fieldLines, sectionLines } from '../adapter-contract.ts'
import type { ResultSection } from '../run-lifecycle.ts'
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
  title: string; text: string; markdown?: string
  fields?: Record<string, string | number | boolean>
  sections?: ResultSection[]
  context: NoticeContext
  images: { name: string; mime: string; data: Uint8Array }[]
  /** Credentials of the run are already redacted. */
  texts: { name: string; text: string }[]
  /** Every attachment of the notice, described only; contents reach `images` and `texts` on channels that take them. */
  attachments: { name: string; kind: 'image' | 'text'; mime: string; bytes: number }[]
  time: string
  /** A test send from the rules page. */
  test?: boolean
}

export type RenderSource = {
  id: string; kind: string; source: string; level: NoticeLevel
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

export function markdownText(source: RenderSource): string {
  const context = contextLine(source.context)
  const fields = Object.entries(source.fields ?? {}).map(([key, value]) => `- ${key}：${value}`)
  const sections = (source.sections ?? []).flatMap(({ title, rows }) => ['', `**${title}**`, ...rows.map(row => `- ${row.label}：${row.value}`)])
  return [source.body, ...fields.length ? ['', ...fields] : [], ...sections, ...context ? ['', `> ${context}`] : []].join('\n')
}

/** What one channel receives. Attachment contents reach only channels that declare `images` or `texts`. */
export function renderNotice(source: RenderSource, capabilities: ChannelCapabilities,
  files: Partial<Pick<OutgoingNotification, 'images' | 'texts'>> = {}, test = false): OutgoingNotification {
  const title = cut(source.title, capabilities.maxTitle, '…')
  return {
    id: source.id, kind: source.kind, source: source.source, level: source.level, title,
    text: cut(plainText(source), capabilities.maxBody),
    ...capabilities.format === 'markdown' ? { markdown: cut(markdownText(source), capabilities.maxBody) } : {},
    ...source.fields ? { fields: source.fields } : {}, ...source.sections ? { sections: source.sections } : {},
    context: source.context, images: capabilities.images && files.images || [], texts: capabilities.texts && files.texts || [],
    attachments: (source.attachments ?? []).map(({ name, kind, mime, bytes }) => ({ name, kind, mime, bytes })), time: source.time, ...test ? { test: true } : {},
  }
}
