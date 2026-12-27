import type { Context } from 'cordis'
import { initiatorOf, type AccessPrincipal, type AccessRequirement, type AccessService } from './access.ts'
import { accountForm, canEditForm } from './account-form.ts'
import { operatorLevel } from './access-policy.ts'
import type { AdapterCatalog } from './adapters.ts'
import type { Account, Run, Runner, Script } from './execution.ts'
import { database as getDatabase } from './features.ts'
import { restoreRunAccountIds } from './hosted-run-history.ts'
import { manualScriptQueue, startManualRun } from './manual-run.ts'
import type { NotificationService } from './notifications/service.ts'
import { ownPlanAvailable } from './plan-access.ts'
import { runStageLabels, runStageStatusLabels } from './run-lifecycle.ts'
import type { Scheduler } from './scheduler.ts'
import type { ScriptManager } from './script-manager.ts'
import type { RunStorageQueries } from './storage.ts'
import { hostedHistoryTable, hostedTable, registerSharedHostedPages } from './shared-hosted-pages.ts'
import type { Component, Input, Page, UiRegistry } from './ui.ts'
import { textParams } from './operations.ts'
import { Schema } from './schema.ts'

/** The pages a login account sees its granted game accounts on (docs/contracts/access.md). */

const root = '/my-hosted'
const idPattern = /^[\w-]+$/u
const accountPath = /^\/my-hosted\/([\w-]+)(\/edit)?$/u
const statuses: Record<Run['status'], string> = {
  running: '运行中', success: '已完成', error: '失败', cancelled: '已取消',
}

function runSummary({ id, name, scriptId, accountId, status, started, finished }: Run) {
  return { id, name, scriptId, accountId, rawStatus: status, status: Object.hasOwn(statuses, status) ? statuses[status] : '未知', started, finished }
}

