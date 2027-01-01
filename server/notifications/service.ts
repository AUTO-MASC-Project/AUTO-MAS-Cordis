import type { Context } from 'cordis'
import { randomUUID } from 'node:crypto'
import type { ChangeScope } from '../access.ts'
import { contractLimits, normalizeNotice } from '../adapter-contract.ts'
import type { Account, Script } from '../execution.ts'
import { isSealed, type FieldSecrets } from '../field-secrets.ts'
import type { DatabaseMirror, MasDatabase } from '../database.ts'
import { errorText, type SystemLogger } from '../logging.ts'
import type { Field } from '../ui.ts'
import { entryFailed, type Delivery, type InboxEntry, type NotificationInbox } from './inbox.ts'
import { renderNotice, type ChannelCapabilities, type OutgoingNotification, type RenderSource } from './render.ts'
import { accountDefault, channelRoute, routeNotice, rulesCollection, rulesId, type NotificationRules } from './rules.ts'
import type { NoticeTemplate } from './template.ts'
import { checkNoticeSpecs, hostRunKeys, isNoticeKey, noticeKind, parseNoticeKind, type NoticeContext, type NoticeInput, type NoticeSpec, type RunNotice } from './types.ts'

export type { ChannelCapabilities, OutgoingNotification } from './render.ts'
export type { NoticeAttachment, NoticeContext, NoticeInput, NoticeLevel, NoticeSpec, RunNotice } from './types.ts'

export type DeliveryOutcome = 'sent' | 'submitted' | 'skipped'

/** One recipient string the channel understands, used for account recipients, workflow nodes and test sends. */
export type ChannelRecipient = {
  label: string; hint?: string; placeholder?: string
  /** Sealed on accounts (docs/contracts/credentials.md) and never accepted from workflows. */
  secret?: boolean
  pattern?: string; patternHint?: string
  /** Option source name when the recipient is picked from a list, e.g. webhook targets. */
  source?: string
}

export interface NotificationChannel {
  id: string
  label: string
  capabilities: ChannelCapabilities
  recipient?: ChannelRecipient
  /** `false`: only sends to a named recipient or for a workflow. It has no column in the rules and takes no shared notices. */
  shared?: boolean
  /** Why the channel cannot send now (missing settings, wrong platform). Shown on the rules page; deliveries fail with it. */
  unavailable?(): string | undefined
  /** Without `recipient` the channel sends to its own configured destination. */
  send(message: OutgoingNotification, context: { signal: AbortSignal; recipient?: string }): Promise<DeliveryOutcome>
}

export type ChannelInfo = {
  id: string; label: string; capabilities: ChannelCapabilities; recipient?: ChannelRecipient; shared?: false; unavailable?: string
  /** The last delivery through this channel. */
  last?: { time: string; status: string; error?: string }
}
export type CatalogEntry = NoticeSpec & { kind: string; source: string; sourceLabel: string }

/** A notice of the source a catalog belongs to: `source` is filled in, `sections` are for host run results only. */
export type SourceNotice = Omit<NoticeInput, 'source' | 'sections'>
/** What `catalog()` hands back: the only way a plugin raises notices, bound to its own source and cataloged keys. */
export type NoticeEmitter = {
  /** Stores, routes and delivers. `deliver: false` stores it without pushing. Returns the inbox entry id. */
  emit(notice: SourceNotice, options?: { deliver?: boolean }): Promise<string>
}
/** The host's own access: any cataloged source, run results with sections, and direct sends for the workflow node. */
export type HostNotices = {
  emit(notice: NoticeInput, options?: { deliver?: boolean }): Promise<string>
  sendTo(channel: string, notice: NoticeInput, recipient?: string): Promise<DeliveryOutcome>
}

type ChannelEntry = { channel: NotificationChannel; stopped: AbortController; pending: Set<Promise<DeliveryOutcome>> }
type CatalogSource = { label: string; adapter: boolean; specs: Map<string, NoticeSpec> }
type LastDelivery = { id: string; time: string; status: string; error?: string }
type Recipient = { value?: string; error?: string }

const results = 'notification-channel-results'

