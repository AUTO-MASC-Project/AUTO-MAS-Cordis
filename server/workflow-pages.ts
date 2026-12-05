import type { Context } from 'cordis'
import { text, ui } from './features.ts'
import type { WorkflowEngine } from './workflow-engine.ts'

const path = '/scheduler/workflows'

export function workflowPages(ctx: Context, engine: WorkflowEngine) {
  const registry = ui(ctx)
  const page = { id: 'workflows', path, nav: false, parent: '/scheduler', view: 'builtin:workflows',
    title: '工作流', icon: 'queues', components: [] }
  registry.scope(ctx, page, {
    'workflows.list': () => engine.readAll(),
    'workflows.get': input => engine.read(text(input, 'id', '工作流 ID')),
    'workflows.sources': () => engine.sources(),
    'workflows.runs': input => engine.readRuns(text(input, 'workflowId', '工作流 ID', false)),
    'workflows.run': input => engine.readRun(text(input, 'id', '运行 ID')),
  }, {
    'workflows.save': input => engine.save(input.workflow),
    'workflows.start': input => engine.start(text(input, 'id', '工作流 ID')),
    'workflows.stop': input => engine.stopSaved(text(input, 'id', '运行 ID')),
  }, { capability: 'workspace.manage' })
  registry.pageRoutes(ctx, route => {
    const match = /^\/scheduler\/workflows\/(runs\/)?([\w-]+)$/u.exec(route)
    if (!match) return undefined
    return { ...page, id: match[1] ? 'workflow-run' : 'workflow-edit', path: route, parent: path,
      title: match[1] ? '工作流运行详情' : match[2] === 'new' ? '新建工作流' : '编辑工作流' }
  }, { match: () => ({ capability: 'workspace.manage' }) })
}
