import type { Context } from 'cordis'
import type { AccessPrincipal, AccessRequirement, AccessService } from './access.ts'
import type { AdapterCatalog } from './adapters.ts'
import type { Run, Runner, Script } from './execution.ts'
import { manualScriptQueue, startManualRun } from './manual-run.ts'
import { runStageLabels, runStageStatusLabels } from './run-lifecycle.ts'
import type { Scheduler } from './scheduler.ts'
import type { ScriptManager } from './script-manager.ts'
import type { Store } from './storage.ts'
import { hostedHistoryTable, registerSharedHostedPages } from './shared-hosted-pages.ts'
import type { Component, Field, Input, Page, UiRegistry } from './ui.ts'

const root = '/my-hosted'
const scriptIdPattern = /^[\w-]+$/u
const detailPattern = /^\/my-hosted\/([\w-]+)$/u
const scriptPath = /^\/scripts\/([\w-]+)(?:\/edit)?$/u
const runPath = /^\/history\/run\/([\w-]+)$/u
const statuses: Record<Run['status'], string> = {
  running: '运行中', success: '已完成', error: '失败', cancelled: '已取消',
}

function scriptRequirement(input: Input): AccessRequirement | undefined {
  const { scriptId } = input
  if (typeof scriptId === 'string' && scriptIdPattern.test(scriptId)) return { scriptId }
}

function runSummary({ id, name, scriptId, status, started, finished }: Run) {
  return { id, name, scriptId, rawStatus: status, status: Object.hasOwn(statuses, status) ? statuses[status] : '未知', started, finished }
}

const structuredFields = new Set(['password', 'textarea', 'json-object', 'maa-task-settings'])

function configMetrics(fields: Field[], values: Input, allowed?: readonly string[]) {
  return fields.flatMap(field => {
    if (!allowed?.includes(field.key) || structuredFields.has(field.kind ?? '')) return []
    const value = values[field.key]
    if (typeof value === 'boolean') return [{ label: field.label, value: value ? '是' : '否' }]
    if (typeof value !== 'string' && typeof value !== 'number' || value === '') return []
    return [{ label: field.label, value: field.options?.find(option => option.value === value)?.label ?? String(value) }]
  })
}

