import type { Context } from 'cordis'
import { accountRoutes, noticeNotification, queueNotification, runNotification } from '../notifications/digest.ts'
import type { Account } from '../execution.ts'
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
      const routed = (notification: Notification | undefined, accountId: string | undefined) => {
        if (!notification) return undefined
        const routes = accountId ? accountRoutes(store(ctx).get<Account>('accounts', accountId)) : []
        return routes.length ? { ...notification, routes } : notification
      }
      ctx.on('mas/run-finished', run => send(routed(runNotification(run), run.accountId)))
      ctx.on('mas/run-notice', event => send(routed(noticeNotification(event), event.accountId)))
      ctx.on('mas/queue-finished', event => send(queueNotification(event)))
      ctx.on('mas/queue-script-failed', event => send({ id: `${event.queueId}:${event.label}:${Date.now()}`, type: 'task', failed: true, time: new Date().toISOString(),
        title: `${event.queueName} ${event.label}失败`, text: event.message, payload: { type: 'queue.script-failed', queueId: event.queueId } }))
      ctx.on('mas/community-signed', notification => { void service.dispatch(notification) })
      // Optional: the node exists while both this plugin and the scheduler are enabled.
      ctx.inject(['mas.workflow-nodes'], scope => {
        scope.effect(() => workflowNodes(scope).registerNode({
          id: 'notification-center:send', name: '发送通知', category: '通知', description: '经已启用的通知渠道发送一条通知，正文取输入值。',
          fields: Schema.object({
            title: Schema.string().default('工作流通知').description('标题'),
            channels: Schema.string().default('').description('渠道 ID，多个用逗号分隔，留空发往全部渠道'),
            failed: Schema.boolean().default(false).description('按失败通知发送'),
          }),
          input: { label: '正文' }, output: { label: '送达的渠道数' },
          async run({ config, input, context }) {
            const { title, channels, failed } = config as { title: string; channels: string; failed: boolean }
            const wanted = channels.split(/[,，\s]+/u).filter(Boolean)
            const text = typeof input === 'string' ? input : input === undefined || input === null ? '' : JSON.stringify(input, null, 2)
            const targets = service.list().filter(channel => !wanted.length || wanted.includes(channel.id))
            if (!targets.length) throw new Error(wanted.length ? '没有匹配的通知渠道' : '没有已启用的通知渠道')
            await service.dispatch({ id: `workflow:${context.runId}:${Date.now()}`, type: 'task', failed, time: new Date().toISOString(),
              title: title.slice(0, 200), text: text.slice(0, 8000), channels: wanted.length ? wanted : undefined,
              payload: { type: 'workflow.notification', workflowId: context.workflowId, runId: context.runId } })
            return { output: targets.length }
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