declare module '../database.ts' {
  interface MasTables {
    'notification-rules': NotificationRules & { id: string }
    /** The last delivery outcome of each channel. */
    'notification-channel-results': LastDelivery
  }
}
const contextKeys: readonly (keyof NoticeContext)[] = ['adapter', 'runId', 'runName', 'scriptId', 'scriptName', 'accountId', 'accountName',
  'queueId', 'queueName', 'workflowId', 'workflowRunId']
const hostAccess = new WeakMap<NotificationService, HostNotices>()

/** The host's emitter. Not exported through the SDK: plugins raise notices through the emitter `catalog()` returns. */
export function hostNotices(service: NotificationService): HostNotices {
  const access = hostAccess.get(service)
  if (!access) throw new Error('通知中心不可用')
  return access
}
const timeoutMs = 30_000
const minuteMs = 60_000
const limitReached = `超过每分钟 ${contractLimits.freeformPerMinute} 条通用消息的上限，未推送`
const recipientMax = 300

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

export type NotificationServiceOptions = {
  /** Channel status rows, rules, 托管 and accounts. */
  database: MasDatabase
  inbox: NotificationInbox
  /** Reveals account recipients; without it secret recipients are not delivered. */
  secrets?: () => FieldSecrets | undefined
  changed?: (concerns?: ChangeScope) => void
  logger?: SystemLogger
}

/** The notification center (docs/contracts/notifications.md §2.8). */
export class NotificationService {
  private readonly entries = new Map<string, ChannelEntry>()
  private readonly sources = new Map<string, CatalogSource>()
  private readonly database: MasDatabase
  private readonly savedRules: DatabaseMirror<typeof rulesCollection>
  private readonly lastDeliveries: DatabaseMirror<typeof results>
  private readonly secrets: () => FieldSecrets | undefined
  private readonly changed: (concerns?: ChangeScope) => void
  private readonly watchers = new Set<() => void>()
  /** When each source pushed its recent freeform messages. Outlives the catalog, so reloading a plugin does not reset it. */
  private readonly pushes = new Map<string, number[]>()
  /** The last notice being stored per kind with a cooldown, so two equal notices at once cannot both miss each other. */
  private readonly cooling = new Map<string, Promise<unknown>>()
  readonly inbox: NotificationInbox
  private readonly logger?: SystemLogger

  /** Reads the rules and channel status into memory. Call `dispose` when the service stops. */
  static async create(options: NotificationServiceOptions) {
    const savedRules = await options.database.mirror(rulesCollection)
    try {
      return new NotificationService(options, savedRules, await options.database.mirror(results))
    } catch (error) {
      savedRules.dispose()
      throw error
    }
  }

  /** Prefer `NotificationService.create`. */
  constructor(options: NotificationServiceOptions, savedRules: DatabaseMirror<typeof rulesCollection>, lastDeliveries: DatabaseMirror<typeof results>) {
    this.database = options.database
    this.savedRules = savedRules
    this.lastDeliveries = lastDeliveries
    this.inbox = options.inbox
    this.secrets = options.secrets ?? (() => undefined)
    this.logger = options.logger
    this.changed = options.changed ?? (() => {})
    hostAccess.set(this, { emit: (notice, emitOptions) => this.emitNotice(notice, emitOptions, true),
      sendTo: (channel, notice, recipient) => this.sendNotice(channel, notice, recipient) })
  }

  dispose() {
    this.savedRules.dispose()
    this.lastDeliveries.dispose()
  }

  /**
   * Registers a channel in the plugin's scope. Returns a function that removes it earlier, for channels that follow the
   * plugin's own data, such as one per webhook target.
   */
  register(ctx: Context, channel: NotificationChannel) {
    if (typeof channel?.id !== 'string' || !channel.id || typeof channel.label !== 'string') throw new Error('通知渠道缺少 id 或名称')
    if (!channel.capabilities || !['text', 'markdown'].includes(channel.capabilities.format)) throw new Error(`通知渠道 ${channel.id} 未声明有效的 capabilities`)
    if (typeof channel.send !== 'function') throw new Error(`通知渠道 ${channel.id} 缺少 send`)
    return ctx.effect(() => {
      if (this.entries.has(channel.id)) throw new Error('该通知渠道已经注册')
      const entry: ChannelEntry = { channel, stopped: new AbortController(), pending: new Set() }
      this.entries.set(channel.id, entry)
      this.announce()
      return async () => {
        if (this.entries.get(channel.id) === entry) this.entries.delete(channel.id)
        entry.stopped.abort()
        this.announce()
        await Promise.allSettled(entry.pending)
      }
    })
  }

