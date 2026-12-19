import type { Context } from 'cordis'
import { capabilityLabels, guestQueueRoute, readCapabilities, readLevel } from './access-policy.ts'
import type { AccessPreset, AccessService } from './access.ts'
import { confirmHistoryOwnership, historyOwnershipCandidates } from './hosted-run-history.ts'
import { primaryAccountId, type WebAuth } from './auth.ts'
import { columns, database as getDatabase, field, text, ui } from './features.ts'
import type { ScriptManager } from './script-manager.ts'
import type { SettingsService } from './settings.ts'
import type { RunStorageQueries } from './storage.ts'
import type { Component, FieldOption, Input, Page } from './ui.ts'

const accessPath = '/settings/accounts'
const settingsAccessPath = '/settings/access'
const accountPath = `${accessPath}/users`
const presetPath = `${accessPath}/levels`
const guestPath = `${accessPath}/guest`
const historyPath = `${accessPath}/history`
const manage = { capability: 'access.manage' } as const
const password = field('password', '密码', { kind: 'password', required: true })

function accessSubpage(path: string) {
  const match = /^(?:\/settings\/accounts|\/access)(?:\/(guest|history(?:\/[\w-]+)?|levels\/[1-5]|users\/[\w-]+))?$/u.exec(path)
  return match && (match[1] ?? '')
}

function readPassword(input: Input) {
  if (typeof input.password !== 'string' || !input.password) throw new Error('请输入密码')
  return input.password
}

function readBoolean(input: Input, key: string) {
  const value = input[key]
  if (typeof value !== 'boolean') throw new Error('请选择有效的开关状态')
  return value
}

function accountWidgets(userId: string, level: number): Component[] {
  const fixed = { userId }
  const widgets: Component[] = [
    { type: 'form', title: '权限等级', action: 'access.account.level', fixed, initial: { level: String(level) },
      submitLabel: '保存等级', fields: [
        field('level', '等级', { kind: 'select', source: 'access.levels.options', required: true }),
      ] },
    { type: 'form', title: '重置登录密码', action: 'access.account.reset-password', fixed,
      submitLabel: '重置密码', fields: [password] },
    { type: 'table', title: '已授权的游戏账号', query: 'access.hosted.list', queryInput: fixed,
      columns: columns(['name', '托管'], ['accountName', '游戏账号'], ['runNowLabel', '立即运行权限']), rowActions: [
        { id: 'access.hosted.enable-run', label: '允许立即运行', visibleWhen: { key: 'canEnableRun', equals: true } },
        { id: 'access.hosted.disable-run', label: '取消立即运行', visibleWhen: { key: 'runNow', equals: true } },
        { id: 'access.hosted.revoke', label: '回收账号授权' },
      ] },
    { type: 'form', title: '授权游戏账号', action: 'access.hosted.grant', fixed, submitLabel: '添加账号授权', fields: [
      field('scriptId', '托管', { kind: 'select', source: 'access.hosted.options', required: true }),
      field('accountId', '游戏账号', { kind: 'select', source: 'access.hosted.account-options', sourceBy: 'scriptId', required: true }),
      field('runNow', '允许立即运行', { kind: 'boolean', default: false }),
    ] },
  ]
  if (level === 1) {
    widgets.push({ type: 'choices', title: '可见页面', items: [{ label: '游客访问设置', href: guestPath }] })
    return widgets
  }
  widgets.push(
    { type: 'table', title: '已放行页面', query: 'access.routes.list', queryInput: fixed,
      columns: columns(['title', '页面'], ['path', '地址']), rowActions: [{ id: 'access.routes.revoke', label: '回收页面授权' }] },
    { type: 'form', title: '放行页面', action: 'access.routes.grant', fixed, submitLabel: '放行页面', fields: [
      field('routeId', '可授权页面', { kind: 'select', source: 'access.routes.options', required: true,
        hint: '页面数据和操作遵循当前等级与游戏账号授权。' }),
    ] },
  )
  return widgets
}

