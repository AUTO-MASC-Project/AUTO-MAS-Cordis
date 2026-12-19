import type { Context } from 'cordis'
import type { AccessPrincipal, AccessRequirement, AccessService } from './access.ts'
import type { AdapterCatalog } from './adapters.ts'
import type { Run, Runner, Script } from './execution.ts'
import { database as getDatabase } from './features.ts'
import { restoreRunAccountIds } from './hosted-run-history.ts'
import { manualScriptQueue, startManualRun } from './manual-run.ts'
import { runStageLabels, runStageStatusLabels } from './run-lifecycle.ts'
import type { Scheduler } from './scheduler.ts'
import type { ScriptManager } from './script-manager.ts'
import type { RunStorageQueries } from './storage.ts'
import { hostedHistoryTable, registerSharedHostedPages } from './shared-hosted-pages.ts'
import type { Component, Field, Input, Page, UiRegistry } from './ui.ts'

const root = '/my-hosted'
const scriptIdPattern = /^[\w-]+$/u
const detailPattern = /^\/my-hosted\/([\w-]+)$/u
const scriptPath = /^\/scripts\/([\w-]+)(?:\/edit)?$/u
const statuses: Record<Run['status'], string> = {
  running: '运行中', success: '已完成', error: '失败', cancelled: '已取消',
}

type HostedCapability = 'accounts.read' | 'accounts.edit' | 'accounts.run' | 'history.read'
function requirement(input: Input, capability: HostedCapability, needAccount = false): AccessRequirement | undefined {
  const { scriptId, accountId } = input
  if (typeof scriptId !== 'string' || !scriptIdPattern.test(scriptId)) return
  if (typeof accountId === 'string' && scriptIdPattern.test(accountId)) return { capability, scriptId, accountId }
  if (accountId === undefined && !needAccount) return { capability, scriptId }
}

function runSummary({ id, name, scriptId, accountId, status, started, finished }: Run) {
  return { id, name, scriptId, accountId, rawStatus: status, status: Object.hasOwn(statuses, status) ? statuses[status] : '未知', started, finished }
}

// Values these fields hold are secret, long or plugin-specific, so they are not shown as metrics.
const structured = (field: Field) => !!field.editor || ['password', 'textarea', 'json-object', 'json'].includes(field.kind ?? 'text')

function configMetrics(fields: Field[], values: Input, allowed?: readonly string[]) {
  return fields.flatMap(field => {
    if (!allowed?.includes(field.key) || structured(field)) return []
    const value = values[field.key]
    if (typeof value === 'boolean') return [{ label: field.label, value: value ? '是' : '否' }]
    if (typeof value !== 'string' && typeof value !== 'number' || value === '') return []
    return [{ label: field.label, value: field.options?.find(option => option.value === value)?.label ?? String(value) }]
  })
}

