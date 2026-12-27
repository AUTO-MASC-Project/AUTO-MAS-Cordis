import type { Input } from '../ui.ts'
import { inboxLimit, type InboxFilter } from './inbox.ts'
import { isNoticeLevel, type NoticeLevel } from './types.ts'
import { Schema } from '../schema.ts'

/** Request parameters shared by the notification center and「我的通知」(docs/contracts/notifications.md §2.5). */

export function optionalText(input: Input, key: string, max = 200) {
  const value = input[key]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || value.length > max) throw new Error(`${key} 无效`)
  return value.trim() || undefined
}

function optionalTime(input: Input, key: string) {
  const value = optionalText(input, key, 40)
  if (value === undefined) return undefined
  const time = Date.parse(value)
  if (!Number.isFinite(time)) throw new Error('时间格式无效')
  return new Date(time).toISOString()
}

/** What `listFilter` and `readChange` read, for the descriptions of the operations. */
export const listParams = Schema.object({
  levels: Schema.array(Schema.union(['info', 'success', 'warning', 'error'])).description('级别'), source: Schema.string().description('来源'), kind: Schema.string().description('类型'),
  scriptId: Schema.string().description('托管 ID'), accountId: Schema.string().description('账号 ID'), unread: Schema.boolean().description('只看未读'), failed: Schema.boolean().description('只看投递失败'),
  from: Schema.string().description('开始时间，ISO 格式'), before: Schema.string().description('结束时间，ISO 格式'), text: Schema.string().description('搜索文字'),
  offset: Schema.natural().default(0).description('跳过条数'), limit: Schema.natural().min(1).max(inboxLimit).default(50).description('返回条数'),
})
export const readParams = Schema.object({ read: Schema.boolean().required().description('true 已读，false 未读'), ids: Schema.array(Schema.string()).description('通知 ID'), all: Schema.boolean().description('全部通知') })

export function listFilter(input: Input): InboxFilter {
  const levels = input.levels
  if (levels !== undefined && (!Array.isArray(levels) || !levels.every(isNoticeLevel))) throw new Error('级别筛选无效')
  const offset = input.offset ?? 0, limit = input.limit ?? 50
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
    || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > inboxLimit) throw new Error('分页参数无效')
  return { ...levels?.length ? { levels: levels as NoticeLevel[] } : {}, source: optionalText(input, 'source'), kind: optionalText(input, 'kind'),
    scriptId: optionalText(input, 'scriptId'), accountId: optionalText(input, 'accountId'), unread: input.unread === true, failed: input.failed === true,
    from: optionalTime(input, 'from'), before: optionalTime(input, 'before'), text: optionalText(input, 'text'), offset, limit }
}

export function requiredId(input: Input, key = 'id') {
  const value = optionalText(input, key, 400)
  if (!value) throw new Error('请指定通知')
  return value
}

export function readChange(input: Input): { ids?: string[]; all: boolean; read: boolean } {
  if (typeof input.read !== 'boolean') throw new Error('请指定已读状态')
  const ids = input.ids
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > 1000 || !ids.every(id => typeof id === 'string'))) throw new Error('通知列表无效')
  return { ...ids ? { ids: ids as string[] } : {}, all: input.all === true, read: input.read }
}
