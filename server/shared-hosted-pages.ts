import type { Context } from 'cordis'
import type { AccessPrincipal } from './access.ts'
import { publishedNodeCollection } from './blockly.ts'
import type { Account, Script } from './execution.ts'
import type { MasDatabase } from './database.ts'
import { pageGrantId, type Component, type UiRegistry } from './ui.ts'
import { isWorkflow, walkStatements, type WorkflowStatement } from './workflow-model.ts'

export const hostedHistoryTable: Component = {
  type: 'table', title: '运行记录', query: 'hosted-access.all-history',
  columns: [{ key: 'name', label: '运行名称' }, { key: 'status', label: '状态' },
    { key: 'started', label: '开始时间' }, { key: 'finished', label: '结束时间' }],
  rowActions: [{ label: '查看详情', href: '/history/run/{id}' }],
}

export const hostedTable: Component = {
  type: 'table', title: '已授权账号', query: 'hosted-access.list',
  columns: [{ key: 'name', label: '账号' }, { key: 'script', label: '托管' }, { key: 'adapter', label: '专项类型' },
    { key: 'availability', label: '调度状态' }, { key: 'lastStatus', label: '上次状态' }, { key: 'lastRunAt', label: '上次运行' },
    { key: 'remaining', label: '剩余天数' }],
  rowActions: [{ label: '查看账号', href: '/my-hosted/{id}' }],
}

const projectTable = (title: string, query: string): Component => ({
  type: 'table', title, query, columns: [{ key: 'name', label: '名称' }, { key: 'availability', label: '状态' }],
})