  /**
   * Notice kinds of a source that is not an adapter (adapters declare `AdapterSpec.notices`). Returns the emitter of this
   * source: it raises only the kinds cataloged here, and only while the catalog is registered. The host sets `adapter` for
   * `AdapterSpec.notices`: those kinds are offered on that adapter's forms only.
   */
  catalog(ctx: Context, source: string, specs: NoticeSpec[], options: { label?: string; adapter?: boolean } = {}): NoticeEmitter {
    if (!isNoticeKey(source)) throw new Error(`通知来源无效：${String(source)}`)
    checkNoticeSpecs(specs, source)
    const entry: CatalogSource = { label: options.label ?? source, adapter: options.adapter === true, specs: new Map(specs.map(spec => [spec.key, { ...spec }])) }
    ctx.effect(() => {
      if (this.sources.has(source)) throw new Error(`通知来源 ${source} 已经登记`)
      this.sources.set(source, entry)
      this.announce()
      return () => {
        if (this.sources.get(source) === entry) this.sources.delete(source)
        this.announce()
      }
    })
    return { emit: (notice, emitOptions) => {
      if (this.sources.get(source) !== entry) return Promise.reject(new Error(`通知来源 ${source} 已经停用`))
      return this.emitNotice({ ...notice, source }, emitOptions, false)
    } }
  }

  /** Runs the listener whenever a channel or a catalog appears or goes away. Returns a function that stops it. */
  watch(listener: () => void) {
    this.watchers.add(listener)
    return () => { this.watchers.delete(listener) }
  }

  private announce() {
    this.changed()
    for (const listener of [...this.watchers]) listener()
  }

  spec(kind: string): NoticeSpec | undefined {
    const parsed = parseNoticeKind(kind)
    return parsed && this.sources.get(parsed.source)?.specs.get(parsed.key)
  }

  kinds(): CatalogEntry[] {
    return [...this.sources].flatMap(([source, { label, specs }]) =>
      [...specs.values()].map(spec => ({ ...spec, kind: noticeKind(source, spec.key), source, sourceLabel: label })))
  }

  channels(): ChannelInfo[] {
    return [...this.entries.values()].map(({ channel }) => {
      const last = this.lastDeliveries.get(channel.id)
      return { id: channel.id, label: channel.label, capabilities: channel.capabilities, ...channel.recipient ? { recipient: channel.recipient } : {},
        ...channel.shared === false ? { shared: false as const } : {}, ...this.unavailable(channel) ? { unavailable: this.unavailable(channel) } : {},
        ...last ? { last: { time: last.time, status: last.status, ...last.error ? { error: last.error } : {} } } : {} }
    })
  }

  rules(): NotificationRules {
    const saved = this.savedRules.get(rulesId)
    return { kinds: saved?.kinds ?? {}, channels: saved?.channels ?? {}, cooldowns: saved?.cooldowns ?? {} }
  }

  async saveRules(rules: NotificationRules) {
    await this.database.put(rulesCollection, { id: rulesId, ...rules })
    this.changed()
  }

  /** The run-level kinds the account and 托管 forms offer for an adapter: its own, then the host's. */
  private runKinds(adapter: string) {
    const kinds = this.kinds()
    return [...kinds.filter(entry => entry.source === adapter), ...kinds.filter(entry => entry.source === 'host' && hostRunKeys.includes(entry.key))]
  }

  /** What the account form offers: the run-level kinds, then the freeform kinds of plugins that are not adapters. */
  private accountKinds(adapter: string) {
    return [...this.runKinds(adapter), ...this.kinds().filter(entry => entry.freeform && entry.source !== adapter && !this.sources.get(entry.source)?.adapter)]
  }

