import type { Context } from 'cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { text, ui } from './features.ts'
import type { Input } from './ui.ts'
import type { WorkflowEngine } from './workflow-engine.ts'
import { workflowLimits } from './workflow-model.ts'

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
    // The editor belongs to the Blockly plugin. Without it workflows still run and can be inspected.
    'workflows.editor': () => ({ available: registry.queries.has('blockly.workflow') }),
  }, {
    'workflows.save': input => engine.save(input.workflow),
    'workflows.enable': input => engine.setEnabled(text(input, 'id', '工作流 ID'), input.enabled === true),
    'workflows.remove': input => engine.remove(text(input, 'id', '工作流 ID')),
    'workflows.start': input => engine.start(text(input, 'id', '工作流 ID'), { threadId: text(input, 'threadId', '开始积木', false) || undefined, payload: input.payload }),
    'workflows.stop': input => engine.stop(text(input, 'id', '运行 ID')),
    'workflows.retry': input => engine.retry(text(input, 'id', '运行 ID')),
    'workflows.confirm': input => engine.confirm(text(input, 'id', '运行 ID')),
  }, { capability: 'workspace.manage' })
  registry.pageRoutes(ctx, route => {
    const match = /^\/scheduler\/workflows\/runs\/([\w-]+)$/u.exec(route)
    if (!match) return undefined
    return { ...page, id: 'workflow-run', path: route, parent: path, title: '工作流运行详情' }
  }, { match: () => ({ capability: 'workspace.manage' }) })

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
