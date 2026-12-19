import type { Context } from 'cordis'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Run } from '../execution.ts'
import type { FieldSecrets } from '../field-secrets.ts'
import { database as databaseOf, ui, type Feature, type FeatureRuntime } from '../features.ts'
import { runEventNotice, runNotice, queueNotice, scriptFailureNotice } from '../notifications/digest.ts'
import { NotificationInbox, inboxLimit, type InboxFilter } from '../notifications/inbox.ts'
import { defaultRoute, type ChannelRoute, type NotificationRules } from '../notifications/rules.ts'
import { NotificationService, hostNotices } from '../notifications/service.ts'
import { isNoticeLevel, parseNoticeKind, type NoticeInput, type NoticeLevel, type NoticeSpec } from '../notifications/types.ts'
import { contractLimits } from '../adapter-contract.ts'
import { Schema } from '../schema.ts'
import type { SettingsService } from '../settings.ts'
import { DownloadFile, type Component, type Input, type Page } from '../ui.ts'
import { workflowNodes } from '../workflow-nodes.ts'

/** Kinds the host raises itself (docs/contracts/notifications.md §2.4). */
const hostKinds: NoticeSpec[] = [
  { key: 'run.finished', title: '运行结束', level: 'success', description: '每次运行结束时的结果，级别随结果变化', account: true },
  { key: 'queue.finished', title: '队列结束汇总', level: 'success', description: '队列中每个账号的完成情况' },
  { key: 'queue.script-failed', title: '队列前后脚本失败', level: 'error' },
  { key: 'user-script', title: '账号前后脚本失败', level: 'error' },
  { key: 'managed-files-restore', title: '脚本配置未能还原', level: 'error' },
  { key: 'workflow', title: '工作流通知', level: 'info', description: '工作流「发送通知」积木发出的通知' },
]

const admin = { capability: 'system.manage' } as const
const tabs = [{ id: 'inbox', label: '收件箱', href: '/notification-center' }, { id: 'rules', label: '推送规则', href: '/notification-center/rules' }]
const rulesPath = '/notification-center/rules'

function optionalText(input: Input, key: string, max = 200) {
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

function listFilter(input: Input): InboxFilter {
  const levels = input.levels
  if (levels !== undefined && (!Array.isArray(levels) || !levels.every(isNoticeLevel))) throw new Error('级别筛选无效')
  const offset = input.offset ?? 0, limit = input.limit ?? 50
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
    || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > inboxLimit) throw new Error('分页参数无效')
  return { ...levels?.length ? { levels: levels as NoticeLevel[] } : {}, source: optionalText(input, 'source'), kind: optionalText(input, 'kind'),
    scriptId: optionalText(input, 'scriptId'), accountId: optionalText(input, 'accountId'), unread: input.unread === true, failed: input.failed === true,
    from: optionalTime(input, 'from'), before: optionalTime(input, 'before'), text: optionalText(input, 'text'), offset, limit }
}

function requiredId(input: Input, key = 'id') {
  const value = optionalText(input, key, 400)
  if (!value) throw new Error('请指定通知')
  return value
}

function checkRoute(value: unknown, channel: string): ChannelRoute {
  const route = value as Partial<ChannelRoute> | undefined
  if (!route || typeof route !== 'object') throw new Error(`渠道 ${channel} 的规则无效`)
  if (typeof route.enabled !== 'boolean' || !isNoticeLevel(route.minLevel) || typeof route.queueDigest !== 'boolean') throw new Error(`渠道 ${channel} 的规则无效`)
  const overrides: Record<string, 'always' | 'never'> = {}
  for (const [kind, mode] of Object.entries(route.overrides ?? {})) {
    if (!parseNoticeKind(kind) || (mode !== 'always' && mode !== 'never')) throw new Error(`渠道 ${channel} 的种类规则无效`)
    overrides[kind] = mode
  }
  return { enabled: route.enabled, minLevel: route.minLevel, overrides, queueDigest: route.queueDigest }
}

function checkRules(value: unknown): NotificationRules {
  const rules = value as Partial<NotificationRules> | undefined
  if (!rules || typeof rules !== 'object' || !rules.kinds || typeof rules.kinds !== 'object' || !rules.channels || typeof rules.channels !== 'object') {
    throw new Error('推送规则无效')
  }
  const kinds: Record<string, boolean> = {}
  for (const [kind, enabled] of Object.entries(rules.kinds)) {
    if (!parseNoticeKind(kind) || typeof enabled !== 'boolean') throw new Error('种类开关无效')
    kinds[kind] = enabled
  }
  const channels: Record<string, ChannelRoute> = {}
  for (const [channel, route] of Object.entries(rules.channels)) {
    if (!/^[\w.-]{1,100}$/u.test(channel)) throw new Error('渠道无效')
    channels[channel] = checkRoute(route, channel)
  }
  return { kinds, channels }
}

const words = (value: unknown, fallback: string) => typeof value === 'string' ? value || fallback
  : value === undefined || value === null ? fallback : JSON.stringify(value, null, 2)