  /** Account form fields: enable switch, kinds, one recipient field per channel (key `notifyTo.<channel id>`). */
  accountFields(adapter: string): Field[] {
    const enabled = { key: 'notifyEnabled', equals: true }
    const kinds = this.accountKinds(adapter)
    const recipients = [...this.entries.values()].flatMap(({ channel }): Field[] => {
      const recipient = channel.recipient
      if (!recipient) return []
      const base = { key: `notifyTo.${channel.id}`, label: `${channel.label}：${recipient.label}`, visibleWhen: enabled, level: 2 as const,
        ...recipient.hint ? { hint: recipient.hint } : {} }
      if (recipient.secret) return [{ ...base, kind: 'password', maxLength: recipientMax }]
      // The source lists targets the host is configured with, which are not the account owner's to see.
      if (recipient.source) return [{ ...base, kind: 'select', source: recipient.source, level: 4 }]
      return [{ ...base, kind: 'text', maxLength: recipientMax, ...recipient.pattern ? { pattern: recipient.pattern } : {},
        ...recipient.patternHint ? { patternHint: recipient.patternHint } : {} }]
    })
    return [
      { key: 'notifyEnabled', label: '单独通知此账号', kind: 'boolean', default: false, level: 2,
        hint: '开启后，这个账号的通知会额外发给下面填写的接收方，不受共享渠道的开关和最低级别影响。' },
      { key: 'notifyKinds', label: '通知内容', kind: 'multiselect', allowCustom: true, visibleWhen: enabled, level: 2,
        options: kinds.map(entry => ({ label: entry.title, value: entry.kind, group: entry.sourceLabel, ...entry.description ? { description: entry.description } : {} })),
        default: kinds.filter(entry => accountDefault(entry)).map(entry => entry.kind), hint: '发给这个账号接收方的通知种类。通用消息默认不选；管理员在推送规则里关闭后，选了也不会发送。' },
      ...recipients,
    ]
  }

  /** 托管 form fields: one select per kind of this adapter and the run-level host kinds (key `notice.<kind>`). */
  scriptFields(adapter: string): Field[] {
    return this.runKinds(adapter).map(entry => ({ key: `notice.${entry.kind}`, label: entry.title, kind: 'select', default: 'follow', level: 3,
      options: [{ label: '跟随全局', value: 'follow' }, { label: '开启', value: 'on' }, { label: '关闭', value: 'off' }],
      hint: `${entry.sourceLabel}${entry.description ? ` · ${entry.description}` : ''}。关闭后只进通知中心，不推送到任何渠道。${entry.freeform ? '推送规则里关闭后，这里开启也不推送。' : ''}` }))
  }

  private unavailable(channel: NotificationChannel) {
    try { return channel.unavailable?.() || undefined }
    catch (error) { return deliveryError(error) }
  }

  private checkRecipient(channel: NotificationChannel, recipient: string) {
    const declared = channel.recipient
    if (!declared) throw new NotificationError('这个通知渠道不支持指定接收方')
    if (recipient.length > recipientMax) throw new NotificationError('接收方过长')
    if (declared.pattern && !matches(declared.pattern, recipient)) throw new NotificationError(declared.patternHint ?? `${declared.label}格式无效`)
  }

  /**
   * Checks a notice against the catalog and the limits of docs/contracts/notifications.md §2.2. Host notices may carry
   * `sections` and a body longer than the limit (run results and digests); plugin notices are held to every limit.
   */
  private prepare(input: NoticeInput, host: boolean): { kind: string; spec: NoticeSpec; notice: NoticeInput } {
    if (!input || typeof input !== 'object') throw new TypeError('通知必须是对象')
    if (!isNoticeKey(input.source) || !isNoticeKey(input.key)) throw new Error('通知来源或 key 无效')
    const kind = noticeKind(input.source, input.key)
    const spec = this.spec(kind)
    if (!spec) throw new Error(`通知种类未登记：${kind}`)
    const clean = normalizeNotice({ key: input.key, instance: input.instance, level: input.level, title: input.title, body: input.body,
      fields: input.fields, attachments: input.attachments } as RunNotice, { host })
    if (input.id !== undefined && (typeof input.id !== 'string' || !input.id || input.id.length > 400)) throw new TypeError('通知 id 无效')
    if (input.sections !== undefined && !host) throw new TypeError('只有运行结果可以带分节')
    let time: string | undefined
    if (input.time !== undefined) {
      const parsed = typeof input.time === 'string' ? Date.parse(input.time) : Number.NaN
      if (!Number.isFinite(parsed)) throw new TypeError('通知时间无效')
      time = new Date(parsed).toISOString()
    }
    const notice: NoticeInput = { ...clean, source: input.source, ...input.id ? { id: input.id } : {},
      ...input.sections?.length ? { sections: input.sections } : {}, context: noticeContext(input.context), ...time ? { time } : {} }
    return { kind, spec, notice }
  }

