import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseQuery, MasDatabase } from '../database.ts'
import { Schema } from '../schema.ts'
import type { ResultSection } from '../run-lifecycle.ts'
import type { NoticeAttachment, NoticeContext, NoticeLevel } from './types.ts'

/** The notification inbox (docs/contracts/notifications.md §2.5): every notice is stored here before it is delivered. */

export type DeliveryStatus = 'pending' | 'sent' | 'submitted' | 'skipped' | 'failed'
export type Delivery = {
  channel: string
  /** Shared fan-out, an account's own recipient, or a recipient named by a workflow. */
  route: 'shared' | 'account' | 'direct'
  /** Shown to users. Account routes show the field label, never the revealed value. */
  label: string
  /** Direct routes only: the non-secret recipient typed into the workflow, kept for retries. */
  recipient?: string
  status: DeliveryStatus
  error?: string
  attempts: number
  at: string
}
export type AttachmentRef = { id: string; kind: 'image' | 'text'; name: string; mime: string; bytes: number }
export type InboxEntry = {
  id: string
  kind: string; source: string; key: string; instance?: string
  /** Raised under the source's freeform kind. Kept so a retry obeys the switch even while the plugin is disabled. */
  freeform?: boolean
  level: NoticeLevel
  title: string; body: string
  fields?: Record<string, string | number | boolean>
  sections?: ResultSection[]
  attachments?: AttachmentRef[]
  context: NoticeContext
  time: string
  /** Read in the notification center, shared by every administrator. */
  read: boolean
  /** Login accounts that read it on「我的通知」(§2.5.1), independent of `read`. */
  readBy?: string[]
  /** Set while any delivery has failed; cleared once a retry succeeds. */
  failed: boolean
  deliveries: Delivery[]
}

/** The stored row: context ids are copied to the top level so they can be queried. */
type StoredEntry = InboxEntry & { scriptId?: string; accountId?: string }

declare module '../database.ts' {
  interface MasTables { 'notification-inbox': StoredEntry }
}

/** Checks the fields the inbox queries by. */
const storedEntrySchema = Schema.object({
  time: Schema.string(), level: Schema.string(), kind: Schema.string(), source: Schema.string(),
  read: Schema.boolean(), failed: Schema.boolean(), scriptId: Schema.string(), accountId: Schema.string(),
})

export type InboxFilter = {
  levels?: NoticeLevel[]; source?: string; kind?: string; scriptId?: string; accountId?: string
  unread?: boolean; failed?: boolean; from?: string; before?: string; text?: string
  offset?: number; limit?: number
  /** Keeps only notices of these game accounts. */
  accounts?: string[]
}
export type InboxSummary = Omit<InboxEntry, 'sections' | 'deliveries' | 'body' | 'fields' | 'readBy'> & {
  /** The start of the body. */
  excerpt: string
  deliveries: Record<DeliveryStatus, number>
}

export const inboxCollection = 'notification-inbox'
export const inboxLimit = 200
const pendingInterrupted = '发送中断'

const mimeOf = (attachment: NoticeAttachment) => attachment.kind === 'image' ? attachment.mime : 'text/plain; charset=utf-8'

export function entryFailed(deliveries: readonly Delivery[]) {
  return deliveries.some(delivery => delivery.status === 'failed')
}

function stored(entry: InboxEntry): StoredEntry {
  const { scriptId, accountId } = entry.context
  return { ...entry, ...scriptId ? { scriptId } : {}, ...accountId ? { accountId } : {} }
}

function entry(row: StoredEntry): InboxEntry {
  const { scriptId, accountId, ...rest } = row
  void [scriptId, accountId]
  return rest
}

/** An entry as a list shows it: without the parts only the details need. */
export function summarize(value: InboxEntry): InboxSummary {
  const { sections: _sections, deliveries, body: stored, fields: _fields, readBy: _readBy, ...rest } = value
  const body = String(stored ?? '')
  const counts: Record<DeliveryStatus, number> = { pending: 0, sent: 0, submitted: 0, skipped: 0, failed: 0 }
  for (const delivery of deliveries ?? []) counts[delivery.status]++
  return { ...rest, excerpt: body.length > 200 ? `${body.slice(0, 200)}…` : body, deliveries: counts }
}

export class NotificationInbox {
  private readonly database: MasDatabase
  private readonly directory: string
  private readonly locks = new Map<string, Promise<unknown>>()

  /** `directory` is `<dataDir>/notifications`. */
  constructor(database: MasDatabase, directory: string) {
    this.database = database
    this.directory = directory
  }