/** The account an operation names; undefined refuses input that names none. */
function accountRule(input: Input, permit?: 'run'): AccessRequirement | undefined {
  const { scriptId, accountId } = input
  if (typeof scriptId !== 'string' || !idPattern.test(scriptId) || typeof accountId !== 'string' || !idPattern.test(accountId)) return
  return { level: 2, scriptId, accountId, permit }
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
  const owns = (actor: AccessPrincipal | undefined, account: Account, permit?: 'edit' | 'run') =>
    access.allows(actor, { level: 2, scriptId: account.scriptId, accountId: account.id, permit })
  const allowedAccounts = (actor?: AccessPrincipal, scriptId?: string) => scripts.listAccounts(scriptId).filter(account => owns(actor, account))
  const allowedScripts = (actor?: AccessPrincipal) => scripts.list().filter(script => access.allows(actor, { level: 2, scriptId: script.id }))
  // Stored runs are read asynchronously, so the guard only checks the level; requireRun checks the run's script and account.
  const runRequirement = (input: Input): AccessRequirement | undefined =>
    typeof input.id === 'string' && idPattern.test(input.id) ? { level: 2 } : undefined
  const scheduler = () => {
    const engine = ctx.get('mas.scheduler') as Scheduler | undefined
    return engine?.supportsGuardedManualStart && typeof engine.idleForManualStart === 'function' ? engine : undefined
  }

  function requireAccount(input: Input): { script: Script; account: Account } {
    const account = typeof input.accountId === 'string' ? scripts.getAccount(input.accountId) : undefined
    const script = account && scripts.get(account.scriptId)
    if (!account || !script || script.id !== input.scriptId) throw new Error('无法访问此账号')
    return { script, account }
  }

  async function requireRun(input: Input, actor?: AccessPrincipal): Promise<Run> {
    const run = typeof input.id === 'string' && idPattern.test(input.id) ? await getRun(input.id) : undefined
    const rule = run && accountRule(run)
    if (!run || !rule || !access.allows(actor, rule)) throw new Error('无法访问此运行记录')
    return run
  }

  async function history(actor: AccessPrincipal | undefined, scriptId: string, accountId?: string, active = false) {
    const ids = new Set(allowedAccounts(actor, scriptId).flatMap(account => !accountId || account.id === accountId ? [account.id] : []))
    if (!ids.size) return []
    const rows = await runHistory.runHistory({ scriptId, accountIds: [...ids], status: active ? 'running' : undefined, limit: 200, offset: 0 }) as Run[]
    return rows.filter(run => run.scriptId === scriptId && run.accountId && ids.has(run.accountId)).map(runSummary)
  }

  type AccountRow = { id: string; scriptId: string; name: string; enabled: boolean; plan?: string; remaining: string; proxied: number; lastStatus: string; lastRunAt?: string }
  /** The rows of the administrator's account list, limited to the caller's accounts. */
  async function accountRows(actor: AccessPrincipal | undefined, scriptId?: string) {
    const allowed = new Set(allowedAccounts(actor, scriptId).map(account => account.id))
    if (!allowed.size) return []
    const rows = await ui.queries.get('accounts.list')?.({ scriptId }) as AccountRow[] | undefined
    return rows?.filter(row => allowed.has(row.id)) ?? []
  }

  const available = (script: Script, enabled: boolean) => script.enabled === false ? '托管已停用' : enabled ? '参与调度' : '已停用'

  /** Whether scheduled runs of the account take place today and which plan decides that. */
  function today(script: Script, account: Account) {
    const target: Script = { ...script, accountId: account.id, accountConfig: account.accountConfig }
    try {
      const { run, sources } = scripts.plans.resolve(target)
      const names = sources.map(source => source.name).join('、')
      return run ? names || '按账号设置运行' : `今天不运行${names && `（${names}）`}`
    } catch { return '计划不可用' }
  }

  const page: Page = { id: 'my-hosted', path: root, title: '我的账号', icon: 'scripts', level: 2,
    description: '查看由管理员代为运行的游戏账号，调整自己账号的设置。',
    // Most owners have a single account, so the list would only be in the way.
    open: actor => {
      if (!actor || actor.level >= operatorLevel) return
      const accounts = allowedAccounts(actor)
      return accounts.length === 1 ? `${root}/${accounts[0].id}` : undefined
    },
    components: [{ ...hostedTable, title: '账号列表' }] }

  ui.scope(ctx, page, {
    'hosted-access.list': async (_input, actor) => (await accountRows(actor)).flatMap(row => {
      const script = scripts.get(row.scriptId)
      return script && idPattern.test(row.id) ? [{ id: row.id, name: row.name, script: script.name,
        adapter: adapters()?.get(script.adapter)?.title ?? script.adapter, availability: available(script, row.enabled),
        lastStatus: row.lastStatus, lastRunAt: row.lastRunAt, remaining: row.remaining }] : []
    }),
    'hosted-access.overview': async (input, actor) => {
      const { script, account } = requireAccount(input)
      const row = (await accountRows(actor, script.id)).find(item => item.id === account.id)
      if (!row) throw new Error('无法访问此账号')
      return [
        { label: '调度状态', value: available(script, row.enabled) }, { label: '上次状态', value: row.lastStatus },
        { label: '上次运行', value: row.lastRunAt ? new Date(row.lastRunAt).toLocaleString('zh-CN', { hour12: false }) : '尚未运行' },
        { label: '今日代理次数', value: row.proxied }, { label: '剩余天数', value: row.remaining }, { label: '今日计划', value: today(script, account) },
      ]
    },
    'hosted-access.history': (input, actor) => {
      const { script, account } = requireAccount(input)
      return history(actor, script.id, account.id)
    },
    'hosted-access.all-history': async (input, actor) => (await Promise.all(allowedScripts(actor)
      .map(script => history(actor, script.id, undefined, input.active === true)))).flat()
      .sort((a, b) => b.started.localeCompare(a.started)).slice(0, 200),
    'hosted-access.run-info': async (input, actor) => [runSummary(await requireRun(input, actor))],
    'hosted-access.run-logs': async (input, actor) => (await requireRun(input, actor)).logs ?? [],
    'hosted-access.run-timeline': async (input, actor) => (await requireRun(input, actor)).stages?.map(({ sequence, stage, taskLabel, status, at, progress }) =>
      ({ sequence, stage: taskLabel ?? runStageLabels[stage], status: runStageStatusLabels[status], at,
        ...progress ? { progress: progress.total === undefined ? String(progress.current) : `${progress.current}/${progress.total}` } : {} })) ?? [],
  }, {
    'hosted-access.run': async (input, actor, isCurrent) => {
      const { script, account: { id: accountId } } = requireAccount(input)
      if (Object.keys(input).some(key => key !== 'scriptId' && key !== 'accountId')) throw new Error('立即运行使用已保存的账号设置')
      const mayStart = () => {
        const account = scripts.getAccount(accountId)
        const target = scripts.get(script.id)
        return !!target && target.enabled !== false && account?.scriptId === script.id && account.enabled !== false
          && isCurrent?.() !== false && owns(actor, account, 'run')
      }
      if (!mayStart()) throw new Error('当前账号没有立即运行的权限，或已停用')
      const engine = scheduler()
      if (!engine) throw new Error('调度中心未启用或版本不支持此操作')
      if (!engine.idleForManualStart()) throw new Error('调度忙碌，请等待当前任务结束')
      const queue = { ...manualScriptQueue(script), executionTarget: script.executionTarget }
      try {
        await startManualRun(ctx, engine, queue, { accountsByItem: new Map([[script.id, [accountId]]]), requireIdle: true, initiator: initiatorOf(actor) }, mayStart)
      } catch {
        if (!mayStart()) throw new Error('当前账号没有立即运行的权限，或已停用')
        throw new Error('无法启动，请稍后重试或联系管理员检查配置')
      }
    },
  }, {
    level: 2,
    // The history pages show these to accounts that own single game accounts.
    shared: ['hosted-access.list', 'hosted-access.all-history', 'hosted-access.run-info', 'hosted-access.run-logs', 'hosted-access.run-timeline'],
    queries: {
      'hosted-access.overview': input => accountRule(input), 'hosted-access.history': input => accountRule(input),
      'hosted-access.run-info': runRequirement, 'hosted-access.run-timeline': runRequirement, 'hosted-access.run-logs': runRequirement,
    },
    actions: { 'hosted-access.run': input => accountRule(input, 'run') },
    operations: {
      'hosted-access.list': { name: '列出我的账号', description: '自己能访问的游戏账号和它们的状态。', output: '账号列表' },
      'hosted-access.overview': { name: '查看账号概况', description: '调度状态、上次结果、剩余天数和今日计划。', params: textParams({ scriptId: '托管 ID', accountId: '账号 ID' }), listedFrom: 2 },
      'hosted-access.history': { name: '查询账号的运行记录', params: textParams({ scriptId: '托管 ID', accountId: '账号 ID' }), output: '最近 200 条', listedFrom: 2 },
      'hosted-access.all-history': { name: '查询我的运行记录', description: '自己全部账号的运行记录，最新的在前。', params: Schema.object({ active: Schema.boolean().description('只看正在运行的') }), output: '最近 200 条' },
      'hosted-access.run-info': { name: '查看一次运行', params: textParams({ id: '运行 ID' }), listedFrom: 2 },
      'hosted-access.run-logs': { name: '读取运行日志', params: textParams({ id: '运行 ID' }), output: '日志行', listedFrom: 2 },
      'hosted-access.run-timeline': { name: '读取运行步骤', params: textParams({ id: '运行 ID' }), output: '步骤列表', listedFrom: 2 },
      'hosted-access.run': { name: '立即运行', description: '用已保存的设置运行自己的一个账号。需要管理员允许立即运行，并且当前没有别的任务。', params: textParams({ scriptId: '托管 ID', accountId: '账号 ID' }), effect: 'run', listedFrom: 2 },
    },
  })

  ui.pageRoutes(ctx, (path, actor) => {
    const [, accountId, edit] = accountPath.exec(path) ?? []
    const account = accountId ? scripts.getAccount(accountId) : undefined
    const script = account && scripts.get(account.scriptId)
    const catalog = adapters()
    if (!account || !script || !actor || !owns(actor, account)) return
    const base = `${root}/${account.id}`
    const target = { scriptId: script.id, accountId: account.id }
    const mayEdit = owns(actor, account, 'edit')
    const form = catalog && mayEdit ? accountForm({ ui, adapters: catalog, scripts,
      notifications: ctx.get('mas.notifications') as NotificationService | undefined }, script, account, actor.level) : undefined
    const editable = !!form && canEditForm(form, actor.level)
    if (edit) return editable ? { id: 'my-hosted-edit', path, nav: false, parent: base, title: '账号设置', description: account.name,
      links: [{ label: '返回', href: base }], components: [{ ...form, successHref: base }] } : undefined

    const components: Component[] = [{ type: 'metrics', title: '账号概览', query: 'hosted-access.overview', queryInput: target }]
    const idle = scheduler()?.idleForManualStart()
    if (script.enabled !== false && account.enabled !== false && idle !== undefined && owns(actor, account, 'run')) {
      components.push(idle
        ? { type: 'form', title: '立即运行', action: 'hosted-access.run', fixed: target, fields: [], submitLabel: '立即运行' }
        : { type: 'text', title: '立即运行', text: '调度忙碌，请等待当前任务结束。' })
    }
    const plans = ui.actions.has('plans.own.create') && ownPlanAvailable(scripts.plans, script.adapter, actor.level)
    const plan = plans && account.planId ? scripts.plans.get(account.planId) : undefined
    const own = plan?.accountId === account.id ? plan : undefined
    if (plans && !own && mayEdit) components.push({
      type: 'form', title: '我的计划', action: 'plans.own.create', fixed: target, fields: [], successHref: '/plans/{id}',
      text: plan ? `目前使用「${plan.name}」。建立自己的计划后，会以它的内容为起点，之后的修改只影响这个账号。`
        : '按星期或指定日期安排不同的内容，也可以让某一天不运行。', submitLabel: plan ? '复制为我的计划' : '建立我的计划',
    })
    components.push({ ...hostedHistoryTable, query: 'hosted-access.history', queryInput: target })
    const single = actor.level < operatorLevel && allowedAccounts(actor).length === 1
    return { id: 'my-hosted-detail', path: base, nav: false, ...single ? {} : { parent: root }, title: account.name, description: script.name,
      links: [...editable ? [{ label: '账号设置', href: `${base}/edit`, primary: true }] : [], ...own ? [{ label: '我的计划', href: `/plans/${own.id}` }] : []], components }
  }, { match(path) {
    const account = scripts.getAccount(accountPath.exec(path)?.[1] ?? '')
    return account && { level: 2, scriptId: account.scriptId, accountId: account.id }
  } })
  registerSharedHostedPages(ctx, ui, database, allowedScripts, allowedAccounts)
}
