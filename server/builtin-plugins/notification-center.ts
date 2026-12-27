import type { Context } from 'cordis'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Run } from '../execution.ts'
import type { FieldSecrets } from '../field-secrets.ts'
import { database as databaseOf, definePlugin, owned, ui, type Feature, type FeatureRuntime } from '../features.ts'
import type { MasDatabase } from '../database.ts'
import { runEventNotice, runNotice, queueNotice, scriptFailureNotice } from '../notifications/digest.ts'
import { listFilter, optionalText, readChange, requiredId } from '../notifications/inbox-input.ts'
import { NotificationInbox } from '../notifications/inbox.ts'
import { myNotices } from '../notifications/my-notices.ts'
import { cooldownMax, defaultRoute, type ChannelRoute, type NotificationRules } from '../notifications/rules.ts'
import { NotificationService, hostNotices } from '../notifications/service.ts'
import { checkTemplate, templateLimits, templatePlaceholders } from '../notifications/template.ts'
import { isNoticeLevel, parseNoticeKind, type NoticeInput, type NoticeLevel, type NoticeSpec } from '../notifications/types.ts'
import { contractLimits } from '../adapter-contract.ts'
import { Schema } from '../schema.ts'
import type { SettingsService } from '../settings.ts'
import { DownloadFile, type Component, type Page } from '../ui.ts'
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

/** apply 建好、交给接线函数的部分。 */
type Center = { database: MasDatabase; inbox: NotificationInbox; service: NotificationService; host: ReturnType<typeof hostNotices> }

const admin = { level: 4 } as const
const tabs = [{ id: 'inbox', label: '收件箱', href: '/notification-center' }, { id: 'rules', label: '推送规则', href: '/notification-center/rules' }]
const rulesPath = '/notification-center/rules'

function checkRoute(value: unknown, channel: string): ChannelRoute {
  const route = value as Partial<ChannelRoute> | undefined
  if (!route || typeof route !== 'object') throw new Error(`渠道 ${channel} 的规则无效`)
  if (typeof route.enabled !== 'boolean' || !isNoticeLevel(route.minLevel) || typeof route.queueDigest !== 'boolean') throw new Error(`渠道 ${channel} 的规则无效`)
  const overrides: Record<string, 'always' | 'never'> = {}
  for (const [kind, mode] of Object.entries(route.overrides ?? {})) {
    if (!parseNoticeKind(kind) || (mode !== 'always' && mode !== 'never')) throw new Error(`渠道 ${channel} 的种类规则无效`)
    overrides[kind] = mode
  }
  const template = checkTemplate(route.template)
  return { enabled: route.enabled, minLevel: route.minLevel, overrides, queueDigest: route.queueDigest, ...template ? { template } : {} }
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
  const cooldowns: Record<string, number> = {}
  for (const [kind, minutes] of Object.entries(rules.cooldowns ?? {})) {
    if (!parseNoticeKind(kind) || !Number.isInteger(minutes) || minutes < 0 || minutes > cooldownMax) throw new Error(`冷却时间必须是 0 到 ${cooldownMax} 分钟的整数`)
    if (minutes) cooldowns[kind] = minutes
  }
  return { kinds, channels, cooldowns }
}

const words = (value: unknown, fallback: string) => typeof value === 'string' ? value || fallback
  : value === undefined || value === null ? fallback : JSON.stringify(value, null, 2)

