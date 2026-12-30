import type { Context } from 'cordis'
import { definePlugin, type Feature } from '../features.ts'
import { network, type NetworkClient } from '../network.ts'
import type { Schema } from '../schema.ts'
import type { SettingsService } from '../settings.ts'
import { NotificationError, type ChannelRecipient, type DeliveryOutcome, type NotificationService } from './service.ts'
import type { ChannelCapabilities, OutgoingNotification } from './render.ts'

/** Helpers for notification channel plugins (docs/contracts/notifications.md §2.8), entry `@auto-mas/plugin-sdk/server/notifications/channel`. */

/**
 * A plugin with exactly one channel. It registers the channel, turns `available(config)` into `unavailable()` and places the
 * plugin configuration in the settings「通知」section. Test sends happen on the rules page.
 */
export function channelFeature<C extends Schema<any, any>>(options: {
  id: string
  name: string
  description: string
  config: C
  prepare?(ctx: Context, config: ReturnType<C>): void
  /** Why the channel cannot send with this configuration, or nothing when it can. */
  available?(config: ReturnType<C>): string | undefined
  capabilities: ChannelCapabilities
  recipient?: ChannelRecipient
  send(config: ReturnType<C>, message: OutgoingNotification, context: { signal: AbortSignal; recipient?: string; network: NetworkClient }): Promise<DeliveryOutcome>
}): Feature {
  const { id, name, description, config } = options
  return { id, name, description, component: definePlugin({ Config: config, inject: ['mas.notifications', 'mas.network'], apply(ctx: Context, current: ReturnType<C>) {
    const notifications = ctx.get('mas.notifications') as NotificationService
    const client = network(ctx)
    options.prepare?.(ctx, current)
    const unavailable = options.available?.(current)
    notifications.register(ctx, { id, label: name, capabilities: options.capabilities, ...options.recipient ? { recipient: options.recipient } : {},
      unavailable: () => unavailable, send: (message, context) => options.send(current, message, { ...context, network: client }) })
  }, want: {
    'mas.settings': scope => {
      const settings = scope.get('mas.settings') as SettingsService
      settings.section(scope, 'notifications', { title: '通知', order: 10, components: [{ type: 'plugin-config', title: name, fixed: { id } }] })
    },
  } }) }
}

/** Splits text into parts of at most `limit` characters, breaking at newlines first and inside a line only when it is too long. */
export function splitText(text: string, limit: number): string[] {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer')
  if (text.length <= limit) return [text]
  const parts: string[] = []
  let current = ''
  for (const line of text.split('\n')) {
    const candidate = current ? `${current}\n${line}` : line
    if (candidate.length <= limit) {
      current = candidate
      continue
    }
    if (current) parts.push(current)
    let rest = line
    while (rest.length > limit) {
      // Never between the two halves of a surrogate pair (emoji, rare CJK).
      const high = rest.charCodeAt(limit - 1)
      const at = limit > 1 && high >= 0xd800 && high <= 0xdbff ? limit - 1 : limit
      parts.push(rest.slice(0, at))
      rest = rest.slice(at)
    }
    current = rest
  }
  if (current || !parts.length) parts.push(current)
  return parts
}

export function httpAddress(value: string, message = '请配置有效的 HTTP(S) 服务地址') {
  const url = URL.parse(value)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new NotificationError(message)
  return url
}

/** `request` 是要用的 fetch，渠道传 `send` 上下文的 `network.fetch`。 */
export async function postJson(request: typeof fetch, address: URL | string, payload: unknown, signal: AbortSignal, headers: Record<string, string> = {}) {
  let response: Response
  try {
    response = await request(address, { method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload) })
  } catch { throw new NotificationError('连接通知服务失败或超时') }
  if (!response.ok) {
    await response.body?.cancel()
    throw new NotificationHttpError(response.status)
  }
  return response
}

export class NotificationHttpError extends NotificationError {
  readonly status: number

  constructor(status: number) {
    super(`通知服务返回 HTTP ${status}`)
    this.status = status
  }
}

export async function notificationJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new NotificationError('通知服务返回空响应')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > 256 * 1024) {
        await reader.cancel()
        throw new NotificationError('通知服务返回的数据过大')
      }
      chunks.push(chunk.value)
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
  } catch (error) {
    if (error instanceof NotificationError) throw error
    throw new NotificationError('通知服务返回无效响应')
  } finally { reader.releaseLock() }
}

export function jsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