export default function createFeature({ publish, dataDir }: FeatureRuntime): Feature {
  return { id: 'notification-center', name: '通知中心', description: '收件箱、推送规则，以及把通知分发到各渠道',
    optionalServices: ['mas.ui', 'mas.settings', 'mas.workflow-nodes'], component: {
      inject: ['mas.database'], provide: ['mas.notifications'], async apply(ctx: Context) {
        const database = databaseOf(ctx)
        const inbox = new NotificationInbox(database, join(dataDir, 'notifications'))
        const undefine = await inbox.define()
        ctx.effect(() => undefine)
        const logger = ctx.logger('notification-center')
        const warn = (error: unknown) => logger.warn(error)
        const service = await NotificationService.create({ database, inbox, changed: publish, secrets: () => ctx.get('mas.field-secrets') as FieldSecrets | undefined })
        ctx.effect(() => () => service.dispose())
        ctx.provide('mas.notifications', service)
        service.catalog(ctx, 'host', hostKinds, { label: '宿主' })
        const host = hostNotices(service)
        // Only deliveries started before this point belong to an earlier process; later ones are in flight now.
        void inbox.recover(new Date().toISOString()).then(publish, warn)

        const scriptOf = async (id: string | undefined) => id ? await database.get('scripts', id) : undefined
        const accountOf = async (id: string | undefined) => id ? await database.get('accounts', id) : undefined
        const queueName = async (id: string | undefined) => id ? (await database.get('queues', id))?.name : undefined
        ctx.on('mas/run-finished', (run: Run) => {
          void (async () => host.emit(runNotice(run, await scriptOf(run.scriptId), await accountOf(run.accountId), await queueName(run.queueId)),
            { deliver: run.result?.notify !== 'suppress' }))().catch(warn)
        })
        ctx.on('mas/run-notice', event => {
          void (async () => host.emit(runEventNotice(event, await scriptOf(event.scriptId), await accountOf(event.accountId))))().catch(warn)
        })
        ctx.on('mas/queue-finished', event => { void host.emit(queueNotice(event)).catch(warn) })
        ctx.on('mas/queue-script-failed', event => { void host.emit(scriptFailureNotice(event)).catch(warn) })

        // Optional: the node exists while both this plugin and the scheduler are enabled.
        ctx.inject(['mas.workflow-nodes'], scope => {
          const registry = workflowNodes(scope)
          // The channel list on the block follows the channels that are enabled right now.
          scope.effect(() => service.watch(() => registry.refresh()))
          scope.effect(() => registry.registerNode({
            id: 'notification-center:send', name: '发送通知', category: '通知', description: '经选定的通知渠道发送一条通知，不受推送规则影响。',
            variants: { key: 'channel', label: '渠道', list: () => service.channels().map(channel => ({
              value: channel.id, label: channel.label,
              // Only a recipient that is not a credential may be written into a workflow.
              fields: channel.recipient && !channel.recipient.secret
                ? Schema.object({ target: Schema.string().default('').description(channel.recipient.label) }) : undefined,
            })) },
            inputs: [{ key: 'title', label: '标题' }, { key: 'text', label: '正文' }],
            output: { label: '是否送达' },
            async run({ config, inputs, context }) {
              const { channel, target } = config as { channel: string; target?: string }
              const notice: NoticeInput = { id: `workflow:${context.runId}:${randomUUID().slice(0, 8)}`, source: 'host', key: 'workflow',
                title: (words(inputs.title, '').trim() || '工作流通知').slice(0, contractLimits.noticeTitle), body: words(inputs.text, '').slice(0, contractLimits.noticeBody),
                context: { workflowId: context.workflowId, workflowRunId: context.runId } }
              const outcome = await host.sendTo(channel, notice, typeof target === 'string' ? target : undefined)
              return { output: outcome !== 'skipped' }
            },
          }))
        })

        ctx.inject(['mas.ui'], scope => {
          const registry = ui(scope)
          const attachmentHref = (id: string, attachment: string) =>
            `/api/ui/v1/download/notification-attachment?id=${encodeURIComponent(id)}&attachment=${encodeURIComponent(attachment)}`
          const page: Page = { id: 'notification-inbox', path: '/notification-center', view: 'builtin:notifications', layout: 'full', title: '通知中心',
            icon: 'notifications', description: '所有通知都先存进收件箱，再按推送规则发到各渠道。', tabs, activeTab: 'inbox', components: [] }
          registry.scope(scope, page, {
            'notification-center.list': input => inbox.list(listFilter(input)),
            'notification-center.get': async input => {
              const entry = await inbox.get(requiredId(input))
              if (!entry) throw new Error('通知不存在')
              const files = await inbox.attachments(entry.id)
              const labels = new Map(service.channels().map(channel => [channel.id, channel.label]))
              return { ...entry, deliveries: entry.deliveries.map((delivery, index) => ({ ...delivery, index, channelLabel: labels.get(delivery.channel) ?? delivery.channel })),
                attachments: (entry.attachments ?? []).map(ref => ({ ...ref, href: attachmentHref(entry.id, ref.id),
                  ...ref.kind === 'text' ? { text: files.find(file => file.ref.id === ref.id)?.data.toString('utf8') ?? '' } : {} })) }
            },
            'notification-center.unread': () => inbox.counts(),
            'notification-center.filters': async () => {
              const seen = await inbox.filters()
              const catalog = service.kinds()
              const labels = new Map(catalog.map(entry => [entry.source, entry.sourceLabel]))
              const kinds = new Map(catalog.map(entry => [entry.kind, entry.title]))
              return { sources: [...new Set([...seen.sources, ...labels.keys()])].map(id => ({ id, label: labels.get(id) ?? id })),
                kinds: [...new Set([...seen.kinds, ...kinds.keys()])].map(kind => ({ kind, title: kinds.get(kind) ?? kind })),
                scripts: seen.scripts, accounts: seen.accounts }
            },
            'notification-center.rules': () => {
              const rules = service.rules()
              const kinds = service.kinds()
              const channels = service.channels()
              return { rules, kinds, channels, defaultRoute,
                stale: { kinds: Object.keys(rules.kinds).filter(kind => !kinds.some(entry => entry.kind === kind)),
                  channels: Object.keys(rules.channels).filter(id => !channels.some(channel => channel.id === id)) } }
            },
          }, {
            'notification-center.read': input => {
              if (typeof input.read !== 'boolean') throw new Error('请指定已读状态')
              const ids = input.ids
              if (ids !== undefined && (!Array.isArray(ids) || ids.length > 1000 || !ids.every(id => typeof id === 'string'))) throw new Error('通知列表无效')
              return inbox.markRead({ ids: ids as string[] | undefined, all: input.all === true }, input.read).then(changed => ({ changed }))
            },
            'notification-center.remove': async input => ({ removed: await inbox.remove(requiredId(input)) }),
            'notification-center.clear': async input => {
              if (input.confirmed !== true) throw new Error('请确认清空通知')
              if (input.scope !== 'read' && input.scope !== 'all') throw new Error('请选择清空范围')
              return { removed: await inbox.clear(input.scope) }
            },
            'notification-center.retry': input => {
              const index = input.index
              if (index !== undefined && (typeof index !== 'number' || !Number.isInteger(index) || index < 0)) throw new Error('投递序号无效')
              return service.retry(requiredId(input), index as number | undefined)
            },
            'notification-center.rules.save': async input => {
              const next = checkRules(input.rules)
              const current = service.rules()
              // Keys of kinds and channels that are gone stay until the user prunes them: their plugin may only be disabled.
              const kinds = new Set(service.kinds().map(entry => entry.kind))
              const channels = new Set(service.channels().map(channel => channel.id))
              await service.saveRules({
                kinds: { ...Object.fromEntries(Object.entries(current.kinds).filter(([kind]) => !kinds.has(kind))), ...next.kinds },
                channels: { ...Object.fromEntries(Object.entries(current.channels).filter(([id]) => !channels.has(id))), ...next.channels },
              })
              return service.rules()
            },
            'notification-center.rules.prune': async () => {
              const current = service.rules()
              const kinds = new Set(service.kinds().map(entry => entry.kind))
              const channels = new Set(service.channels().map(channel => channel.id))
              await service.saveRules({
                kinds: Object.fromEntries(Object.entries(current.kinds).filter(([kind]) => kinds.has(kind))),
                channels: Object.fromEntries(Object.entries(current.channels).filter(([id]) => channels.has(id)).map(([id, route]) => [id,
                  { ...route, overrides: Object.fromEntries(Object.entries(route.overrides).filter(([kind]) => kinds.has(kind))) }])),
              })
              return service.rules()
            },
            'notification-center.test': input => {
              const channel = optionalText(input, 'channel', 100)
              if (!channel) throw new Error('请选择通知渠道')
              return service.test(channel, optionalText(input, 'recipient', 300))
            },
          }, { page: admin, capability: admin.capability })
          registry.pageRoutes(scope, path => path !== rulesPath ? undefined : {
            id: 'notification-rules', path, view: 'builtin:notification-rules', layout: 'full', nav: false, title: '通知中心', icon: 'notifications',
            description: '选择每种通知推送到哪些渠道。', tabs, activeTab: 'rules', components: [],
          }, { match: () => admin })
          registry.download(scope, 'notification-attachment', async params => {
            const id = params.get('id'), attachment = params.get('attachment')
            if (!id || !attachment) return undefined
            const ref = (await inbox.get(id))?.attachments?.find(item => item.id === attachment)
            return ref && new DownloadFile(inbox.attachmentPath(id, ref.id), ref.name)
          }, admin)
          const components: Component[] = [{ type: 'choices', title: '通知中心', items: [
            { label: '通知中心', description: '查看全部通知和逐渠道的投递结果，重发失败的通知。', href: '/notification-center' },
            { label: '推送规则', description: '选择每种通知推送到哪些渠道、最低级别，以及测试渠道。', href: rulesPath },
          ] }]
          registry.panel(scope, 'notification-center', components)
          scope.inject(['mas.settings'], nested => {
            const settings = nested.get('mas.settings') as SettingsService
            settings.section(nested, 'notifications', { title: '通知', pluginId: 'notification-center', components })
          })
        })
      },
    } }
}