export function registerSharedHostedPages(ctx: Context, ui: UiRegistry, database: MasDatabase, allowedScripts: (actor?: AccessPrincipal) => Script[],
  allowedAccounts: (actor?: AccessPrincipal) => Account[]) {
  ui.standIn(ctx, 'scripts', [hostedTable])
  ui.standIn(ctx, 'dashboard', [hostedTable, hostedHistoryTable])
  ui.standIn(ctx, 'queues', [{ ...hostedHistoryTable, title: '运行中', queryInput: { active: true } }, hostedHistoryTable])
  ui.standIn(ctx, 'emulators', [projectTable('关联模拟器', 'shared-access.emulators')])
  ui.standIn(ctx, 'games', [projectTable('关联游戏', 'shared-access.games')])
  ui.standIn(ctx, 'plans', [projectTable('关联计划表', 'shared-access.plans')])
  ui.standIn(ctx, 'settings', [{ type: 'metrics', title: 'Runtime 连接状态', query: 'shared-access.runtime' }])
  ui.standIn(ctx, 'community', [{
    type: 'table', title: '支持的游戏', query: 'shared-access.community', columns: [{ key: 'label', label: '游戏' }],
  }])
  ui.standIn(ctx, 'workflows', [{
    type: 'table', title: '关联工作流', query: 'shared-access.workflows', columns: [
      { key: 'name', label: '名称' }, { key: 'nodes', label: '节点数' }, { key: 'timed', label: '定时调度' },
    ],
  }])
  ui.standIn(ctx, 'blockly', [{
    type: 'table', title: '已发布节点', query: 'shared-access.blockly', columns: [
      { key: 'name', label: '节点名称' }, { key: 'version', label: '版本' },
    ],
  }])
  ui.standIn(ctx, 'market', [{
    type: 'table', title: '插件目录', query: 'shared-access.market', fields: [{ key: 'search', label: '插件名称' }],
    submitLabel: '搜索', columns: [
      { key: 'name', label: '插件' }, { key: 'version', label: '版本' }, { key: 'description', label: '说明' },
    ],
  }])
  ui.standIn(ctx, 'access', [hostedTable])
  ui.standIn(ctx, 'plugins', [{
    type: 'table', title: '插件状态', query: 'shared-access.plugins', columns: [
      { key: 'name', label: '插件' }, { key: 'version', label: '版本' }, { key: 'status', label: '状态' },
    ],
  }])

  async function profiles(collection: 'emulators' | 'games' | 'plans', ids: (string | undefined)[]) {
    const rows = await Promise.all([...new Set(ids)].map(async id => id ? database.get(collection, id) : undefined))
    return rows.flatMap(profile => profile
      ? [{ id: profile.id, name: profile.name, availability: 'enabled' in profile && profile.enabled === false ? '已停用' : '可用' }] : [])
  }

  ui.scope(ctx, undefined, {
    'shared-access.emulators': (_input, actor) => {
      const scripts = allowedScripts(actor)
      const defaults = new Map(scripts.map(script => [script.id, script.emulatorId]))
      return profiles('emulators', allowedAccounts(actor).map(account => account.emulatorId || defaults.get(account.scriptId)))
    },
    'shared-access.games': (_input, actor) => {
      const scripts = allowedScripts(actor)
      const defaults = new Map(scripts.map(script => [script.id, script.gameId]))
      return profiles('games', [...scripts.map(script => script.gameId), ...allowedAccounts(actor).map(account => account.gameId || defaults.get(account.scriptId))])
    },
    // Plans bound to the actor's scripts and accounts, read-only (docs/contracts/plans.md §2.11).
    'shared-access.plans': (_input, actor) => profiles('plans', [...allowedScripts(actor).map(script => script.planId),
      ...allowedAccounts(actor).map(account => account.planId)]),
    'shared-access.runtime': async () => {
      const rows = await ui.queries.get('settings.runtime')?.({}) as Array<{ label: string; value?: string | number }> | undefined
      return rows?.filter(({ label }) => label === '监听端口' || label === '控制台认证') ?? []
    },
    'shared-access.community': () => ui.queries.get('community.calendar.games')?.({}) ?? [],
    'shared-access.workflows': async (_input, actor) => {
      const accounts = new Map(allowedAccounts(actor).map(account => [account.id, account.scriptId]))
      return (await database.list('workflows')).filter(isWorkflow).flatMap(workflow => {
        const statements: WorkflowStatement[] = []
        for (const thread of workflow.program.threads) walkStatements(thread.body, statement => { statements.push(statement) })
        const hosted = statements.filter(statement => statement.kind === 'run-script')
        // Only workflows made entirely of the actor's own accounts are listed.
        if (!hosted.length || statements.some(statement => statement.kind === 'call-node' || statement.kind === 'plugin')
          || hosted.some(statement => !statement.accountId || accounts.get(statement.accountId) !== statement.scriptId)) return []
        const timed = workflow.program.threads.some(thread => thread.trigger.kind === 'schedule')
        return [{ id: workflow.id, name: workflow.name, nodes: statements.length, timed: !timed ? '无' : workflow.enabled ? '已启用' : '未启用' }]
      })
    },
    'shared-access.blockly': async () => (await database.list(publishedNodeCollection))
      .map(({ id, name, version }) => ({ id, name, version })),
    'shared-access.market': async input => {
      const result = await ui.queries.get('market.search')?.({ search: input.search }) as { items: Array<{ name: string; version: string; description?: string }> } | undefined
      return result?.items.map(({ name, version, description }) => ({ id: name, name, version, description })) ?? []
    },
    'shared-access.plugins': async () => {
      const rows = await ui.queries.get('plugins.list')?.({}) as Array<{ id: string; label?: string; name: string; version?: string; status: string }> | undefined
      return rows?.map(({ id, label, name, version, status }) => ({ id, name: label ?? name, version, status })) ?? []
    },
  }, {}, {
    queries: {
      'shared-access.emulators': { routeId: pageGrantId('emulators') },
      'shared-access.games': { routeId: pageGrantId('games') },
      'shared-access.plans': { routeId: pageGrantId('plans') },
      'shared-access.runtime': { routeId: pageGrantId('settings') },
      'shared-access.community': { routeId: pageGrantId('community') },
      'shared-access.workflows': { routeId: pageGrantId('workflows') },
      'shared-access.blockly': { routeId: pageGrantId('blockly') },
      'shared-access.market': { routeId: pageGrantId('market') },
      'shared-access.plugins': { routeId: pageGrantId('plugins') },
    },
  })
}