export async function registerHostedAccess(ctx: Context, runHistory: RunStorageQueries) {
  const ui = ctx.get('mas.ui') as UiRegistry
  const database = getDatabase(ctx)
  const scripts = ctx.get('mas.scripts') as ScriptManager
  const access = ctx.get('mas.access') as AccessService
  await restoreRunAccountIds(database)
  const adapters = () => ctx.get('mas.adapters') as AdapterCatalog | undefined
  const getRun = async (id: string) => {
    const runner = ctx.get('mas.runner') as Runner | undefined
    return runner ? runner.getAsync(id) : database.get('runs', id)
  }
  const allowedScripts = (actor?: AccessPrincipal, capability: HostedCapability = 'accounts.read') =>
    scripts.list().filter(script => access.allows(actor, { capability, scriptId: script.id }))
  const allowedAccounts = (actor?: AccessPrincipal, scriptId?: string, capability: HostedCapability = 'accounts.read') =>
    scripts.listAccounts(scriptId).filter(account => access.allows(actor, { capability, scriptId: account.scriptId, accountId: account.id }))
  const runRule = (run?: Run) => run && requirement(run, 'history.read', true)
  // Stored runs are read asynchronously, so the guard only checks the capability; requireRun checks the run's script and account.
  const runRequirement = (input: Input): AccessRequirement | undefined =>
    typeof input.id === 'string' && scriptIdPattern.test(input.id) ? { capability: 'history.read' } : undefined
  const scheduler = () => {
    const engine = ctx.get('mas.scheduler') as Scheduler | undefined
    return engine?.supportsGuardedManualStart && typeof engine.idleForManualStart === 'function' ? engine : undefined
  }
  const hasBusinessEditor = typeof scripts.hostedAccountFields === 'function' && typeof scripts.hostedAccountValues === 'function'
    && typeof scripts.saveHostedAccount === 'function'
  const current = (actor?: AccessPrincipal, isCurrent?: () => boolean) => actor?.role !== 'user' || isCurrent?.() !== false

  function requireScript(input: Input, actor: AccessPrincipal | undefined, capability: HostedCapability = 'accounts.read', isCurrent?: () => boolean): Script {
    const rule = requirement(input, capability, capability === 'accounts.edit' || capability === 'accounts.run')
    if (!actor || !rule?.scriptId || !current(actor, isCurrent) || !access.allows(actor, rule)) throw new Error('无法访问此托管')
    const script = scripts.get(rule.scriptId)
    if (!script || rule.accountId && scripts.getAccount(rule.accountId)?.scriptId !== script.id) throw new Error('无法访问此托管')
    return script
  }

  async function requireRun(input: Input, actor?: AccessPrincipal): Promise<Run> {
    const run = typeof input.id === 'string' && scriptIdPattern.test(input.id) ? await getRun(input.id) : undefined
    const rule = runRule(run)
    if (!run || !rule || !access.allows(actor, rule)) throw new Error('无法访问此运行记录')
    return run
  }

  async function history(actor: AccessPrincipal | undefined, scriptId: string, accountId?: string, active = false) {
    const accounts = allowedAccounts(actor, scriptId, 'history.read').filter(account => !accountId || account.id === accountId)
    if (!accounts.length) return []
    const ids = new Set(accounts.map(account => account.id))
    const rows = await runHistory.runHistory({ scriptId, accountIds: [...ids], status: active ? 'running' : undefined, limit: 200, offset: 0 }) as Run[]
    return rows.filter(run => run.scriptId === scriptId && run.accountId && ids.has(run.accountId)).map(runSummary)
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
    'hosted-access.config': async (input, actor) => {
      const script = requireScript(input, actor)
      const spec = adapters()?.get(script.adapter)
      const nameOf = async (collection: 'emulators' | 'games' | 'plans', id?: string) => id ? (await database.get(collection, id))?.name : undefined
      const config = script.adapterConfig && typeof script.adapterConfig === 'object' ? { ...script, ...script.adapterConfig } : script
      const [emulator, game, plan] = await Promise.all([nameOf('emulators', script.emulatorId), nameOf('games', script.gameId), nameOf('plans', script.planId)])
      return [
        { label: '专项类型', value: spec?.title ?? script.adapter },
        { label: '调度状态', value: script.enabled === false ? '已停用' : '已启用' },
        { label: '执行超时（秒）', value: script.timeoutSeconds ?? '默认值' },
        { label: '执行环境', value: script.executionTarget === 'desktop-session' ? '桌面分身' : '当前主机' },
        ...(script.emulatorId ? [{ label: '关联模拟器', value: emulator ?? '不可用' }] : []),
        ...(script.gameId ? [{ label: '关联游戏', value: game ?? '不可用' }] : []),
        ...(script.planId ? [{ label: '计划表', value: plan ?? '不可用' }] : []),
        ...configMetrics(spec?.scriptFields ?? [], config, spec?.hostedScriptFields),
      ]
    },
    'hosted-access.accounts': async (input, actor) => {
      const script = requireScript(input, actor)
      const fields = hasBusinessEditor ? scripts.hostedAccountFields(script) : []
      const accounts = allowedAccounts(actor, script.id).filter(account => !input.accountId || account.id === input.accountId)
      const planIds = [...new Set(accounts.flatMap(account => account.planId ? [account.planId] : []))]
      const plans = new Map((await Promise.all(planIds.map(id => database.get('plans', id)))).flatMap(plan => plan ? [[plan.id, plan.name]] : []))
      return accounts.map(account => ({
        id: account.id, name: account.name, enabled: account.enabled === false ? '已停用' : '已启用',
        plan: account.planId ? plans.get(account.planId) : undefined,
        config: account.accountConfig && typeof account.accountConfig === 'object'
          ? configMetrics(fields, account.accountConfig as Input, fields.map(field => field.key))
            .map(({ label, value }) => `${label}：${value}`).join(' · ') : undefined,
      }))
    },
    'hosted-access.history': (input, actor) => {
      const script = requireScript(input, actor, 'history.read')
      return history(actor, script.id, input.accountId as string | undefined)
    },
    'hosted-access.all-history': async (input, actor) => (await Promise.all(allowedScripts(actor, 'history.read')
      .map(script => history(actor, script.id, undefined, input.active === true)))).flat()
      .sort((a, b) => b.started.localeCompare(a.started)).slice(0, 200),
    'hosted-access.run-info': async (input, actor) => [runSummary(await requireRun(input, actor))],
    'hosted-access.run-logs': async (input, actor) => (await requireRun(input, actor)).logs ?? [],
    'hosted-access.run-timeline': async (input, actor) => (await requireRun(input, actor)).stages?.map(({ sequence, stage, taskLabel, status, at, progress }) =>
      ({ sequence, stage: taskLabel ?? runStageLabels[stage], status: runStageStatusLabels[status], at,
        ...progress ? { progress: progress.total === undefined ? String(progress.current) : `${progress.current}/${progress.total}` } : {} })) ?? [],
  }, {
    'hosted-access.save-account': async (input, actor, isCurrent) => {
      const script = requireScript(input, actor, 'accounts.edit', isCurrent)
      if (!hasBusinessEditor) throw new Error('当前托管服务版本不支持业务参数编辑')
      const { scriptId, accountId, ...values } = input
      if (typeof accountId !== 'string' || !scriptIdPattern.test(accountId)) throw new Error('请选择此托管的账号')
      try {
        await scripts.saveHostedAccount(script.id, accountId, values, () => { requireScript(input, actor, 'accounts.edit', isCurrent) })
      } catch {
        throw new Error('无法保存业务参数，请核对设置后重试')
      }
    },
    'hosted-access.run': async (input, actor, isCurrent) => {
      const script = requireScript(input, actor, 'accounts.run', isCurrent)
      if (Object.keys(input).some(key => key !== 'scriptId' && key !== 'accountId')) throw new Error('立即运行使用已保存的托管配置')
      const accountId = input.accountId as string
      const mayStart = () => {
        const account = scripts.getAccount(accountId)
        const target = scripts.get(script.id)
        return !!target && target.enabled !== false && account?.scriptId === script.id && account.enabled !== false
          && current(actor, isCurrent) && access.allows(actor, { capability: 'accounts.run', scriptId: script.id, accountId })
      }
      if (!mayStart()) throw new Error('当前账号没有立即运行此托管的权限')
      const engine = scheduler()
      if (!engine) throw new Error('调度中心未启用或版本不支持此操作')
      if (!engine.idleForManualStart()) throw new Error('调度忙碌，请等待当前任务结束')
      const queue = { ...manualScriptQueue(script), executionTarget: script.executionTarget }
      try {
        await startManualRun(ctx, engine, queue, { accountsByItem: new Map([[script.id, [accountId]]]), requireIdle: true }, mayStart)
      } catch {
        if (!mayStart()) throw new Error('当前账号没有立即运行此托管的权限')
        throw new Error('无法启动托管，请稍后重试或联系管理员检查配置')
      }
    },
  }, {
    page: { capability: 'accounts.read' },
    queries: {
      'hosted-access.list': { capability: 'accounts.read' }, 'hosted-access.all-history': { capability: 'history.read' },
      'hosted-access.history': input => requirement(input, 'history.read'),
      'hosted-access.config': input => requirement(input, 'accounts.read'), 'hosted-access.accounts': input => requirement(input, 'accounts.read'),
      'hosted-access.run-info': runRequirement, 'hosted-access.run-timeline': runRequirement, 'hosted-access.run-logs': runRequirement,
    },
    actions: { 'hosted-access.save-account': input => requirement(input, 'accounts.edit', true),
      'hosted-access.run': input => requirement(input, 'accounts.run', true) },
  })

  ui.pageRoutes(ctx, (path, actor) => {
    const scriptId = detailPattern.exec(path)?.[1] ?? (actor?.role === 'user' && !access.allows(actor, { capability: 'workspace.manage' })
      ? scriptPath.exec(path)?.[1] : undefined)
    if (!scriptId || !actor || !access.allows(actor, { capability: 'accounts.read', scriptId })) return
    const script = scripts.get(scriptId)
    if (!script) return
    const components: Component[] = [
      { type: 'metrics', title: '托管配置', query: 'hosted-access.config', queryInput: { scriptId } },
      { type: 'table', title: '账号列表', query: 'hosted-access.accounts', queryInput: { scriptId }, columns: [
        { key: 'name', label: '账号备注' }, { key: 'plan', label: '计划表' }, { key: 'enabled', label: '调度状态' }, { key: 'config', label: '账号配置' },
      ] },
    ]
    const fields = hasBusinessEditor ? scripts.hostedAccountFields(script) : []
    const idle = scheduler()?.idleForManualStart()
    for (const account of allowedAccounts(actor, scriptId)) {
      const target = { scriptId, accountId: account.id }
      if (script.enabled !== false && account.enabled !== false && idle !== undefined && access.allows(actor, { capability: 'accounts.run', ...target })) {
        components.push(idle
          ? { type: 'form', title: `立即运行 · ${account.name}`, action: 'hosted-access.run', fixed: target, fields: [], submitLabel: '立即运行' }
          : { type: 'text', title: `立即运行 · ${account.name}`, text: '调度忙碌，请等待当前任务结束。' })
      }
      if (fields.length && access.allows(actor, { capability: 'accounts.edit', ...target })) components.push({
        type: 'form', title: `业务参数 · ${account.name}`, action: 'hosted-access.save-account', fields,
        fixed: target,
        initial: scripts.hostedAccountValues(fields, account),
        submitLabel: '保存业务参数',
      })
    }
    if (!components.some(component => component.action === 'hosted-access.save-account')) components.push({
      type: 'text', title: '业务参数', text: '此托管暂无可在此处编辑的业务参数。',
    })
    if (access.allows(actor, { capability: 'history.read', scriptId })) {
      components.push({ ...hostedHistoryTable, query: 'hosted-access.history', queryInput: { scriptId } })
    }
    return { id: 'my-hosted-detail', path: `${root}/${scriptId}`, nav: false, parent: root, title: script.name, components }
  }, { match(path) {
    const scriptId = detailPattern.exec(path)?.[1] ?? scriptPath.exec(path)?.[1]
    return scriptId ? { capability: 'accounts.read', scriptId } : undefined
  } })
  if (typeof ui.sharedPage === 'function') registerSharedHostedPages(ctx, ui, database, allowedScripts, allowedAccounts)
}