function presetWidget(preset: AccessPreset): Component {
  return {
    type: 'form', title: '等级设置', action: 'access.levels.save', fixed: { level: preset.level },
    initial: { name: preset.name, capabilities: preset.capabilities, allAccounts: preset.allAccounts },
    submitLabel: '保存权限等级', fields: [
      field('name', '等级名称', { required: true }),
      field('capabilities', '允许的操作', { kind: 'multiselect', ordered: false,
        options: Object.entries(capabilityLabels).map(([value, label]) => ({ value, label })) }),
      field('allAccounts', '管理全部托管账号', { kind: 'boolean',
        hint: '启用后，账号操作适用于所有现有和新增的游戏账号。关闭时按登录账号逐项授权。' }),
    ],
  }
}

export function registerAccessPages(ctx: Context, history: RunStorageQueries) {
  const registry = ui(ctx)
  const auth = ctx.get('mas.auth') as WebAuth
  const access = ctx.get('mas.access') as AccessService
  const database = getDatabase(ctx)
  // Page routes resolve synchronously, so they read game accounts from the script manager when it runs.
  const gameAccount = (id: string) => (ctx.get('mas.scripts') as ScriptManager | undefined)?.getAccount(id)

  function account(id: string) {
    if (id !== primaryAccountId) return auth.account(id)
  }

  function requireAccount(input: Input, key = 'userId') {
    const userId = text(input, key, '账号')
    if (!account(userId)) throw new Error('登录账号不存在')
    return userId
  }

  function grantIds(input: Input) {
    return { userId: requireAccount(input), scriptId: text(input, 'scriptId', '托管'), accountId: text(input, 'accountId', '游戏账号') }
  }

  async function setRunPermission(input: Input, runNow: boolean) {
    const { userId, scriptId, accountId } = grantIds(input)
    if (!access.listHostedGrants(userId).some(grant => grant.scriptId === scriptId && grant.accountId === accountId)) {
      throw new Error('游戏账号授权已被回收')
    }
    await access.setHostedGrant(userId, scriptId, accountId, { runNow })
  }

  const guestRoutes = () => registry.delegatedRoutes().filter(route => route.id.startsWith('page:'))
  const queries = {
    'access.history.candidates': async () => (await historyOwnershipCandidates(database, history))
      .map(({ records, ...group }) => ({ ...group, count: records.length })),
    'access.history.records': async (input: Input) => {
      const accountId = text(input, 'accountId', '游戏账号')
      const group = (await historyOwnershipCandidates(database, history)).find(group => group.accountId === accountId)
      return group?.records.map(({ id, name, started }) => ({ runId: id, name, started, accountId, revision: group.revision })) ?? []
    },
    'access.accounts': () => auth.listAccounts().filter(({ id }) => id !== primaryAccountId)
      .map(({ id, username, enabled }) => {
        const level = access.accountLevel(id)
        return { id, username, enabled, levelName: `${level} 级 · ${access.preset(level).name}` }
      }),
    'access.levels': () => access.presets().map(({ level, name, capabilities, allAccounts }) => ({
      level, name, permissions: capabilities.map(cap => capabilityLabels[cap]).join('、') || '无',
      scope: allAccounts ? '全部账号' : '逐账号分配',
    })),
    'access.hosted.list': async (input: Input) => {
      const userId = requireAccount(input)
      return Promise.all(access.listHostedGrants(userId).map(async ({ scriptId, accountId, runNow }) => {
        const [script, gameAccount] = await Promise.all([database.get('scripts', scriptId), database.get('accounts', accountId)])
        const exists = !!script && gameAccount?.scriptId === scriptId
        return { userId, scriptId, accountId, runNow, canEnableRun: exists && !runNow,
          name: script?.name ?? `已删除的托管（${scriptId}）`,
          accountName: exists ? gameAccount.name : `已移除的游戏账号（${accountId}）`, runNowLabel: runNow ? '允许' : '不允许' }
      }))
    },
    'access.routes.list': (input: Input) => {
      const userId = requireAccount(input)
      const routes = new Map(registry.delegatedRoutes().map(route => [route.id, route]))
      return access.listRouteGrants(userId).map(routeId => {
        const route = routes.get(routeId)
        return { userId, routeId, title: route?.title ?? `当前不可用（${routeId}）`, path: route?.path }
      })
    },
  }
  const actions = {
    'access.history.confirm': (input: Input) => confirmHistoryOwnership(database, history,
      text(input, 'accountId', '游戏账号'), text(input, 'revision', '候选版本'), input.runId === undefined ? undefined : text(input, 'runId', '运行记录')),
    'access.account.create': (input: Input) => auth.createAccount({ username: text(input, 'username', '用户名'), password: readPassword(input) }),
    'access.account.toggle': (input: Input) => auth.setAccountEnabled(requireAccount(input, 'id'), readBoolean(input, 'value')),
    'access.account.level': (input: Input) => access.setAccountLevel(requireAccount(input), readLevel(input.level)),
    'access.account.reset-password': (input: Input) => auth.resetAccountPassword(requireAccount(input), readPassword(input)),
    'access.levels.save': (input: Input) => access.setPreset({
      level: readLevel(input.level), name: text(input, 'name', '等级名称'),
      capabilities: readCapabilities(input.capabilities), allAccounts: readBoolean(input, 'allAccounts'),
    }),
    'access.guest.save': (input: Input) => {
      const routes = input.routes
      const available = new Set([...guestRoutes().map(route => route.id), ...access.guestSettings().routes])
      if (!Array.isArray(routes) || !routes.every(route => typeof route === 'string' && available.has(route))) throw new Error('请选择可用的游客页面')
      return access.setGuestSettings(!readBoolean(input, 'requireLogin'), routes)
    },
    'access.hosted.grant': (input: Input) => {
      const { userId, scriptId, accountId } = grantIds(input)
      return access.setHostedGrant(userId, scriptId, accountId, { runNow: input.runNow === undefined ? false : readBoolean(input, 'runNow') })
    },
    'access.hosted.enable-run': (input: Input) => setRunPermission(input, true),
    'access.hosted.disable-run': (input: Input) => setRunPermission(input, false),
    'access.hosted.revoke': (input: Input) => {
      const { userId, scriptId, accountId } = grantIds(input)
      return access.setHostedGrant(userId, scriptId, accountId, null)
    },
    'access.routes.grant': (input: Input) => {
      const userId = requireAccount(input)
      const routeId = text(input, 'routeId', '页面')
      if (!registry.delegatedRoutes().some(route => route.id === routeId)) throw new Error('页面当前不可授权')
      return access.setRouteGrant(userId, routeId, true)
    },
    'access.routes.revoke': (input: Input) => access.setRouteGrant(requireAccount(input), text(input, 'routeId', '页面'), false),
  }
  const guards = (handlers: object) => Object.fromEntries(Object.keys(handlers).map(key => [key, manage]))
  const page: Page = {
    id: 'access', path: accessPath, title: '账号与权限', icon: 'settings', nav: false, parent: settingsAccessPath,
    parentNavFallback: true,
    description: '管理登录账号、权限等级和游戏账号授权。', links: [{ href: guestPath, label: '游客访问设置' }, { href: historyPath, label: '旧历史归属' }],
    components: [
      { type: 'table', title: '登录账号', query: 'access.accounts', columns: [
        { key: 'username', label: '用户名' }, { key: 'levelName', label: '等级' }, { key: 'enabled', label: '启用', toggle: 'access.account.toggle' },
      ], rowActions: [{ label: '管理权限', href: `${accountPath}/{id}` }] },
      { type: 'form', title: '创建登录账号', action: 'access.account.create', submitLabel: '创建账号',
        successHref: `${accountPath}/{id}`, fields: [field('username', '用户名', { required: true }), password] },
      { type: 'table', title: '权限等级', query: 'access.levels',
        columns: columns(['level', '等级'], ['name', '名称'], ['permissions', '允许的操作'], ['scope', '账号范围']),
        rowActions: [{ label: '编辑等级', href: `${presetPath}/{level}` }] },
    ],
  }
  registry.scope(ctx, page, queries, actions, { page: manage, queries: guards(queries), actions: guards(actions) })
  const options: Record<string, (values: Input) => FieldOption[] | Promise<FieldOption[]>> = {
    'access.levels.options': () => access.presets().map(({ level, name }) => ({ value: String(level), label: `${level} 级 · ${name}` })),
    'access.hosted.options': async () => (await database.list('scripts', { fields: ['name'] })).map(({ id, name }) => ({ value: id, label: name })),
    'access.hosted.account-options': async values => {
      const scriptId = text(values, 'scriptId', '托管')
      return (await database.list('accounts', { where: { scriptId }, fields: ['name'] })).map(({ id, name }) => ({ value: id, label: name }))
    },
    'access.routes.options': () => registry.delegatedRoutes().map(({ id, title, path }) => ({ value: id, label: `${title} · ${path}` })),
  }
  for (const [name, list] of Object.entries(options)) {
    registry.optionSource(ctx, name, { cache: false, access: manage, resolve: context => list(context.values) })
  }
  ctx.inject(['mas.settings'], scope => {
    const settings = scope.get('mas.settings') as SettingsService
    settings.section(scope, 'access', { title: '服务与访问', components: [
      { type: 'choices', title: '访问控制', items: [
        { label: page.title, href: accessPath, access: manage },
        { label: '配置控制台认证', href: '/plugins?plugin=auth', access: manage },
      ] },
    ] })
  })

  registry.pageRoutes(ctx, requested => {
    const subpage = accessSubpage(requested)
    if (subpage === null) return
    if (!subpage) return page
    const path = `${accessPath}/${subpage}`
    const presetLevel = /^levels\/([1-5])$/u.exec(subpage)
    if (presetLevel) {
      const preset = access.preset(readLevel(presetLevel[1]))
      return { id: 'access-level', path, nav: false, parent: accessPath, title: `${preset.level} 级 · ${preset.name}`,
        description: '修改后立即应用到该等级的所有登录账号。主账号固定为 5 级，并保留账号与权限管理入口。', components: [presetWidget(preset)] }
    }
    const ownership = /^history\/([\w-]+)$/u.exec(subpage)
    if (ownership) {
      const account = gameAccount(ownership[1])
      if (!account) return
      return { id: 'access-history-account', path, nav: false, parent: historyPath, title: `核对旧历史 · ${account.name}`,
        components: [{ type: 'table', title: '候选记录', query: 'access.history.records', queryInput: { accountId: account.id },
          columns: columns(['name', '运行名称'], ['started', '开始时间']),
          rowActions: [{ href: '/history/run/{runId}', label: '查看详情' }, { id: 'access.history.confirm', label: '归属此条' }] }] }
    }
    if (path === historyPath) {
      return { id: 'access-history', path, nav: false, parent: accessPath, title: '旧历史归属',
        description: '下表按同一托管下的历史名称匹配缺少账号 ID 的记录。确认后，获授权的用户即可查看该组历史和日志。账号曾改名或复用时，请先核对历史记录。',
        components: [{ type: 'table', title: '待确认的游戏账号', query: 'access.history.candidates',
          columns: columns(['script', '托管'], ['account', '游戏账号'], ['count', '匹配记录数']),
          rowActions: [{ href: `${historyPath}/{accountId}`, label: '核对记录' }, { id: 'access.history.confirm', label: '确认归属' }] }] }
    }
    if (path === guestPath) {
      const { enabled, routes } = access.guestSettings()
      const options = guestRoutes().map(({ id, title, path }) => ({ value: id, label: `${title} · ${path}` }))
      for (const id of routes) if (!options.some(option => option.value === id)) {
        options.push({ value: id, label: id === guestQueueRoute ? '队列（当前不可用）' : `当前不可用（${id}）` })
      }
      return { id: 'access-guest', path, nav: false, parent: accessPath, title: '游客访问设置', components: [{
        type: 'form', title: '游客页面', action: 'access.guest.save', submitLabel: '保存游客设置',
        initial: { requireLogin: !enabled, routes }, fields: [
          field('requireLogin', '要求登录', { kind: 'boolean', hint: '关闭后，未登录访客可以查看所选页面。' }),
          field('routes', '可查看的页面', { kind: 'multiselect', options, ordered: false, hint: '此列表也用于已登录的 1 级账号。' }),
        ],
      }] }
    }
    const match = /^users\/([\w-]+)$/u.exec(subpage)
    const user = match && account(match[1])
    if (!user) return
    return { id: 'access-user', path, nav: false, parent: accessPath, icon: 'settings', title: user.username,
      description: '管理权限等级、登录密码、游戏账号和页面授权。', components: accountWidgets(user.id, access.accountLevel(user.id)) }
  }, { match: path => accessSubpage(path) === null ? undefined : manage })
}
