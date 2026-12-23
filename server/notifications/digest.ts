import { contractLimits } from '../adapter-contract.ts'
import type { Account, Run, Script } from '../execution.ts'
import type { RunNoticeEvent } from '../run-lifecycle.ts'
import type { QueueFinished, QueueResult, QueueScriptFailure } from '../scheduler.ts'
import { noticeKind, type NoticeContext, type NoticeInput, type NoticeLevel } from './types.ts'

/** Pure builders from host records to notices (docs/contracts/notifications.md §2.4). They know no game, only the generic result shapes. */

const runStatusLabels: Record<Run['status'], string> = { running: '运行中', success: '成功', error: '失败', cancelled: '已取消' }
const outcomeLabels: Record<string, string> = { completed: '完成', incomplete: '未做完', failed: '失败' }

/** The names and ids a run notice carries. */
export function runContext(run: Pick<Run, 'id' | 'name' | 'scriptId' | 'accountId' | 'queueId' | 'workflow'>, script?: Pick<Script, 'name' | 'adapter'>,
  account?: Pick<Account, 'name'>, queueName?: string): NoticeContext {
  return { ...script?.adapter ? { adapter: script.adapter } : {}, runId: run.id, runName: run.name, scriptId: run.scriptId,
    ...script?.name ? { scriptName: script.name } : {}, ...run.accountId ? { accountId: run.accountId } : {},
    ...account?.name ? { accountName: account.name } : {}, ...run.queueId ? { queueId: run.queueId } : {}, ...queueName ? { queueName } : {},
    ...run.workflow ? { workflowId: run.workflow.workflowId, workflowRunId: run.workflow.workflowRunId } : {} }
}

export function runLevel(run: Pick<Run, 'status' | 'result'>): NoticeLevel {
  if (run.status === 'error' || run.result?.outcome === 'failed') return 'error'
  if (run.status === 'cancelled') return 'info'
  if (run.result?.outcome === 'incomplete') return 'warning'
  return 'success'
}

/** The last whole lines of the run log that fit in a text attachment. Channels decide how much of it they show. */
function logTail(logs: readonly string[]) {
  let start = logs.length
  let bytes = -1
  while (start > 0) {
    bytes += Buffer.byteLength(logs[start - 1]) + 1
    if (bytes > contractLimits.textBytes) break
    start--
  }
  return logs.slice(start).join('\n')
}

/** `host:run.finished`. A run whose adapter asked to `suppress` is still stored; the caller does not deliver it. */
export function runNotice(run: Run, script?: Pick<Script, 'name' | 'adapter'>, account?: Pick<Account, 'name'>, queueName?: string): NoticeInput {
  const { result } = run
  const level = runLevel(run)
  const body = [`运行结果：${runStatusLabels[run.status]}`, ...result ? [`专项结果：${outcomeLabels[result.outcome] ?? result.outcome}`] : [],
    ...result?.summary ? [result.summary] : [], ...run.error ? [`错误：${run.error}`] : [], ...run.finished ? [`结束时间：${run.finished}`] : []].join('\n')
  return { id: `${run.id}:finished`, source: 'host', key: 'run.finished', level, title: `托管任务：${run.name}`, body,
    ...result?.fields ? { fields: result.fields } : {}, ...result?.sections?.length ? { sections: result.sections } : {},
    ...level === 'error' && run.logs?.length ? { attachments: [{ kind: 'text' as const, name: '运行日志.txt', text: logTail(run.logs) }] } : {},
    context: runContext(run, script, account, queueName), time: run.finished ?? run.started }
}

/** A notice an adapter (or the host) raised during a run. */
export function runEventNotice(event: RunNoticeEvent, script?: Pick<Script, 'name'>, account?: Pick<Account, 'name'>, queueName?: string, queueId?: string): NoticeInput {
  const context: NoticeContext = { adapter: event.adapter, runId: event.runId, runName: event.name, scriptId: event.scriptId,
    ...script?.name ? { scriptName: script.name } : {}, ...event.accountId ? { accountId: event.accountId } : {},
    ...account?.name ? { accountName: account.name } : {}, ...queueId ? { queueId } : {}, ...queueName ? { queueName } : {} }
  return { id: `${event.runId}:${noticeKind(event.source, event.key)}:${event.instance ?? ''}`, source: event.source, key: event.key,
    ...event.instance ? { instance: event.instance } : {}, ...event.level ? { level: event.level } : {}, title: event.title, body: event.body,
    ...event.fields ? { fields: event.fields } : {}, ...event.attachments?.length ? { attachments: event.attachments } : {}, context, time: event.at }
}

const statusLabels: Record<string, string> = { success: '成功', error: '失败', cancelled: '已取消', skipped: '已跳过', blocked: '未能启动' }
const listed = 50

function rowFailed(row: QueueResult) {
  return row.status === 'error' || row.status === 'blocked' || row.status === 'skipped'
}
function rowIncomplete(row: QueueResult) {
  return row.status === 'success' && !!row.outcome && row.outcome !== 'completed'
}
function rowCancelled(row: QueueResult) {
  return row.status === 'cancelled' || row.status === 'pending' || row.status === 'running'
}

/** `host:queue.finished`: how each account ended. Per-account detail stays in that account's own run notice. */
export function queueNotice(event: QueueFinished): NoticeInput {
  const rows = event.rows
  const count = (test: (row: QueueResult) => boolean) => rows.filter(test).length
  const incomplete = count(rowIncomplete)
  const done = count(row => row.status === 'success' && !rowIncomplete(row))
  const failed = count(rowFailed)
  const cancelled = count(rowCancelled)
  const level: NoticeLevel = failed ? 'error' : incomplete ? 'warning' : rows.length && cancelled === rows.length ? 'info' : 'success'
  const line = (row: QueueResult) => `${row.name ?? row.scriptId}：${statusLabels[row.status] ?? '未完成'}`
    + `${row.outcome && row.outcome !== 'completed' ? `（${row.outcome}）` : ''}${row.summary ? ` — ${row.summary}` : ''}${row.error ? ` — ${row.error}` : ''}`
  const body = [`队列：${event.queueName}`, `开始：${event.started}`, `结束：${event.finished}`,
    `完成情况：${done}/${rows.length} 完成，${failed} 失败，${incomplete} 未做完，${cancelled} 取消`,
    ...rows.slice(0, listed).map(line), ...rows.length > listed ? [`其余 ${rows.length - listed} 项略`] : []].join('\n')
  return { id: `${event.queueId}:${event.started}`, source: 'host', key: 'queue.finished', level, title: `队列结束：${event.queueName}`, body,
    fields: { 总数: rows.length, 完成: done, 失败: failed, 未做完: incomplete, 取消: cancelled },
    context: { queueId: event.queueId, queueName: event.queueName }, time: event.finished }
}

/** `host:queue.script-failed`: a queue's before or after script failed. */
export function scriptFailureNotice(event: QueueScriptFailure, time = new Date().toISOString()): NoticeInput {
  return { id: `${event.queueId}:${event.label}:${time}`, source: 'host', key: 'queue.script-failed', instance: event.label, level: 'error',
    title: `${event.queueName} ${event.label}失败`, body: event.message || `${event.label}失败`, context: { queueId: event.queueId, queueName: event.queueName }, time }
}
