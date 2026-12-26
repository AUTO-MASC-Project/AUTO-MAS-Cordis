import type { Input } from '../ui.ts'
import { inboxLimit, type InboxFilter } from './inbox.ts'
import { isNoticeLevel, type NoticeLevel } from './types.ts'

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
