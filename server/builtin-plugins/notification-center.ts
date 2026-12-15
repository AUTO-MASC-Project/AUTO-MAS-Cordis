import type { Context } from 'cordis'
import { accountRoutes, noticeNotification, queueNotification, runNotification } from '../notifications/digest.ts'
import type { Account } from '../execution.ts'
import type { FieldSecrets } from '../field-secrets.ts'
import { NotificationService, type Notification } from '../notifications/service.ts'
import { store, ui, type Feature, type FeatureRuntime } from '../features.ts'
import type { Component } from '../ui.ts'
import type { SettingsService } from '../settings.ts'
import { Schema } from '../schema.ts'
import { workflowNodes } from '../workflow-nodes.ts'

export default function createFeature({ publish }: FeatureRuntime): Feature {
  return { id: 'notification-center', name: '通知中心', description: '分发任务运行及游戏社区签到通知', optionalServices: ['mas.workflow-nodes'], component: {
    inject: ['mas.storage-core'], provide: ['mas.notifications'], apply(ctx: Context) {
      const service = new NotificationService(store(ctx), publish)
      ctx.provide('mas.notifications', service)
      const send = (notification: Notification | undefined) => { if (notification) void service.dispatch(notification) }
      // An account can name its own recipients. They get this account's notifications on top of the shared channels.
      const routed = async (notification: Notification | undefined, accountId: string | undefined) => {
        if (!notification || !accountId) return notification
        const account = store(ctx).get<Account>('accounts', accountId)
        const secrets = ctx.get('mas.field-secrets') as FieldSecrets | undefined
        const serverChan = account?.notifyServerChan && secrets
          ? await secrets.reveal(account.notifyServerChan, { kind: 'account', id: accountId }, 'notifyServerChan').catch(() => undefined) : undefined
        const routes = accountRoutes(account, serverChan)
        return routes.length ? { ...notification, routes } : notification
      }
      ctx.on('mas/run-finished', run => { void routed(runNotification(run), run.accountId).then(send) })
      ctx.on('mas/run-notice', event => { void routed(noticeNotification(event), event.accountId).then(send) })
      ctx.on('mas/queue-finished', event => send(queueNotification(event)))
      ctx.on('mas/queue-script-failed', event => send({ id: `${event.queueId}:${event.label}:${Date.now()}`, type: 'task', failed: true, time: new Date().toISOString(),
        title: `${event.queueName} ${event.label}失败`, text: event.message, payload: { type: 'queue.script-failed', queueId: event.queueId } }))
      ctx.on('mas/community-signed', notification => { void service.dispatch(notification) })
      // Optional: the node exists while both this plugin and the scheduler are enabled.
      ctx.inject(['mas.workflow-nodes'], scope => {
        const registry = workflowNodes(scope)
        // The channel list on the block follows the channels that are enabled right now.
        scope.effect(() => service.watch(() => registry.refresh()))
        scope.effect(() => registry.registerNode({
          id: 'notification-center:send', name: '发送通知', category: '通知', description: '经选定的通知渠道发送一条通知。',
          variants: { key: 'channel', label: '渠道', list: () => service.targets().map(channel => ({
            value: channel.id, label: channel.name,
            // A channel that can address a recipient says what it calls one: a mailbox, a group ID and so on.
            fields: channel.target ? Schema.object({ target: Schema.string().default('').description(channel.target.label) }) : undefined,
          })) },
          inputs: [{ key: 'title', label: '标题' }, { key: 'text', label: '正文' }],
          output: { label: '是否送达' },
          async run({ config, inputs, context }) {
            const { channel, target } = config as { channel: string; target?: string }
            const words = (value: unknown, fallback: string) => typeof value === 'string' ? value || fallback
              : value === undefined || value === null ? fallback : JSON.stringify(value, null, 2)
            const required = service.targets().find(item => item.id === channel)?.target?.required
            if (required && !target?.trim()) throw new Error('这个通知渠道需要填写发送目标')
            const outcome = await service.sendTo(channel, { id: `workflow:${context.runId}:${Date.now()}`, type: 'task', time: new Date().toISOString(),
              title: words(inputs.title, '工作流通知').slice(0, 200), text: words(inputs.text, '').slice(0, 8000),
              payload: { type: 'workflow.notification', workflowId: context.workflowId, runId: context.runId } }, target?.trim() || undefined)
            return { output: outcome !== 'skipped' }
          },
        }))
      })
      ctx.inject(['mas.ui'], scope => {
        const components: Component[] = [{ type: 'table', title: '通知渠道', query: 'notification-center.channels', columns: [
          { key: 'name', label: '渠道' }, { key: 'status', label: '最近发送' }, { key: 'time', label: '发送时间' }, { key: 'error', label: '结果详情' },
        ] }]
        ui(scope).panel(scope, 'notification-center', components, { 'notification-center.channels': () => service.list() })
        scope.inject(['mas.settings'], nested => {
          const settings = nested.get('mas.settings') as SettingsService
          settings.section(nested, 'notifications', { title: '通知', pluginId: 'notification-center', components })
        })
      })
    },
  } }
}
