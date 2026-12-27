import { initiatorOf } from './access.ts'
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
import { textParams } from './operations.ts'
import { Schema } from './schema.ts'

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
    'workflows.start': (input, actor) => engine.start(text(input, 'id', '工作流 ID'), { threadId: text(input, 'threadId', '开始积木', false) || undefined, payload: input.payload, initiator: initiatorOf(actor) }),
    'workflows.stop': input => engine.stop(text(input, 'id', '运行 ID')),
    'workflows.retry': input => engine.retry(text(input, 'id', '运行 ID')),
    'workflows.confirm': input => engine.confirm(text(input, 'id', '运行 ID')),
  }, { operations: {
    'workflows.list': { name: '列出工作流' }, 'workflows.get': { name: '读取工作流', params: textParams({ id: '工作流 ID' }) },
    'workflows.sources': { name: '列出工作流可用的目标', description: '积木里可以选择的托管、账号、设备和自定义节点。' },
    'workflows.runs': { name: '列出工作流运行记录', params: textParams({}, { workflowId: '工作流 ID' }) },
    'workflows.run': { name: '读取一次工作流运行', params: textParams({ id: '运行 ID' }) },
    'workflows.toolbox': { name: '查询积木', params: textParams({ kind: 'node 自定义节点，workflow 工作流' }, { search: '搜索词' }) },
    'workflows.workspace.compile': { name: '检查工作流画布', description: '只检查，不保存。', params: Schema.object({ workspace: Schema.any().required().description('Blockly 画布') }) },
    'workflows.workspace.save': { name: '保存工作流画布', description: '新建或覆盖工作流。更新时必须带上读取时的 revision。',
      params: Schema.object({ id: Schema.string().description('工作流 ID，留空新建'), revision: Schema.natural().description('读取时的版本'), name: Schema.string().required().description('名称'),
        enabled: Schema.boolean().description('启用触发'), options: Schema.any().description('运行设置'), workspace: Schema.any().required().description('Blockly 画布') }) },
    'workflows.save': { name: '保存工作流程序', params: Schema.object({ workflow: Schema.any().required().description('工作流') }) },
    'workflows.enable': { name: '启停工作流触发', params: Schema.object({ id: Schema.string().required().description('工作流 ID'), enabled: Schema.boolean().required().description('启用') }) },
    'workflows.remove': { name: '删除工作流', description: '不能恢复。', params: textParams({ id: '工作流 ID' }), effect: 'destructive' },
    'workflows.start': { name: '启动工作流', params: textParams({ id: '工作流 ID' }, { threadId: '开始积木 ID' }), effect: 'run' },
    'workflows.stop': { name: '停止工作流运行', params: textParams({ id: '运行 ID' }), effect: 'run' },
    'workflows.retry': { name: '重试工作流运行', params: textParams({ id: '运行 ID' }), effect: 'run' },
    'workflows.confirm': { name: '确认继续工作流', description: '让等待人工确认的运行继续。先告诉用户正在等待什么。', params: textParams({ id: '运行 ID' }), effect: 'run' },
    'workflows.nodes.list': { name: '列出节点草稿' }, 'workflows.nodes.get': { name: '读取节点草稿', params: textParams({ id: '节点 ID' }) },
    'workflows.nodes.published': { name: '列出已发布的节点' },
    'workflows.nodes.preview': { name: '试运行节点', description: '在主机上运行一次草稿里的代码。', params: Schema.object({ workspace: Schema.any().required().description('Blockly 画布'), input: Schema.any().description('试运行的输入') }), effect: 'host' },
    'workflows.nodes.save': { name: '保存节点草稿', params: Schema.object({ id: Schema.string().description('节点 ID，留空新建'), revision: Schema.natural().description('读取时的版本'), name: Schema.string().description('名称'), workspace: Schema.any().description('Blockly 画布') }) },
    'workflows.nodes.publish': { name: '发布自定义节点', description: '发布后工作流可以在主机上运行它的代码。', params: Schema.object({ id: Schema.string().required().description('节点 ID'), revision: Schema.natural().description('草稿版本') }), effect: 'host' },
  } })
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