export default function createFeature({ publish, dataDir }: FeatureRuntime): Feature {
  return { id: 'notification-center', name: '通知中心', description: '收件箱、推送规则，以及把通知分发到各渠道',
    component: definePlugin({
      inject: ['mas.database'], provide: ['mas.notifications'], async apply(ctx: Context) {
        const database = databaseOf(ctx)
        const inbox = new NotificationInbox(database, join(dataDir, 'notifications'))
        await owned(ctx, () => inbox.define(), undefine => undefine())
        const logger = ctx.logger('notification-center')
        const warn = (error: unknown) => logger.warn(error)
        const service = await owned(ctx, () => NotificationService.create({ database, inbox, changed: publish,
          secrets: () => ctx.get('mas.field-secrets') as FieldSecrets | undefined }), opened => opened.dispose())
        ctx.provide('mas.notifications', service)
        service.catalog(ctx, 'host', hostKinds, { label: '宿主' })
        const host = hostNotices(service)
        // Only deliveries started before this point belong to an earlier process; later ones are in flight now.
        void inbox.recover(new Date().toISOString()).then(() => publish(), warn)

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

        return { database, inbox, service, host }
      },
      want: {
        'mas.field-secrets': true,
        'mas.access': true,
        // The node exists while both this plugin and the workflow plugin are enabled.
        'mas.workflow-nodes': (scope, { service, host }: Center) => {
          const registry = workflowNodes(scope)
          // The channel list on the block follows the channels that are enabled right now.
          scope.effect(() => service.watch(() => registry.refresh()))
          scope.effect(() => registry.registerNode({
            id: 'notification-center:send', name: '发送通知', category: '通知',
            description: '经选定的通知渠道发送一条通知，不受推送规则影响。哪些级别会真正发出，由工作流插件的设置决定；被拦下时这一步记为失败，后面的积木照常执行。',
            fields: Schema.object({ level: Schema.union([
              Schema.const('info').description('信息'), Schema.const('success').description('成功'),
              Schema.const('warning').description('警告'), Schema.const('error').description('错误'),
            ]).default('info').description('级别') }),
            variants: { key: 'channel', label: '渠道', list: () => service.channels().map(channel => ({
              value: channel.id, label: channel.label,
              // Only a recipient that is not a credential may be written into a workflow.
              fields: channel.recipient && !channel.recipient.secret
                ? Schema.object({ target: Schema.string().default('').description(channel.recipient.label) }) : undefined,
            })) },
            inputs: [{ key: 'title', label: '标题' }, { key: 'text', label: '正文' }],
            output: { label: '是否送达' },
            async run({ config, inputs, context }) {
              const { channel, target, level } = config as { channel: string; target?: string; level: NoticeLevel }
              // Not sent and not an inbox entry either. The step shows as failed, the thread goes on.
              if (!registry.allowsNotice(level)) return { output: false, error: '工作流设置不允许发送这个级别的通知，可在工作流插件的配置里调整。' }
              const notice: NoticeInput = { id: `workflow:${context.runId}:${randomUUID().slice(0, 8)}`, source: 'host', key: 'workflow', level,
                title: (words(inputs.title, '').trim() || '工作流通知').slice(0, contractLimits.noticeTitle), body: words(inputs.text, '').slice(0, contractLimits.noticeBody),
                context: { workflowId: context.workflowId, workflowRunId: context.runId } }
              const outcome = await host.sendTo(channel, notice, typeof target === 'string' ? target : undefined)
              return { output: outcome !== 'skipped' }
            },
          }))
        },

        'mas.ui': (scope, { database, inbox, service }: Center) => {
          const registry = ui(scope)
          // Channels that only serve named recipients have no rules.
          const sharedChannels = () => service.channels().filter(channel => channel.shared !== false)
          const page: Page = { id: 'notification-inbox', path: '/notification-center', view: 'builtin:notifications', layout: 'full', title: '通知中心',
            icon: 'notifications', description: '所有通知都先存进收件箱，再按推送规则发到各渠道。', tabs, activeTab: 'inbox', components: [] }
          registry.scope(scope, page, {
            'notification-center.list': input => inbox.list(listFilter(input)),
            'notification-center.get': async input => {
              const entry = await inbox.get(requiredId(input))
              if (!entry) throw new Error('通知不存在')
              const { readBy: _readBy, ...shown } = entry
              const labels = new Map(service.channels().map(channel => [channel.id, channel.label]))
              return { ...shown, deliveries: entry.deliveries.map((delivery, index) => ({ ...delivery, index, channelLabel: labels.get(delivery.channel) ?? delivery.channel })),
                attachments: await inbox.describeAttachments(entry, 'notification-attachment') }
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
              const channels = sharedChannels()
              return { rules, kinds, channels, defaultRoute, cooldownMax, template: { limits: templateLimits, placeholders: templatePlaceholders },
                stale: { kinds: [...new Set([...Object.keys(rules.kinds), ...Object.keys(rules.cooldowns)])].filter(kind => !kinds.some(entry => entry.kind === kind)),
                  channels: Object.keys(rules.channels).filter(id => !channels.some(channel => channel.id === id)) } }
            },
            'notification-center.rules.preview': input => {
              const channel = optionalText(input, 'channel', 100)
              if (!channel) throw new Error('请选择通知渠道')
              return service.preview(channel, checkTemplate(input.template))
            },
          }, {
            'notification-center.read': input => {
              const { read, ...target } = readChange(input)
              return inbox.markRead(target, read).then(changed => ({ changed }))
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
              const channels = new Set(sharedChannels().map(channel => channel.id))
              await service.saveRules({
                kinds: { ...Object.fromEntries(Object.entries(current.kinds).filter(([kind]) => !kinds.has(kind))), ...next.kinds },
                channels: { ...Object.fromEntries(Object.entries(current.channels).filter(([id]) => !channels.has(id))), ...next.channels },
                cooldowns: { ...Object.fromEntries(Object.entries(current.cooldowns).filter(([kind]) => !kinds.has(kind))), ...next.cooldowns },
              })
              return service.rules()
            },
            'notification-center.rules.prune': async () => {
              const current = service.rules()
              const kinds = new Set(service.kinds().map(entry => entry.kind))
              const channels = new Set(sharedChannels().map(channel => channel.id))
              await service.saveRules({
                kinds: Object.fromEntries(Object.entries(current.kinds).filter(([kind]) => kinds.has(kind))),
                cooldowns: Object.fromEntries(Object.entries(current.cooldowns).filter(([kind]) => kinds.has(kind))),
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
          }, admin)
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
          myNotices(scope, registry, { inbox, service, database })
          const components: Component[] = [{ type: 'choices', title: '通知中心', items: [
            { label: '通知中心', description: '查看全部通知和逐渠道的投递结果，重发失败的通知。', href: '/notification-center' },
            { label: '推送规则', description: '选择每种通知推送到哪些渠道、最低级别，以及测试渠道。', href: rulesPath },
          ] }]
          registry.panel(scope, 'notification-center', components)
          scope.inject(['mas.settings'], nested => {
            const settings = nested.get('mas.settings') as SettingsService
            settings.section(nested, 'notifications', { title: '通知', pluginId: 'notification-center', components })
          })
        },
        'mas.settings': true,
      },
    }) }
}
