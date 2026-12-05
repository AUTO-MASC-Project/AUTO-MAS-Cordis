import { columns, field, runColumns, runner, store, text, ui } from '../features.ts'
import type { Feature, FeatureRuntime } from '../features.ts'
import { replayDownload, replayReference } from '../replay-artifacts.ts'

const stageColumns = columns(['sequence', '顺序'], ['stageLabel', '阶段'], ['statusLabel', '状态'], ['at', '发生时间'], ['message', '详情'])

function historyBoundary(value: unknown) {
  if (value === undefined) return undefined
  const timestamp = typeof value === 'string' ? Date.parse(value) : NaN
  if (!Number.isFinite(timestamp)) throw new Error('历史筛选时间无效')
  return new Date(timestamp).toISOString()
}

export default function createFeature({ dataDir, historyQueries }: FeatureRuntime): Feature {
  return { id: 'history', name: '日志与历史', description: '任务终态、最近日志与取消操作', component: { inject: ['mas.ui', 'mas.runner', 'mas.storage-core'], apply(ctx) {
    const executor = runner(ctx)
    const data = store(ctx)
    ui(ctx).download(ctx, 'obs-replay', async params => {
      const id = params.get('id')
      if (id && await executor.getAsync(id)) return replayDownload(data, dataDir, id)
    }, { capability: 'workspace.manage' })
    ui(ctx).scope(ctx, { id: 'history', view: 'builtin:history', title: '运行历史', icon: 'history', description: '检查每次运行的结果和日志', components: [
      { type: 'table', title: '历史记录', query: 'history.list', columns: runColumns, rowActions: [{ label: '查看详情', href: '/history/run/{id}' }] },
      { type: 'logs', title: '任务日志', query: 'runs.logs', fields: [field('id', '运行记录', { kind: 'select', source: 'history.options' })] },
    ] }, {
      'history.list': async input => {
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
          if (from === undefined && before === undefined && !name && !status && offset === 0 && limit === 200) return executor.summaryAsync()
          return historyQueries.runHistory({ from, before, name, status, offset, limit })
        }
        const result = await executor.getAsync(id)
        if (!result) return []
        const { logs, stages, output, ...summary } = result
        return [{ ...summary, replay: replayReference(data, id) }]
      },
      'history.options': async () => (await executor.listAsync()).map(run => ({ label: `${run.name} · ${run.started}`, value: run.id })),
    }, {}, { capability: 'workspace.manage' })
    ui(ctx).pageRoutes(ctx, path => {
      const match = /^\/history\/run\/([\w-]+)$/.exec(path)
      const run = match ? executor.get(match[1]) : undefined
      if (!run) return undefined
      return { id: 'run-detail', path, nav: false, view: 'builtin:history-run', parent: '/history', title: run.name, description: '任务状态与完整运行日志', components: [
        { type: 'table', title: '本次任务', query: 'history.list', queryInput: { id: run.id }, columns: runColumns },
        { type: 'table', title: '运行步骤', query: 'runs.timeline', queryInput: { id: run.id }, columns: stageColumns },
        ...(run.output === undefined ? [] : [{ type: 'logs' as const, title: '节点输出', query: 'runs.output', queryInput: { id: run.id } }]),
        { type: 'logs', title: '任务日志', query: 'runs.logs', queryInput: { id: run.id } },
      ] }
    }, { match: () => ({ capability: 'workspace.manage' }) })
  } } }
}