export function registerHostedAccess(ctx: Context) {
  const ui = ctx.get('mas.ui') as UiRegistry
  const store = ctx.get('mas.storage-core') as Store
  const scripts = ctx.get('mas.scripts') as ScriptManager
  const access = ctx.get('mas.access') as AccessService
  const adapters = () => ctx.get('mas.adapters') as AdapterCatalog | undefined
  const getRun = (id: string) => (ctx.get('mas.runner') as Runner | undefined)?.get(id) ?? store.get<Run>('runs', id)
  const allowedScripts = (actor?: AccessPrincipal) => {
    if (!actor || !access.allows(actor, {})) return []
    if (actor.role === 'admin') return scripts.list()
    return actor.userId ? access.listHostedGrants(actor.userId).flatMap(({ scriptId }) => scripts.get(scriptId) ?? []) : []
  }
  const forRun = (id: unknown) => {
    const run = typeof id === 'string' && scriptIdPattern.test(id) ? getRun(id) : undefined
    return run && scripts.get(run.scriptId) ? { scriptId: run.scriptId } : undefined
  }
  const runRequirement = (input: Input) => forRun(input.id)
  const scheduler = () => {
    const engine = ctx.get('mas.scheduler') as Scheduler | undefined
    return engine?.supportsGuardedManualStart ? engine : undefined
  }
  const hasBusinessEditor = typeof scripts.hostedAccountFields === 'function' && typeof scripts.hostedAccountValues === 'function'
    && typeof scripts.saveHostedAccount === 'function'
  const canRun = (actor: AccessPrincipal | undefined, scriptId: string) => !!actor && access.allows(actor, { scriptId })
    && (actor.role === 'admin' || (!!actor.userId && access.canRun(actor.userId, scriptId)))
  const current = (actor?: AccessPrincipal, isCurrent?: () => boolean) => actor?.role !== 'user' || isCurrent?.() !== false

  function requireScript(input: Input, actor: AccessPrincipal | undefined, isCurrent?: () => boolean): Script {
    const rule = scriptRequirement(input)
    if (!actor || !rule?.scriptId || !current(actor, isCurrent) || !access.allows(actor, rule)) throw new Error('无法访问此托管')
    const script = scripts.get(rule.scriptId)
    if (!script) throw new Error('无法访问此托管')
    return script
  }

  function requireRun(input: Input, actor?: AccessPrincipal): Run {
    const run = typeof input.id === 'string' && scriptIdPattern.test(input.id) ? getRun(input.id) : undefined
    if (!run || !scripts.get(run.scriptId) || !access.allows(actor, { scriptId: run.scriptId })) throw new Error('无法访问此运行记录')
    return run
  }

  const page: Page = { id: 'my-hosted', path: root, title: '我的托管', icon: 'scripts', components: [{
    type: 'table', title: '可用托管', query: 'hosted-access.list',
    columns: [{ key: 'name', label: '托管名称' }, { key: 'availability', label: '调度状态' }],
    rowActions: [{ href: `${root}/{id}`, label: '查看托管' }],
  }] }

  ui.scope(ctx, page, {
    'hosted-access.list': (_input, actor) => allowedScripts(actor).filter(script => scriptIdPattern.test(script.id)).map(script => ({
      id: script.id, name: script.name, adapter: adapters()?.get(script.adapter)?.title ?? script.adapter,
      availability: script.enabled === false ? '已停用' : '已启用',
    })),
    'hosted-access.config': (input, actor) => {
      const script = requireScript(input, actor)
      const spec = adapters()?.get(script.adapter)
      const nameOf = (collection: string, id?: string) => id ? store.get(collection, id)?.name : undefined
      const config = script.adapterConfig && typeof script.adapterConfig === 'object' ? { ...script, ...script.adapterConfig } : script
      return [
        { label: '专项类型', value: spec?.title ?? script.adapter },
        { label: '调度状态', value: script.enabled === false ? '已停用' : '已启用' },
        { label: '执行超时（秒）', value: script.timeoutSeconds ?? '默认值' },
        { label: '执行环境', value: script.executionTarget === 'desktop-session' ? '桌面分身' : '当前主机' },
        ...(script.emulatorId ? [{ label: '关联模拟器', value: nameOf('emulators', script.emulatorId) ?? '不可用' }] : []),
        ...(script.gameId ? [{ label: '关联游戏', value: nameOf('games', script.gameId) ?? '不可用' }] : []),
        ...configMetrics(spec?.scriptFields ?? [], config, spec?.hostedScriptFields),
      ]
    },
    'hosted-access.accounts': (input, actor) => {
      const script = requireScript(input, actor)
      const fields = hasBusinessEditor ? scripts.hostedAccountFields(script) : []
      return scripts.listAccounts(script.id).map(account => ({
        id: account.id, name: account.name, enabled: account.enabled === false ? '已停用' : '已启用',
        plan: account.planId ? store.get('plans', account.planId)?.name : undefined,
        config: account.accountConfig && typeof account.accountConfig === 'object'
          ? configMetrics(fields, account.accountConfig as Input, fields.map(field => field.key))
            .map(({ label, value }) => `${label}：${value}`).join(' · ') : undefined,
      }))
    },
    'hosted-access.history': (input, actor) => {
      const script = requireScript(input, actor)
      return store.recentRuns<Run>(script.id).map(runSummary)
    },
    'hosted-access.all-history': (input, actor) => allowedScripts(actor)
      .flatMap(script => store.recentRuns<Run>(script.id).map(runSummary))
      .filter(run => input.active !== true || run.rawStatus === 'running')
      .sort((a, b) => b.started.localeCompare(a.started)).slice(0, 200),
    'hosted-access.run-info': (input, actor) => [runSummary(requireRun(input, actor))],
    'hosted-access.run-timeline': (input, actor) => requireRun(input, actor).stages?.map(({ sequence, stage, taskLabel, status, at }) =>
      ({ sequence, stage: taskLabel ?? runStageLabels[stage], status: runStageStatusLabels[status], at })) ?? [],
  }, {
    'hosted-access.save-account': async (input, actor, isCurrent) => {
      const script = requireScript(input, actor, isCurrent)
      if (!hasBusinessEditor) throw new Error('当前托管服务版本不支持业务参数编辑')
      const { scriptId, accountId, ...values } = input
      if (typeof accountId !== 'string' || !scriptIdPattern.test(accountId)) throw new Error('请选择此托管的账号')
      try {
        await scripts.saveHostedAccount(script.id, accountId, values, () => { requireScript(input, actor, isCurrent) })
      } catch {
        throw new Error('无法保存业务参数，请核对设置后重试')
      }
    },
    'hosted-access.run': async (input, actor, isCurrent) => {
      const script = requireScript(input, actor, isCurrent)
      if (Object.keys(input).some(key => key !== 'scriptId')) throw new Error('立即运行使用已保存的托管配置')
      const mayStart = () => current(actor, isCurrent) && canRun(actor, script.id)
      if (!mayStart()) throw new Error('当前账号没有立即运行此托管的权限')
      const engine = scheduler()
      if (!engine) throw new Error('调度中心未启用或版本不支持此操作')
      const queue = { ...manualScriptQueue(script), executionTarget: script.executionTarget }
      try {
        await startManualRun(ctx, engine, queue, {}, mayStart)
      } catch {
        if (!mayStart()) throw new Error('当前账号没有立即运行此托管的权限')
        throw new Error('无法启动托管，请稍后重试或联系管理员检查配置')
      }
    },
  }, {
    page: {},
    queries: {
      'hosted-access.list': {}, 'hosted-access.all-history': {}, 'hosted-access.history': scriptRequirement,
      'hosted-access.config': scriptRequirement, 'hosted-access.accounts': scriptRequirement,
      'hosted-access.run-info': runRequirement, 'hosted-access.run-timeline': runRequirement,
    },
    actions: { 'hosted-access.save-account': scriptRequirement, 'hosted-access.run': scriptRequirement },
  })

  ui.pageRoutes(ctx, (path, actor) => {
    const runId = runPath.exec(path)?.[1]
    if (runId) {
      if (actor?.role !== 'user' || !access.allows(actor, forRun(runId))) return
      const run = getRun(runId)
      if (!run) return
      const queryInput = { id: runId }
      return { id: 'hosted-run-detail', path, nav: false, parent: `${root}/${run.scriptId}`, title: run.name, components: [
        { ...hostedHistoryTable, title: '本次运行', query: 'hosted-access.run-info', queryInput, rowActions: [] },
        { type: 'table', title: '运行步骤', query: 'hosted-access.run-timeline', queryInput, columns: [
          { key: 'sequence', label: '顺序' }, { key: 'stage', label: '阶段' }, { key: 'status', label: '状态' },
          { key: 'at', label: '时间' },
        ] },
      ] }
    }
    const scriptId = detailPattern.exec(path)?.[1] ?? (actor?.role === 'user' ? scriptPath.exec(path)?.[1] : undefined)
    if (!scriptId || !actor || !access.allows(actor, { scriptId })) return
    const script = scripts.get(scriptId)
    if (!script) return
    const components: Component[] = [
      { type: 'metrics', title: '托管配置', query: 'hosted-access.config', queryInput: { scriptId } },
      { type: 'table', title: '账号列表', query: 'hosted-access.accounts', queryInput: { scriptId }, columns: [
        { key: 'name', label: '账号备注' }, { key: 'plan', label: '任务计划' }, { key: 'enabled', label: '调度状态' }, { key: 'config', label: '账号配置' },
      ] },
    ]
    if (script.enabled !== false && canRun(actor, scriptId) && scheduler()) components.push({
      type: 'form', title: '立即运行', action: 'hosted-access.run', fixed: { scriptId },
      fields: [], submitLabel: '立即运行',
    })
    const fields = hasBusinessEditor ? scripts.hostedAccountFields(script) : []
    if (fields.length) for (const account of scripts.listAccounts(scriptId)) {
      components.push({
        type: 'form', title: `业务参数 · ${account.name}`, action: 'hosted-access.save-account', fields,
        fixed: { scriptId, accountId: account.id },
        initial: scripts.hostedAccountValues(fields, account),
        submitLabel: '保存业务参数',
      })
    }
    if (!components.some(component => component.action === 'hosted-access.save-account')) components.push({
      type: 'text', title: '业务参数', text: '此托管暂无可在此处编辑的业务参数。',
    })
    components.push({ ...hostedHistoryTable, query: 'hosted-access.history', queryInput: { scriptId } })
    return { id: 'my-hosted-detail', path: `${root}/${scriptId}`, nav: false, parent: root, title: script.name, components }
  }, { match(path) {
    const runId = runPath.exec(path)?.[1]
    if (runId) return forRun(runId)
    const scriptId = detailPattern.exec(path)?.[1] ?? scriptPath.exec(path)?.[1]
    return scriptId ? { scriptId } : undefined
  } })
  if (typeof ui.sharedPage === 'function') registerSharedHostedPages(ctx, ui, store, allowedScripts)
}