  private draft(notice: NoticeInput, kind: string, spec: NoticeSpec, deliveries: Delivery[]): Omit<InboxEntry, 'attachments'> {
    const context = { ...notice.context }
    const instance = notice.instance
    // Freeform messages of one run are different messages unless `instance` says otherwise.
    const id = notice.id ?? (context.runId && (instance || !spec.freeform) ? `${context.runId}:${kind}:${instance ?? ''}` : `${kind}:${randomUUID()}`)
    return { id, kind, source: notice.source, key: notice.key, ...instance ? { instance } : {}, ...spec.freeform ? { freeform: true } : {}, level: notice.level ?? spec.level,
      title: notice.title, body: notice.body, ...notice.fields ? { fields: notice.fields } : {},
      ...notice.sections?.length ? { sections: notice.sections } : {}, context, time: notice.time ?? new Date().toISOString(),
      read: false, failed: false, deliveries }
  }

  /** Takes one push of a source's freeform allowance. Returns how to give it back, or undefined when the minute is used up. */
  private takePush(source: string): (() => void) | undefined {
    const now = performance.now()
    const recent = (this.pushes.get(source) ?? []).filter(at => now - at < minuteMs)
    this.pushes.set(source, recent)
    if (recent.length >= contractLimits.freeformPerMinute) return undefined
    recent.push(now)
    return () => {
      const times = this.pushes.get(source) ?? []
      const at = times.indexOf(now)
      if (at >= 0) times.splice(at, 1)
    }
  }

  /** Runs `work` after the earlier notices of the same kind have been stored. */
  private afterKind<T>(kind: string, work: () => Promise<T>): Promise<T> {
    const next = (this.cooling.get(kind) ?? Promise.resolve()).then(work, work)
    const settled = next.catch(() => undefined)
    this.cooling.set(kind, settled)
    void settled.then(() => { if (this.cooling.get(kind) === settled) this.cooling.delete(kind) })
    return next
  }

  /** Marks the deliveries as skipped whose channel already pushed the same notice within the cooldown of its kind. */
  private async cool(draft: Omit<InboxEntry, 'attachments'>, minutes: number): Promise<Delivery[]> {
    const key = sameNotice(draft)
    const recent = await this.inbox.entries({ kind: draft.kind, from: new Date(Date.now() - minutes * minuteMs).toISOString() })
    const pushed = new Set(recent.filter(entry => entry.id !== draft.id && sameNotice(entry) === key).flatMap(entry => entry.deliveries)
      .filter(delivery => delivery.status === 'pending' || delivery.status === 'sent' || delivery.status === 'submitted')
      .map(delivery => `${delivery.route}:${delivery.channel}`))
    return draft.deliveries.map(delivery => pushed.has(`${delivery.route}:${delivery.channel}`)
      ? { ...delivery, status: 'skipped' as const, error: `冷却中：${minutes} 分钟内已推送过相同的通知` } : delivery)
  }

