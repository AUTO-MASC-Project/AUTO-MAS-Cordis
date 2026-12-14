import type { Context } from 'cordis'
import type { Store } from '../storage.ts'

export type NotificationType = 'task' | 'community'
export type Notification = {
  id: string
  type: NotificationType | 'test'
  title: string
  text: string
  failed?: boolean
  time: string
  payload?: unknown
  /**
   * Extra recipients chosen by whoever raised the notification, for example one account's own mailbox.
   * Each is delivered on top of the normal fan-out, only through channels marked `routable`, and ignores that channel's event filters.
   */
  routes?: Array<{ channel: string; target: string }>
  /** Limits the normal fan-out to these channel IDs. Event filters of the channels still apply. */
  channels?: string[]
}
export type DeliveryOutcome = 'sent' | 'submitted' | 'skipped'
export type NotificationChannel = {
  id: string
  label: string
  events: NotificationType[]
  failureOnly?: boolean
  /** The channel understands `target` as a recipient for real notifications, not just for tests. */
  routable?: boolean
  /** What `target` means for this channel, shown wherever someone picks a recipient: a mailbox, a group ID and so on. */
  target?: { label: string; placeholder?: string; required?: boolean }
  send(notification: Notification, signal: AbortSignal, target?: string): Promise<DeliveryOutcome>
}

type ChannelEntry = { channel: NotificationChannel; stopped: AbortController; pending: Set<Promise<DeliveryOutcome>> }
type Delivery = { id: string; time: string; status: string; error?: string }
const results = 'notification-channel-results'
const deliveryLimit = 1000

export class NotificationError extends Error {
  readonly safeMessage: string

  constructor(message: string) {
    super(message)
    this.safeMessage = message
  }
}

export function deliveryError(error: unknown): string {
  if (error instanceof Error && 'safeMessage' in error && typeof error.safeMessage === 'string') return error.safeMessage
  return '发送失败，请核对渠道配置和网络连接'
}

export class NotificationService {
  private readonly channels = new Map<string, ChannelEntry>()
  private readonly deliveries = new Map<string, Promise<DeliveryOutcome>>()
  private readonly store: Pick<Store, 'get' | 'put'>
  private readonly changed: () => void
  private readonly watchers = new Set<() => void>()

  constructor(store: Pick<Store, 'get' | 'put'>, changed: () => void = () => {}) {
    this.store = store
    this.changed = changed
  }

  register(ctx: Context, channel: NotificationChannel) {
    ctx.effect(() => {
      if (this.channels.has(channel.id)) throw new Error('该通知渠道已经注册')
      const entry: ChannelEntry = { channel, stopped: new AbortController(), pending: new Set() }
      this.channels.set(channel.id, entry)
      this.changed()
      this.announce()
      return async () => {
        if (this.channels.get(channel.id) === entry) this.channels.delete(channel.id)
        entry.stopped.abort()
        this.changed()
        this.announce()
        await Promise.allSettled(entry.pending)
      }
    })
  }

  status(id: string) {
    return this.store.get<Delivery>(results, id)
  }

  list() {
    return [...this.channels.values()].map(({ channel }) => ({ ...this.status(channel.id), id: channel.id, name: channel.label }))
  }

  /** The channels someone can address directly, with what each one calls its recipient. */
  targets() {
    return [...this.channels.values()].map(({ channel }) => ({ id: channel.id, name: channel.label,
      ...(channel.routable ? { target: channel.target ?? { label: '发送目标' } } : {}) }))
  }

  /** Runs the listener whenever a channel appears or goes away. Returns a function that stops it. */
  watch(listener: () => void) {
    this.watchers.add(listener)
    return () => { this.watchers.delete(listener) }
  }

  private announce() {
    for (const listener of [...this.watchers]) listener()
  }

  /** Sends through one channel only, whatever events that channel subscribes to. `target` reaches channels that are `routable`. */
  async sendTo(id: string, notification: Notification, target?: string): Promise<DeliveryOutcome> {
    const entry = this.channels.get(id)
    if (!entry) throw new NotificationError('通知渠道未启用')
    if (target && !entry.channel.routable) throw new NotificationError('这个通知渠道不支持指定发送目标')
    return this.deliver(entry, notification, target || undefined)
  }

  async dispatch(notification: Notification) {
    const pending = [...this.channels.values()].flatMap(entry => {
      if (notification.type === 'test' || !entry.channel.events.includes(notification.type)
        || (entry.channel.failureOnly && !notification.failed)
        || (notification.channels?.length && !notification.channels.includes(entry.channel.id))) return []
      const key = `${notification.type}:${notification.id}:${entry.channel.id}`
      const previous = this.deliveries.get(key)
      if (previous) return [previous]
      const promise = this.deliver(entry, notification)
      this.deliveries.set(key, promise)
      if (this.deliveries.size > deliveryLimit) this.deliveries.delete(this.deliveries.keys().next().value!)
      return [promise]
    })
    const routed = (notification.routes ?? []).flatMap(({ channel, target }) => {
      const entry = this.channels.get(channel)
      if (!entry?.channel.routable || !target || notification.type === 'test') return []
      const key = `${notification.type}:${notification.id}:${channel}:${target}`
      const previous = this.deliveries.get(key)
      if (previous) return [previous]
      const promise = this.deliver(entry, notification, target)
      this.deliveries.set(key, promise)
      return [promise]
    })
    await Promise.allSettled([...pending, ...routed])
  }

  async test(id: string, target?: string) {
    const entry = this.channels.get(id)
    if (!entry) throw new NotificationError('通知渠道未启用')
    const result = await this.deliver(entry, { id: `test:${Date.now()}`, type: 'test', title: 'AUTO-MASC 测试通知',
      text: '这是一条测试通知。', time: new Date().toISOString(), payload: { type: 'notification.test' } }, target)
    if (result === 'skipped') throw new NotificationError('没有可用的通知目标')
    return { 状态: result === 'sent' ? '已发送' : '已提交' }
  }

  private deliver(entry: ChannelEntry, notification: Notification, target?: string) {
    const { channel, stopped, pending } = entry
    const task = Promise.resolve().then(async (): Promise<DeliveryOutcome> => {
      try {
        stopped.signal.throwIfAborted()
        const result = await channel.send(notification, AbortSignal.any([stopped.signal, AbortSignal.timeout(30_000)]), target)
        if (!stopped.signal.aborted && result !== 'skipped') {
          this.store.put<Delivery>(results, { id: channel.id, time: new Date().toISOString(), status: result === 'sent' ? '已发送' : '已提交' })
          this.changed()
        }
        return result
      } catch (error) {
        if (stopped.signal.aborted) return 'skipped'
        const message = deliveryError(error)
        this.store.put<Delivery>(results, { id: channel.id, time: new Date().toISOString(), status: '发送失败', error: message })
        this.changed()
        throw new NotificationError(message)
      }
    })
    pending.add(task)
    void task.then(() => pending.delete(task), () => pending.delete(task))
    return task
  }
}

declare module 'cordis' {
  interface Events {
    'mas/community-signed'(notification: Readonly<Notification>): void
  }
}
