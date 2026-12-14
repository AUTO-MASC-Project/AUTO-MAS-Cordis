import type { AccessPrincipal } from '../access.ts'
import { historyAccess } from '../history-access.ts'
import type { Input } from '../ui.ts'
import { columns, field, runColumns, runner, store, text, ui } from '../features.ts'
import type { Feature, FeatureRuntime } from '../features.ts'
import { replayDownload, replayReference } from '../replay-artifacts.ts'
import { clearRuns, historyUsage, removeRun } from '../history-storage.ts'
import type { MasDatabase } from '../database.ts'
import { Schema } from '../schema.ts'

const stageColumns = columns(['sequence', '顺序'], ['stageLabel', '阶段'], ['statusLabel', '状态'], ['progressLabel', '进度'], ['at', '发生时间'], ['message', '详情'])

function historyBoundary(value: unknown) {
  if (value === undefined) return undefined
  const timestamp = typeof value === 'string' ? Date.parse(value) : NaN
  if (!Number.isFinite(timestamp)) throw new Error('历史筛选时间无效')
  return new Date(timestamp).toISOString()
}

export default function createFeature({ dataDir, historyQueries }: FeatureRuntime): Feature {
  return { id: 'history', name: '日志与历史', description: '任务终态、最近日志与取消操作', component: { inject: ['mas.ui', 'mas.runner', 'mas.storage-core', 'mas.database'], apply(ctx) {
    const database = ctx.get('mas.database') as MasDatabase
    const executor = runner(ctx)
    const data = store(ctx)
    const access = historyAccess(ctx, executor)
    const listGuard = (input: Input, actor?: AccessPrincipal) => input.id ? access.runRule(input.id, actor) : access.listRule(actor)
    ui(ctx).download(ctx, 'obs-replay', async params => {
      const id = params.get('id')
      if (id && await executor.getAsync(id)) return replayDownload(data, dataDir, id)
    }, (params, actor) => access.runRule(params.get('id'), actor))
    const listHistory = async (input: Input, actor?: AccessPrincipal) => {
      const id = text(input, 'id', '任务 ID', false)
      if (!id) {
        const from = historyBoundary(input.from)
        const before = historyBoundary(input.before)
        const name = text(input, 'name', '运行名称', false)
        const status = text(input, 'status', '运行状态', false)
        const offset = input.offset ?? 0
        const limit = input.limit ?? 200
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
          typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200) {
          throw new Error('历史分页参数无效')
        }
        const accounts = access.accounts(actor)
        if (accounts && !accounts.length) return []
        const recent = !accounts && from === undefined && before === undefined && !name && !status && offset === 0 && limit === 200
        const rows = recent ? await executor.summaryAsync() : await historyQueries.runHistory({ accounts, from, before, name, status, offset, limit })
        // Recheck even unrestricted reads: a steward can lose workspace access while the worker is reading.
        const currentAccounts = access.accounts(actor)
        if (!currentAccounts) return rows
        const current = new Map(currentAccounts.map(account => [account.id, account.scriptId]))
        return rows.filter(row => typeof row.accountId === 'string' && typeof row.scriptId === 'string' && current.get(row.accountId) === row.scriptId)
          .map(({ id, name, status, started, finished, error }) => ({ id, name, status, started, finished, error }))
      }
      const result = await executor.getAsync(id)
      if (!result) return []
      const { logs, stages, output, result: _verdict, ...summary } = result
      const { name, status, started, finished, error } = result
      const visible = !access.unrestricted(actor) ? { id, name, status, started, finished, error } : summary
      return [{ ...visible, replay: replayReference(data, id) }]
    }
    ui(ctx).scope(ctx, { id: 'history', view: 'builtin:history', title: '运行历史', icon: 'history', description: '检查每次运行的结果和日志', components: [
      { type: 'metrics', title: '历史占用', query: 'history.storage' },
      { type: 'table', title: '历史记录', query: 'history.list', columns: runColumns, rowActions: [{ label: '查看详情', href: '/history/run/{id}' },
        { id: 'history.remove', label: '删除', confirm: '删除这条运行记录及其失败回放？此操作不能撤销。' }] },
      { type: 'form', title: '清理历史', action: 'history.clear', submitLabel: '清理', result: true, fields: [
        { key: 'days', label: '清理多少天前的记录', kind: 'number', default: 30, hint: '只清理已结束的运行，连同各自的失败回放一并删除。填 0 清理全部已结束的记录。历史不会自动清理。' },
        { key: 'confirmed', label: '确认清理，删除后不能恢复', kind: 'boolean' }] },
      { type: 'logs', title: '任务日志', query: 'runs.logs', fields: [field('id', '运行记录', { kind: 'select', source: 'history.options' })] },
    ] }, {
      'history.list': listHistory,
      'history.storage': async () => {
        const usage = await historyUsage(historyQueries, database, data)
        const mb = (bytes: number) => (bytes / 1048576).toFixed(bytes < 10485760 ? 2 : 1) + ' MB'
        return [{ label: '运行记录', value: usage.runs, detail: usage.oldest ? `最早 ${usage.oldest}` : undefined },
          { label: '记录与日志', value: mb(usage.recordBytes) }, { label: '失败回放', value: mb(usage.replayBytes) },
          { label: '合计', value: mb(usage.recordBytes + usage.replayBytes) }]
      },
      'history.options': async (_input, actor) => (await listHistory({}, actor)).map(run => ({ label: `${run.name} · ${run.started}`, value: run.id })),
    }, {
      'history.remove': async input => { await removeRun(database, data, dataDir, text(input, 'id', '运行记录')) },
      'history.clear': async input => {
        if (input.confirmed !== true) throw new Error('请先确认清理')
        const days = Number(input.days ?? 30)
        if (!Number.isInteger(days) || days < 0 || days > 36500) throw new Error('天数必须是 0 到 36500 的整数')
        const before = days ? new Date(Date.now() - days * 86_400_000).toISOString() : undefined
        return { 已清理: await clearRuns(historyQueries, database, data, dataDir, before) }
      },
    }, { capability: 'workspace.manage', delegatedRead: { capability: 'history.read' }, queries: {
      'history.list': listGuard, 'history.storage': listGuard, 'history.options': (_input, actor) => access.listRule(actor),
    }, workflow: {
      'history.list': { name: '查询运行历史', category: '宿主数据', description: '列出运行记录的摘要，最新的在前。填了运行 ID 时只返回那一条。',
        params: Schema.object({ id: Schema.string().default('').description('运行 ID，留空列出全部') }), output: '运行记录列表' },
      'history.clear': { name: '清理运行历史', category: '宿主数据', description: '删除若干天前已结束的运行记录和它们的失败回放，不能恢复。',
        params: Schema.object({ days: Schema.natural().max(36500).default(30).description('清理多少天前的记录'),
          confirmed: Schema.boolean().default(false).description('确认清理') }), output: '清理结果' },
    } })
    ui(ctx).pageRoutes(ctx, path => {
      const match = /^\/history\/run\/([\w-]+)$/.exec(path)
      const run = match ? executor.get(match[1]) : undefined
      if (!run) return undefined
      return { id: 'run-detail', path, nav: false, view: 'builtin:history-run', parent: '/history', title: run.name, description: '任务状态与完整运行日志', components: [
        { type: 'table', title: '本次任务', query: 'history.list', queryInput: { id: run.id }, columns: runColumns },
        { type: 'table', title: '运行步骤', query: 'runs.timeline', queryInput: { id: run.id }, columns: stageColumns },
        ...(run.result ? [{ type: 'logs' as const, title: '专项结果', query: 'runs.result', queryInput: { id: run.id } }] : []),
        ...(run.output === undefined ? [] : [{ type: 'logs' as const, title: '节点输出', query: 'runs.output', queryInput: { id: run.id } }]),
        { type: 'logs', title: '任务日志', query: 'runs.logs', queryInput: { id: run.id } },
      ] }
    }, { match: (path, actor) => access.runRule(/^\/history\/run\/([\w-]+)$/.exec(path)?.[1], actor) })
  } } }
}