  /** Stores, routes and delivers. Unknown kinds are refused. `deliver: false` stores it without pushing. Returns the inbox entry id. */
  private async emitNotice(input: NoticeInput, options: { deliver?: boolean } = {}, host: boolean): Promise<string> {
    const { kind, spec, notice } = this.prepare(input, host)
    const level = notice.level ?? spec.level
    const context = notice.context ?? {}
    const script: Script | undefined = context.scriptId ? await this.database.get('scripts', context.scriptId) : undefined
    const account: Account | undefined = context.accountId ? await this.database.get('accounts', context.accountId) : undefined
    const rules = this.rules()
    const routes = options.deliver === false ? { shared: [], account: [] } : routeNotice({ kind, level, context }, {
      catalog: spec, rules, script, account,
      channels: [...this.entries.values()].map(({ channel }) => ({ id: channel.id, recipient: !!channel.recipient, shared: channel.shared !== false })) })
    const at = new Date().toISOString()
    const label = (id: string) => this.entries.get(id)?.channel.label ?? id
    const deliveries: Delivery[] = [
      ...routes.shared.map(channel => ({ channel, route: 'shared' as const, label: label(channel), status: 'pending' as const, attempts: 0, at })),
      ...routes.account.map(channel => ({ channel, route: 'account' as const, status: 'pending' as const, attempts: 0, at,
        label: `${account?.name ?? '账号'} · ${this.entries.get(channel)?.channel.recipient?.label ?? label(channel)}` })),
    ]
    const draft = this.draft(notice, kind, spec, deliveries)
    const cooldown = deliveries.length ? rules.cooldowns[kind] ?? 0 : 0
    const store = async () => {
      if (cooldown) draft.deliveries = await this.cool(draft, cooldown)
      // Only messages that would be pushed count. Over the limit the message is stored, with its deliveries marked as skipped.
      const pushing = spec.freeform && draft.deliveries.some(isPending)
      const release = pushing ? this.takePush(notice.source) : undefined
      if (pushing && !release) {
        draft.deliveries = draft.deliveries.map(delivery => isPending(delivery) ? { ...delivery, status: 'skipped' as const, error: limitReached } : delivery)
      }
      const stored = await this.inbox.insert(draft, notice.attachments).catch(error => {
        release?.()
        throw error
      })
      if (!stored) release?.()
      return stored
    }
    const entry = await (cooldown ? this.afterKind(kind, store) : store())
    if (!entry) return draft.id
    const { scriptId, accountId } = entry.context
    // Owners read the notices of their accounts; how they were delivered only matters to administrators.
    this.changed(accountId ? { level: 2, ...scriptId ? { scriptId } : {}, accountId } : undefined)
    const waiting = entry.deliveries.flatMap((delivery, index) => isPending(delivery) ? [index] : [])
    if (waiting.length) await this.deliverEntry(entry, waiting)
    return entry.id
  }

  /** One channel only, ignoring rules; recorded as a direct delivery. Secret recipients are refused. */
  private async sendNotice(id: string, input: NoticeInput, recipient?: string): Promise<DeliveryOutcome> {
    const { kind, spec, notice } = this.prepare(input, true)
    const target = this.entries.get(id)
    if (!target) throw new NotificationError('通知渠道未启用')
    const value = recipient?.trim() || undefined
    if (value) {
      if (target.channel.recipient?.secret) throw new NotificationError('这个通知渠道的接收方属于凭据，不能在工作流中填写')
      this.checkRecipient(target.channel, value)
    }
    const delivery: Delivery = { channel: id, route: 'direct', label: value ? `${target.channel.label} · ${value}` : target.channel.label,
      ...value ? { recipient: value } : {}, status: 'pending', attempts: 0, at: new Date().toISOString() }
    const entry = await this.inbox.insert(this.draft(notice, kind, spec, [delivery]), notice.attachments)
    if (!entry) throw new NotificationError('通知已经发送过')
    this.changed()
    const [result] = await this.deliverEntry(entry, [0])
    if (result.status === 'rejected') throw result.reason
    return result.value
  }

  /** A test send from the rules page. Not stored; `recipient` may be a secret one since nothing keeps it. */
  async test(id: string, recipient?: string): Promise<{ 状态: string }> {
    const entry = this.entries.get(id)
    if (!entry) throw new NotificationError('通知渠道未启用')
    const value = recipient?.trim() || undefined
    if (value) this.checkRecipient(entry.channel, value)
    const time = new Date().toISOString()
    const source: RenderSource = { id: `test:${randomUUID()}`, kind: 'host:test', kindTitle: '测试通知', source: 'host', sourceLabel: '宿主', level: 'info', title: 'MASuzuran 测试通知',
      body: '这是一条测试通知。收到它说明这个通知渠道可以正常发送。', context: {}, time }
    const result = await this.deliver(entry, renderNotice(source, entry.channel.capabilities, {}, true, this.template(entry.channel)), value)
    if (result === 'skipped') throw new NotificationError('没有可用的通知目标')
    return { 状态: result === 'sent' ? '已发送' : '已提交' }
  }

  /** The saved template of a channel. Channels outside the rules have none. */
  private template(channel: NotificationChannel): NoticeTemplate | undefined {
    return channel.shared === false ? undefined : channelRoute(this.rules(), channel.id).template
  }

