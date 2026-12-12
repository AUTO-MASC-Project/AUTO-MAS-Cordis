import type { Context } from 'cordis'
import { accountRoutes, noticeNotification, queueNotification, runNotification } from '../notifications/digest.ts'
import type { Account } from '../execution.ts'
import { NotificationService, type Notification } from '../notifications/service.ts'
import { store, ui, type Feature, type FeatureRuntime } from '../features.ts'
import type { Component } from '../ui.ts'
import type { SettingsService } from '../settings.ts'

export default function createFeature({ publish }: FeatureRuntime): Feature {
  return { id: 'notification-center', name: '通知中心', description: '分发任务运行及游戏社区签到通知', component: {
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
