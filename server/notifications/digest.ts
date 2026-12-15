import { describeResult, runNeedsAttention } from '../adapter-contract.ts'
import type { Account, Run } from '../execution.ts'
import type { RunNoticeEvent } from '../run-lifecycle.ts'
import type { QueueFinished, QueueResult } from '../scheduler.ts'
import type { Notification } from './service.ts'

/** Pure builders from host records to notifications. They know no game, only the generic result shapes. */

/** The extra recipients an account asked for. Channel ids are those of the notification plugins that accept a recipient. */
/** `serverChan` is the account's revealed SendKey; the account only keeps it sealed. */
export function accountRoutes(account: Pick<Account, 'notifyEnabled' | 'notifyEmail' | 'notifyWebhook'> | undefined, serverChan?: string): NonNullable<Notification['routes']> {
  if (!account?.notifyEnabled) return []
  return [
    ...account.notifyEmail?.trim() ? [{ channel: 'notification-smtp', target: account.notifyEmail.trim() }] : [],
    ...serverChan?.trim() ? [{ channel: 'notification-serverchan', target: serverChan.trim() }] : [],
    ...account.notifyWebhook?.trim() ? [{ channel: 'notifications', target: account.notifyWebhook.trim() }] : [],
  ]
}

export function runNotification(run: Run): Notification | undefined {
  // The adapter already told the user itself, so sending again would be a duplicate.
  if (run.result?.notify === 'suppress') return undefined
  const { result } = run
  return { id: run.id, type: 'task', title: `托管任务：${run.name}`,
    text: [run.name, `运行结果：${run.status}`, ...result ? describeResult(result) : [], ...run.finished ? [`结束时间：${run.finished}`] : []].join('\n'),
    failed: runNeedsAttention(run), time: run.finished ?? run.started,
    payload: { type: 'run.finished', id: run.id, name: run.name, status: run.status, finished: run.finished,
      ...result ? { outcome: result.outcome, summary: result.summary, fields: result.fields, sections: result.sections } : {} } }
}

export function noticeNotification(event: RunNoticeEvent): Notification {
  return { id: `${event.runId}:notice:${event.key}`, type: 'task', title: event.title, text: event.text, failed: event.failed, time: event.at,
    payload: { type: 'run.notice', runId: event.runId, name: event.name, key: event.key, adapter: event.adapter } }
}

const statusLabels: Record<string, string> = { success: '成功', error: '失败', cancelled: '已取消', skipped: '已跳过', blocked: '未能启动' }
const listed = 50

function rowFailed(row: QueueResult) {
  if (row.status === 'error' || row.status === 'blocked' || row.status === 'skipped') return true
  return row.status === 'success' && !!row.outcome && row.outcome !== 'completed'
}

/** Queue level: how each account ended. Per-account detail stays in that account's own run notification. */
export function queueNotification(event: QueueFinished): Notification {
  const rows = event.rows
  const count = (test: (row: QueueResult) => boolean) => rows.filter(test).length
  const incomplete = count(row => row.status === 'success' && !!row.outcome && row.outcome !== 'completed')
  const done = count(row => row.status === 'success' && !rowFailed(row))
  const failed = count(row => row.status === 'error' || row.status === 'blocked' || row.status === 'skipped')
  const cancelled = count(row => row.status === 'cancelled' || row.status === 'pending' || row.status === 'running')
  const line = (row: QueueResult) => `${row.name ?? row.scriptId}：${statusLabels[row.status] ?? '未完成'}`
    + `${row.outcome && row.outcome !== 'completed' ? `（${row.outcome}）` : ''}${row.summary ? ` — ${row.summary}` : ''}${row.error ? ` — ${row.error}` : ''}`
  const text = [`队列：${event.queueName}`, `开始：${event.started}`, `结束：${event.finished}`,
    `完成情况：${done}/${rows.length} 完成，${failed} 失败，${incomplete} 未做完，${cancelled} 取消`,
    ...rows.slice(0, listed).map(line), ...rows.length > listed ? [`其余 ${rows.length - listed} 项略`] : []].join('\n')
  return { id: `${event.queueId}:${event.started}`, type: 'task', title: `队列结束：${event.queueName}`, text,
    failed: failed > 0 || incomplete > 0, time: event.finished,
    payload: { type: 'queue.finished', queueId: event.queueId, name: event.queueName, started: event.started, finished: event.finished,
      total: rows.length, done, failed, incomplete, cancelled,
      rows: rows.map(({ name, scriptId, accountId, status, outcome, summary, error, id }) => ({ name, scriptId, accountId, status, outcome, summary, error, runId: id })) } }
}