  /** What a channel would send for a sample run result with this template. Nothing is stored or sent. */
  preview(id: string, template?: NoticeTemplate): { title: string; text: string; markdown?: string } {
    const entry = this.entries.get(id)
    if (!entry) throw new NotificationError('通知渠道未启用')
    const source: RenderSource = { id: 'preview', kind: 'host:run.finished', ...this.names('host:run.finished', 'host'), source: 'host', level: 'success',
      title: '示例任务 执行完成', body: '全部任务已完成。', fields: { 用时: '12 分钟', 完成任务: 3 },
      sections: [{ title: '掉落统计', rows: [{ label: '作战记录', value: 12 }] }],
      context: { scriptName: '示例托管', accountName: '示例账号', queueName: '示例队列' }, time: new Date().toISOString() }
    const { title, text, markdown } = renderNotice(source, entry.channel.capabilities, {}, false, template)
    return { title, text, ...markdown === undefined ? {} : { markdown } }
  }

  /** Display names of a kind and its source; the ids once their plugin is gone. */
  private names(kind: string, source: string) {
    return { kindTitle: this.spec(kind)?.title ?? kind, sourceLabel: this.sources.get(source)?.label ?? source }
  }

  /** Sends the failed deliveries of an entry again: `index` alone, or every failed one. */
  async retry(id: string, index?: number) {
    if (index !== undefined && !Number.isInteger(index)) throw new Error('投递序号无效')
    const stored = await this.inbox.get(id)
    if (stored?.freeform && this.rules().kinds[stored.kind] === false) throw new Error('这个插件的通用消息已在推送规则里关闭，不能重发')
    let found = false
    let indexes: number[] = []
    const now = new Date().toISOString()
    // Chosen under the entry lock, so two retries at once cannot both pick up the same failed delivery.
    const marked = await this.inbox.update(id, current => {
      found = true
      indexes = current.deliveries.flatMap((delivery, at) => delivery.status === 'failed' && (index === undefined || at === index) ? [at] : [])
      if (!indexes.length) return undefined
      return { ...current, deliveries: current.deliveries.map((delivery, at) =>
        indexes.includes(at) ? { ...dropError(delivery), status: 'pending' as const, at: now } : delivery) }
    })
    if (!found || !marked) throw new Error('通知不存在')
    if (!indexes.length) throw new Error('没有可重试的投递')
    this.changed()
    const outcomes = await this.deliverEntry(marked, indexes)
    return { retried: indexes.length, failed: outcomes.filter(outcome => outcome.status === 'rejected').length }
  }

  /** The current recipient of an account route. Never stored with the entry: it is read again for every attempt. */
  private async accountRecipient(entry: InboxEntry, channel: string): Promise<Recipient> {
    const accountId = entry.context.accountId
    const account: Account | undefined = accountId ? await this.database.get('accounts', accountId) : undefined
    const value = account?.notify?.to?.[channel]
    if (!account || !value) return { error: '账号未设置该渠道的接收方' }
    if (typeof value === 'string') return { value }
    if (!isSealed(value)) return { error: '账号的接收方无效' }
    const secrets = this.secrets()
    if (!secrets) return { error: '当前宿主无法解密接收方' }
    const revealed = await secrets.reveal(value, { kind: 'account', id: account.id }, `notifyTo.${channel}`).catch(() => undefined)
    return revealed ? { value: revealed } : { error: '无法解密账号的接收方，请重新填写' }
  }

  /** Delivers the given deliveries of a stored entry and writes each outcome back. */
  private async deliverEntry(entry: InboxEntry, indexes: number[]) {
    const stored = await this.inbox.attachments(entry.id)
    const files = {
      images: stored.filter(item => item.ref.kind === 'image').map(item => ({ name: item.ref.name, mime: item.ref.mime, data: new Uint8Array(item.data) })),
      texts: stored.filter(item => item.ref.kind === 'text').map(item => ({ name: item.ref.name, text: item.data.toString('utf8') })),
    }
    const source: RenderSource = { ...entry, ...this.names(entry.kind, entry.source) }
    return Promise.allSettled(indexes.map(async index => {
      const delivery = entry.deliveries[index]
      let outcome: DeliveryOutcome | undefined
      let error: string | undefined
      try {
        const target = this.entries.get(delivery.channel)
        if (!target) throw new NotificationError('通知渠道未启用')
        const recipient = delivery.route === 'account' ? await this.accountRecipient(entry, delivery.channel)
          : { value: delivery.route === 'direct' ? delivery.recipient : undefined }
        if (recipient.error) throw new NotificationError(recipient.error)
        // A workflow writes its own message, so templates leave direct sends alone. Account recipients cannot open the notification center.
        const message = renderNotice(source, target.channel.capabilities, files, false, delivery.route === 'direct' ? undefined : this.template(target.channel))
        if (delivery.route !== 'account') message.path = noticePath(entry.id)
        outcome = await this.deliver(target, message, recipient.value)
        return outcome
      } catch (failure) {
        error = deliveryError(failure)
        throw new NotificationError(error)
      } finally {
        await this.inbox.update(entry.id, current => {
          const deliveries = current.deliveries.map((item, at): Delivery => {
            if (at !== index) return item
            const next: Delivery = { ...dropError(item), status: outcome ?? 'failed', attempts: item.attempts + 1, at: new Date().toISOString() }
            return error ? { ...next, error } : next
          })
          return { ...current, deliveries, failed: entryFailed(deliveries) }
        }).catch(() => undefined)
        this.changed()
      }
    }))
  }