  /** Registers the inbox model. Resolves to a function that removes the declaration. */
  define(): Promise<() => void> {
    return this.database.registerModel(inboxCollection, { label: '通知', schema: storedEntrySchema })
  }

  /** Entry ids hold ':' and other characters that are not valid in file names, so their folder is named by a hash. */
  folder(id: string) {
    return join(this.directory, createHash('sha256').update(id).digest('hex').slice(0, 32))
  }

  attachmentPath(id: string, attachment: string) {
    if (!/^[\w-]{1,64}$/u.test(attachment)) throw new Error('附件不存在')
    return join(this.folder(id), attachment)
  }

  /** Runs `work` after every earlier change of the same entry, so concurrent write-backs do not overwrite each other. */
  private serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve()
    const next = previous.then(work, work)
    const settled = next.catch(() => undefined)
    this.locks.set(id, settled)
    void settled.then(() => { if (this.locks.get(id) === settled) this.locks.delete(id) })
    return next
  }

  /**
   * Marks deliveries left `pending` by a previous process as failed, so they can be retried. Only those started before
   * `before` (the time this process began) are touched: later ones are being sent right now.
   */
  async recover(before: string) {
    const left = (delivery: Delivery) => delivery.status === 'pending' && delivery.at < before
    const rows = await this.database.list(inboxCollection)
    for (const row of rows) {
      if (!row.deliveries?.some(left)) continue
      await this.serial(row.id, async () => {
        const current = await this.database.get(inboxCollection, row.id)
        if (!current) return
        const deliveries = current.deliveries.map(delivery => left(delivery) ? { ...delivery, status: 'failed' as const, error: pendingInterrupted } : delivery)
        await this.database.put(inboxCollection, { ...current, deliveries, failed: entryFailed(deliveries) })
      })
    }
  }

  /** Stores an entry and its attachment files. Returns false, writing nothing, when the id already exists. */
  insert(value: Omit<InboxEntry, 'attachments'>, attachments: readonly NoticeAttachment[] = []): Promise<InboxEntry | undefined> {
    return this.serial(value.id, async () => {
      if (await this.database.get(inboxCollection, value.id)) return undefined
      const refs: AttachmentRef[] = []
      if (attachments.length) {
        const folder = this.folder(value.id)
        await mkdir(folder, { recursive: true })
        for (const attachment of attachments) {
          const id = randomUUID().replaceAll('-', '').slice(0, 16)
          const data = attachment.kind === 'image' ? attachment.data : Buffer.from(attachment.text, 'utf8')
          await writeFile(join(folder, id), data)
          refs.push({ id, kind: attachment.kind, name: attachment.name, mime: mimeOf(attachment), bytes: data.byteLength })
        }
      }
      const row: InboxEntry = { ...value, ...refs.length ? { attachments: refs } : {}, failed: entryFailed(value.deliveries) }
      await this.database.put(inboxCollection, stored(row))
      return row
    })
  }

  async get(id: string): Promise<InboxEntry | undefined> {
    const row = await this.database.get(inboxCollection, id)
    return row && entry(row)
  }

  /** Changes one entry under its lock. `change` returns the new entry, or undefined to leave it as it is. */
  update(id: string, change: (current: InboxEntry) => InboxEntry | undefined | Promise<InboxEntry | undefined>): Promise<InboxEntry | undefined> {
    return this.serial(id, async () => {
      const row = await this.database.get(inboxCollection, id)
      if (!row) return undefined
      const next = await change(entry(row))
      if (!next) return entry(row)
      const result = { ...next, failed: entryFailed(next.deliveries) }
      await this.database.put(inboxCollection, stored(result))
      return result
    })
  }

  async attachments(id: string): Promise<{ ref: AttachmentRef; data: Buffer }[]> {
    const row = await this.get(id)
    const result: { ref: AttachmentRef; data: Buffer }[] = []
    for (const ref of row?.attachments ?? []) {
      const data = await readFile(this.attachmentPath(id, ref.id)).catch(() => undefined)
      if (data) result.push({ ref, data })
    }
    return result
  }

  private where(filter: InboxFilter): DatabaseQuery<StoredEntry>['where'] {
    const where: NonNullable<DatabaseQuery<StoredEntry>['where']> = {}
    if (filter.levels?.length) where.level = { in: filter.levels }
    for (const key of ['source', 'kind', 'scriptId', 'accountId'] as const) if (filter[key]) where[key] = filter[key]
    if (filter.accounts) {
      where.accountId = { in: filter.accountId ? filter.accounts.filter(id => id === filter.accountId) : filter.accounts }
    }
    if (filter.unread) where.read = false
    if (filter.failed) where.failed = true
    if (filter.from || filter.before) where.time = { ...filter.from ? { gte: filter.from } : {}, ...filter.before ? { lt: filter.before } : {} }
    return where
  }

  /** Every matching entry, newest first. `text` matches the title and the body. */
  async entries(filter: InboxFilter = {}): Promise<InboxEntry[]> {
    const needle = filter.text?.trim().toLowerCase()
    let rows = await this.database.list(inboxCollection, { where: this.where(filter), orderBy: { time: 'desc' } })
    if (needle) rows = rows.filter(row => String(row.title ?? '').toLowerCase().includes(needle) || String(row.body ?? '').toLowerCase().includes(needle))
    return rows.map(entry)
  }

  /** One page of `entries`. */
  async list(filter: InboxFilter = {}): Promise<{ items: InboxSummary[]; hasMore: boolean }> {
    const offset = filter.offset ?? 0
    const limit = Math.min(filter.limit ?? 50, inboxLimit)
    const rows = await this.entries(filter)
    return { hasMore: rows.length > offset + limit, items: rows.slice(offset, offset + limit).map(summarize) }
  }

  /** The attachments of an entry for its details, each with the address of the named download. */
  async describeAttachments(value: InboxEntry, download: string) {
    const files = await this.attachments(value.id)
    return (value.attachments ?? []).map(ref => ({ ...ref,
      href: `/api/ui/v1/download/${download}?id=${encodeURIComponent(value.id)}&attachment=${encodeURIComponent(ref.id)}`,
      ...ref.kind === 'text' ? { text: files.find(file => file.ref.id === ref.id)?.data.toString('utf8') ?? '' } : {} }))
  }

  async counts() {
    const rows = await this.database.list(inboxCollection, { fields: ['read', 'failed'] })
    return { unread: rows.filter(row => !row.read).length, failed: rows.filter(row => row.failed).length }
  }

  /** Sources, kinds, 托管 and accounts that occur in the inbox, with the latest names seen. `within` limits it to those accounts. */
  async filters(within?: string[]) {
    const rows = await this.database.list(inboxCollection, { ...within ? { where: { accountId: { in: within } } } : {}, fields: ['source', 'kind', 'context'], orderBy: { time: 'desc' } })
    const sources = new Set<string>(), kinds = new Set<string>()
    const scripts = new Map<string, string>(), accounts = new Map<string, { name: string; scriptId?: string }>()
    for (const row of rows) {
      sources.add(row.source)
      kinds.add(row.kind)
      const context = row.context ?? {}
      if (context.scriptId && !scripts.has(context.scriptId)) scripts.set(context.scriptId, context.scriptName ?? context.scriptId)
      if (context.accountId && !accounts.has(context.accountId)) accounts.set(context.accountId, { name: context.accountName ?? context.accountId, scriptId: context.scriptId })
    }
    return { sources: [...sources], kinds: [...kinds], scripts: [...scripts].map(([id, name]) => ({ id, name })),
      accounts: [...accounts].map(([id, value]) => ({ id, ...value })) }
  }

  async markRead(target: { ids?: string[]; all?: boolean }, read: boolean) {
    const ids = target.all
      ? (await this.database.list(inboxCollection, { where: { read: !read }, fields: ['read'] })).map(row => row.id)
      : target.ids ?? []
    let changed = 0
    for (const id of ids) {
      await this.update(id, current => {
        if (current.read === read) return undefined
        changed++
        return { ...current, read }
      })
    }
    return changed
  }

  /** Marks one entry for one login account. Resolves to whether that changed anything. */
  async markReadBy(id: string, userId: string, read: boolean) {
    let changed = false
    await this.update(id, ({ readBy = [], ...current }) => {
      if (readBy.includes(userId) === read) return undefined
      changed = true
      const readers = read ? [...readBy, userId] : readBy.filter(reader => reader !== userId)
      return { ...current, ...readers.length ? { readBy: readers } : {} }
    })
    return changed
  }

  remove(id: string) {
    return this.serial(id, async () => {
      if (!await this.database.get(inboxCollection, id)) return false
      await this.database.remove(inboxCollection, id)
      await rm(this.folder(id), { recursive: true, force: true })
      return true
    })
  }

  async clear(scope: 'read' | 'all') {
    const rows = await this.database.list(inboxCollection, { ...scope === 'read' ? { where: { read: true } } : {}, fields: ['read'] })
    let removed = 0
    for (const row of rows) if (await this.remove(row.id)) removed++
    return removed
  }
}
