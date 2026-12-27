import type { Context } from 'cordis'
import type { AccessPrincipal, AccessService } from '../access.ts'
import type { MasDatabase } from '../database.ts'
import { DownloadFile, pageGrantId, type Handler, type Page, type UiRegistry } from '../ui.ts'
import { listFilter, listParams, readChange, readParams, requiredId } from './inbox-input.ts'
import { summarize, type InboxEntry, type NotificationInbox } from './inbox.ts'
import type { NotificationService } from './service.ts'
import { textParams } from '../operations.ts'

/**
 * 「我的通知」(docs/contracts/notifications.md §2.5.1): the notices of the game accounts the caller may open, read from the
 * same inbox as the notification center but through queries of its own.
 */

const pageId = 'my-notifications'
const rule = { level: 2, routeId: pageGrantId(pageId) } as const
const guarded = <T extends object>(handlers: T) => Object.fromEntries(Object.keys(handlers).map(id => [id, rule]))

export function myNotices(ctx: Context, registry: UiRegistry, options: { inbox: NotificationInbox; service: NotificationService; database: MasDatabase }) {
  const { inbox, service, database } = options
  const access = () => ctx.get('mas.access') as AccessService | undefined

  /** Game accounts the caller may open right now, with the 托管 they belong to. */
  async function scope(actor?: AccessPrincipal) {
    const current = access()
    const accounts = new Map<string, string>()
    if (!current || !actor) return accounts
    for (const { id, scriptId } of await database.list('accounts')) {
      if (current.allows(actor, { ...rule, scriptId, accountId: id })) accounts.set(id, scriptId)
    }
    return accounts
  }

  const accountOf = (entry: InboxEntry) => entry.context.accountId

  /** The caller's view of an entry: shared channels, failure reasons and other readers belong to the notification center. */
  function view(entry: InboxEntry, actor: AccessPrincipal, scriptId: string): InboxEntry {
    const { readBy, freeform: _freeform, ...rest } = entry
    const { adapter, runId, runName, scriptName, accountId, accountName } = entry.context
    const openRun = runId && access()?.allows(actor, { level: 2, routeId: pageGrantId('history'), scriptId, accountId })
    return { ...rest, failed: false, read: !!actor.userId && !!readBy?.includes(actor.userId),
      context: { scriptId, accountId, ...adapter ? { adapter } : {}, ...scriptName ? { scriptName } : {}, ...accountName ? { accountName } : {},
        ...openRun ? { runId, ...runName ? { runName } : {} } : {} },
      deliveries: entry.deliveries.filter(delivery => delivery.route === 'account')
        .map(({ channel, route, label, status, attempts, at }) => ({ channel, route, label, status, attempts, at })) }
  }

  /** Entries in the caller's scope. Access is checked again after reading, since it may have been taken away meanwhile. */
  async function entries(actor: AccessPrincipal | undefined, filter: ReturnType<typeof listFilter> = {}) {
    const accounts = await scope(actor)
    if (!actor || !accounts.size) return []
    const { unread, failed: _failed, ...rest } = filter
    const rows = await inbox.entries({ ...rest, accounts: [...accounts.keys()] })
    return rows.flatMap(entry => {
      const accountId = accountOf(entry)
      const scriptId = accountId && accounts.get(accountId)
      if (!scriptId || !access()?.allows(actor, { ...rule, scriptId, accountId })) return []
      const shown = view(entry, actor, scriptId)
      return unread && shown.read ? [] : [shown]
    })
  }

  async function find(id: string, actor?: AccessPrincipal) {
    const entry = await inbox.get(id)
    const accountId = entry && accountOf(entry)
    if (!entry || !accountId || !actor) return undefined
    const account = await database.get('accounts', accountId)
    if (!account || !access()?.allows(actor, { ...rule, scriptId: account.scriptId, accountId })) return undefined
    return view(entry, actor, account.scriptId)
  }

  const page: Page = { id: pageId, path: `/${pageId}`, view: 'builtin:notifications', layout: 'full', title: '我的通知', icon: 'notifications', level: 2,
    description: '查看自己账号的通知。',
    // Whoever may open the notification center sees the same notices there; others stay here.
    open: () => '/notification-center', components: [] }

  const queries: Record<string, Handler> = {
    'my-notifications.list': async (input, actor) => {
      const { offset = 0, limit = 50, ...filter } = listFilter(input)
      const rows = await entries(actor, filter)
      return { items: rows.slice(offset, offset + limit).map(summarize), hasMore: rows.length > offset + limit }
    },
    'my-notifications.get': async (input, actor) => {
      const entry = await find(requiredId(input), actor)
      if (!entry) throw new Error('通知不存在')
      return { ...entry, deliveries: entry.deliveries.map((delivery, index) => ({ ...delivery, index })),
        attachments: await inbox.describeAttachments(entry, 'my-notification-attachment') }
    },
    'my-notifications.unread': async (_input, actor) => ({ unread: (await entries(actor, { unread: true })).length }),
    'my-notifications.filters': async (_input, actor) => {
      const seen = await inbox.filters([...(await scope(actor)).keys()])
      const catalog = service.kinds()
      return { sources: seen.sources.map(id => ({ id, label: catalog.find(entry => entry.source === id)?.sourceLabel ?? id })),
        kinds: seen.kinds.map(kind => ({ kind, title: catalog.find(entry => entry.kind === kind)?.title ?? kind })),
        scripts: seen.scripts, accounts: seen.accounts }
    },
  }
  const actions: Record<string, Handler> = {
    'my-notifications.read': async (input, actor) => {
      const { ids, all, read } = readChange(input)
      const reader = actor?.userId
      if (!reader) throw new Error('当前登录方式没有自己的已读记录')
      const wanted = new Set(ids)
      const targets = (await entries(actor)).filter(entry => entry.read !== read && (all || wanted.has(entry.id)))
      let changed = 0
      for (const { id } of targets) if (await inbox.markReadBy(id, reader, read)) changed++
      return { changed }
    },
  }
  registry.scope(ctx, page, queries, actions, { page: rule, queries: guarded(queries), actions: guarded(actions), operations: {
    'my-notifications.list': { name: '查询我的通知', params: listParams, output: '通知摘要和是否还有更多' },
    'my-notifications.get': { name: '读取我的通知', params: textParams({ id: '通知 ID' }) },
    'my-notifications.unread': { name: '查看我的未读通知数' },
    'my-notifications.filters': { name: '列出我的通知可用的筛选' },
    'my-notifications.read': { name: '标记我的通知', params: readParams },
  } })

  registry.download(ctx, 'my-notification-attachment', async (params, actor) => {
    const id = params.get('id'), attachment = params.get('attachment')
    const entry = id && attachment ? await find(id, actor) : undefined
    const ref = entry?.attachments?.find(item => item.id === attachment)
    return ref && new DownloadFile(inbox.attachmentPath(entry!.id, ref.id), ref.name)
  }, rule, { name: '下载通知附件', params: textParams({ id: '通知 ID', attachment: '附件 ID' }), output: '附件文件' })
}