  /** The channel status is informational: a failed write does not change the delivery outcome. */
  private async recordDelivery(row: LastDelivery) {
    await this.database.put(results, row).catch(error => this.logger?.warn('无法保存通知渠道 %s 的状态：%s', row.id, errorText(error)))
  }

  private deliver(entry: ChannelEntry, message: OutgoingNotification, recipient?: string) {
    const { channel, stopped, pending } = entry
    const task = Promise.resolve().then(async (): Promise<DeliveryOutcome> => {
      try {
        stopped.signal.throwIfAborted()
        const unavailable = this.unavailable(channel)
        if (unavailable) throw new NotificationError(unavailable)
        // Once `send` resolves the message is out: its outcome is recorded even if the channel stops right after.
        const result = await channel.send(message, { signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(timeoutMs)]), ...recipient ? { recipient } : {} })
        if (result !== 'skipped') {
          this.logger?.debug('「%s」%s一条通知', channel.label, result === 'sent' ? '已发送' : '已提交')
          await this.recordDelivery({ id: channel.id, time: new Date().toISOString(), status: result === 'sent' ? '已发送' : '已提交' })
          this.changed()
        }
        return result
      } catch (error) {
        const message = stopped.signal.aborted ? '通知渠道已停用' : deliveryError(error)
        if (!stopped.signal.aborted) {
          this.logger?.warn('「%s」发送失败：%s', channel.label, message)
          await this.recordDelivery({ id: channel.id, time: new Date().toISOString(), status: '发送失败', error: message })
          this.changed()
        }
        throw new NotificationError(message)
      }
    })
    pending.add(task)
    void task.then(() => pending.delete(task), () => pending.delete(task))
    return task
  }
}

/** Known context keys with text values, each kept within 200 characters. */
function noticeContext(value: unknown): NoticeContext {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('通知上下文必须是对象')
  const context: NoticeContext = {}
  for (const key of contextKeys) {
    const item = (value as Record<string, unknown>)[key]
    if (item === undefined || item === null || item === '') continue
    if (typeof item !== 'string') throw new TypeError(`通知上下文 ${key} 必须是文本`)
    context[key] = item.slice(0, contractLimits.label)
  }
  return context
}

/** Matches the whole value, as form fields do. A broken pattern accepts everything rather than blocking sends. */
function matches(pattern: string, value: string) {
  try { return new RegExp(`^(?:${pattern})$`, 'u').test(value) } catch { return true }
}

const isPending = (delivery: Delivery) => delivery.status === 'pending'

/** Where the console shows one notice of the notification center. */
const noticePath = (id: string) => `/notification-center?id=${encodeURIComponent(id)}`

/**
 * What makes two notices of one kind the same for its cooldown: level, 托管, account and instance. The queue counts only
 * without a 托管, since one account may run in several queues. Freeform messages without an instance compare their text.
 */
function sameNotice({ level, instance, freeform, title, body, context }: Omit<InboxEntry, 'attachments'>) {
  return JSON.stringify([level, context.scriptId, context.accountId, context.scriptId ? undefined : context.queueId, instance, freeform && !instance ? [title, body] : undefined])
}

function dropError(delivery: Delivery): Delivery {
  const { error, ...rest } = delivery
  void error
  return rest
}
