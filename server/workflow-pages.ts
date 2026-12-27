import type { Context } from 'cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { createBlocklyProjects, createPublishedNodes } from './blockly.ts'
import { text, ui } from './features.ts'
import type { Input } from './ui.ts'
import type { WorkflowEngine } from './workflow-engine.ts'
import { compileWorkflowWorkspace, copyWorkflowWorkspace } from './workflow-compiler.ts'
import { workflowLimits } from './workflow-model.ts'
import type { WorkflowSources } from './workflow-toolbox.ts'
import { toolbox } from './workflow-toolboxes.ts'

const path = '/workflows'

/** Drafts and published versions of custom nodes, the second workspace of the plugin. */
type NodeWorkspace = { drafts: ReturnType<typeof createBlocklyProjects>; published: ReturnType<typeof createPublishedNodes> }

export function workflowPages(ctx: Context, engine: WorkflowEngine, nodes: NodeWorkspace) {
  const registry = ui(ctx)
  const page = { id: 'workflows', path, view: 'builtin:workflows', title: '工作流', icon: 'workflow',
    description: '用积木编排托管、等待和触发。', components: [] }
  // Both workspaces are a canvas with a toolbar, so they take the whole page.
  const canvas = { nav: false, parent: path, layout: 'full' as const, icon: 'workflow', components: [] }
  registry.scope(ctx, page, {
    'workflows.list': () => engine.readAll(),
    'workflows.get': input => engine.read(text(input, 'id', '工作流 ID')),
    'workflows.sources': () => engine.sources(),
    'workflows.runs': input => engine.readRuns(text(input, 'workflowId', '工作流 ID', false)),
    'workflows.run': input => engine.readRun(text(input, 'id', '运行 ID')),
    'workflows.toolbox': async ({ kind, search }) => {
      if (search !== undefined && typeof search !== 'string') throw new Error('积木搜索词必须是文本')
      if (kind === 'node') return toolbox(kind, search)
      if (kind !== 'workflow') throw new Error('请选择 node 或 workflow 工具箱')
      return toolbox(kind, search, await engine.sources() as WorkflowSources)
    },
    'workflows.workspace.compile': input => ({ program: compileWorkflowWorkspace(input.workspace) }),
    'workflows.nodes.list': () => nodes.drafts.list(),
    'workflows.nodes.get': input => nodes.drafts.get(input.id),
    'workflows.nodes.preview': input => nodes.drafts.preview(input.workspace, input.input),
    'workflows.nodes.published': () => nodes.published.list(),
  }, {
    // The canvas is kept next to the program it compiles to, so that the workspace can open the workflow again.
    'workflows.workspace.save': input => {
      const workspace = copyWorkflowWorkspace(input.workspace)
      return engine.save({ id: input.id ?? '', revision: input.revision ?? 0, name: input.name, enabled: input.enabled === true,
        options: input.options, program: compileWorkflowWorkspace(workspace), workspace })
    },
    'workflows.nodes.save': input => nodes.drafts.save(input),
    'workflows.nodes.publish': input => nodes.drafts.publish(input),
    'workflows.save': input => engine.save(input.workflow),
    'workflows.enable': input => engine.setEnabled(text(input, 'id', '工作流 ID'), input.enabled === true),
    'workflows.remove': input => engine.remove(text(input, 'id', '工作流 ID')),
    'workflows.start': input => engine.start(text(input, 'id', '工作流 ID'), { threadId: text(input, 'threadId', '开始积木', false) || undefined, payload: input.payload }),
    'workflows.stop': input => engine.stop(text(input, 'id', '运行 ID')),
    'workflows.retry': input => engine.retry(text(input, 'id', '运行 ID')),
    'workflows.confirm': input => engine.confirm(text(input, 'id', '运行 ID')),
  })
  registry.pageRoutes(ctx, route => {
    if (/^\/workflows\/runs\/[\w-]+$/u.test(route)) return { ...page, id: 'workflow-run', path: route, nav: false, parent: path, title: '工作流运行详情' }
    if (route === '/workflows/nodes') return { ...canvas, id: 'workflow-nodes', path: route, view: 'builtin:workflow-nodes', title: '自定义节点' }
    const edit = /^\/workflows\/edit\/([\w-]+)$/u.exec(route)
    if (edit) return { ...canvas, id: 'workflow-editor', path: route, view: 'builtin:workflow-editor', title: edit[1] === 'new' ? '新建工作流' : '编辑工作流' }
    return undefined
  })

  // HTTP start blocks. The host authenticates the caller before a handler runs, and only administrators pass.
  type Handler = (request: IncomingMessage, response: ServerResponse, data?: Input) => Promise<void>
  const mounted = new Map<string, Handler>()
  const send = (response: ServerResponse, status: number, value: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    response.end(JSON.stringify(value))
  }
  const sync = () => {
    const wanted = new Set(engine.hookPaths())
    for (const [route, handler] of mounted) {
      if (wanted.has(route)) continue
      if (registry.routes.get(route) === handler) registry.routes.delete(route)
      mounted.delete(route)
    }
    for (const route of wanted) {
      if (mounted.has(route) || registry.routes.has(route)) continue
      const handler: Handler = async (_request, response, data = {}) => {
        if (Buffer.byteLength(JSON.stringify(data)) > workflowLimits.valueBytes) return send(response, 413, { error: '请求体不能超过 64 KiB' })
        try {
          const outcome = await engine.hook(route, data)
          // The response does not wait for the workflow to finish.
          send(response, outcome.status === 'skipped' ? 409 : 202, { runId: outcome.id, status: outcome.status })
        } catch (error) { send(response, 503, { error: error instanceof Error ? error.message : String(error) }) }
      }
      mounted.set(route, handler)
      registry.routes.set(route, handler)
    }
  }
  ctx.effect(() => {
    engine.onHooks(sync)
    sync()
    return () => {
      engine.onHooks(undefined)
      for (const [route, handler] of mounted) if (registry.routes.get(route) === handler) registry.routes.delete(route)
      mounted.clear()
    }
  })
}
