import type { Context } from 'cordis'
import { accessLevels, adminLevel, defaultLevel, guestQueueRoute, levelScopes, readLevel } from './access-policy.ts'
import type { AccessLevel, AccessPreset, AccessPrincipal, AccessService } from './access.ts'
import { confirmHistoryOwnership, historyOwnershipCandidates } from './hosted-run-history.ts'
import { primaryAccountId, type WebAuth } from './auth.ts'
import { columns, database as getDatabase, field, text, ui } from './features.ts'
import type { ScriptManager } from './script-manager.ts'
import type { SettingsService } from './settings.ts'
import type { RunStorageQueries } from './storage.ts'
import { ownTokensPath, raiseWarning, registerTokenPages, tokenAccountWidgets, tokenSwitch } from './token-pages.ts'
import type { Component, FieldOption, Input, Page } from './ui.ts'
import { textParams } from './operations.ts'
import { Schema } from './schema.ts'

const accessPath = '/settings/accounts'
const settingsAccessPath = '/settings/access'
const accountPath = `${accessPath}/users`
const presetPath = `${accessPath}/levels`
const guestPath = `${accessPath}/guest`
const pagesPath = `${accessPath}/pages`
const tokensPath = `${accessPath}/tokens`
const historyPath = `${accessPath}/history`
const fixedPages = '4 级及以上账号能看到哪些页面只由等级决定，不能单独放行或隐藏。'
const password = field('password', '密码', { kind: 'password', required: true })

function accessSubpage(path: string) {
  const match = /^(?:\/settings\/accounts|\/access)(?:\/(guest|pages|tokens|history(?:\/[\w-]+)?|levels\/[1-5]|users\/[\w-]+))?$/u.exec(path)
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

/** Why grants of single game accounts do nothing at this level; undefined where they decide. */
function grantsUnused({ level, allAccounts }: AccessPreset) {
  if (level === 1) return '1 级账号不能访问游戏账号，无法授权。'
  if (level === 2) return allAccounts ? '等级设置已允许 2 级账号访问全部游戏账号，不能逐个授权。' : undefined
  return '3 级及以上账号可以访问全部游戏账号，不能逐个授权。'
}

/** `saved` tells whether the account has grants or page settings, possibly from when its level was another, and how many tokens work. */
function accountWidgets(userId: string, preset: AccessPreset, saved: { hosted: boolean; routes: boolean; tokens: number }): Component[] {
  const { level } = preset
  const fixed = { userId }
  const widgets: Component[] = [
    { type: 'form', title: '权限等级', action: 'access.account.level', fixed, initial: { level: String(level) },
      submitLabel: '保存等级', fields: [
        field('level', '等级', { kind: 'select', source: 'access.levels.options', required: true, hint: '只能选择低于自己的等级。' }),
        ...saved.tokens && level < adminLevel ? [field('acknowledged', `我已了解：此账号的 ${saved.tokens} 个访问令牌会立即获得管理员权限`, {
          kind: 'boolean', default: false, visibleWhen: { key: 'level', equals: String(adminLevel) }, hint: raiseWarning })] : [],
      ] },
    { type: 'form', title: '重置登录密码', action: 'access.account.reset-password', fixed,
      submitLabel: '重置密码', fields: [password], ...saved.tokens ? { text: '重置后，此账号的访问令牌全部失效。' } : {} },
    ...level >= 2 ? tokenAccountWidgets(userId, level) : [],
  ]
  const unused = grantsUnused(preset)
  const hosted: Component = { type: 'table', title: '已授权的游戏账号', query: 'access.hosted.list', queryInput: fixed,
    columns: [{ key: 'name', label: '托管' }, { key: 'accountName', label: '游戏账号' },
      { key: 'editable', label: '修改设置', ...unused ? {} : { toggle: 'access.hosted.editable' } },
      { key: 'runNow', label: '立即运行', ...unused ? {} : { toggle: 'access.hosted.run-now' } }],
    rowActions: [{ id: 'access.hosted.revoke', label: '回收账号授权' }] }
  if (unused) {
    widgets.push({ type: 'text', title: '游戏账号授权', text: saved.hosted
      ? `${unused}下列授权是以前保存的，现在不起作用，账号为 2 级且等级设置关闭「可访问全部游戏账号」时恢复生效。` : unused })
    if (saved.hosted) widgets.push(hosted)
  } else widgets.push(
    hosted,
    { type: 'form', title: '授权游戏账号', action: 'access.hosted.grant', fixed, submitLabel: '添加账号授权', fields: [
      field('scriptId', '托管', { kind: 'select', source: 'access.hosted.options', required: true }),
      field('accountId', '游戏账号', { kind: 'select', source: 'access.hosted.account-options', sourceBy: 'scriptId', required: true }),
      field('editable', '允许修改设置', { kind: 'boolean', default: true, hint: '包括登录凭证、专项配置、计划和单独通知。运行设备、前后脚本等宿主设置不会开放。' }),
      field('runNow', '允许立即运行', { kind: 'boolean', default: false }),
    ] },
  )
  if (level === 1) {
    widgets.push({ type: 'choices', title: '可见页面', items: [{ label: '游客访问设置', href: guestPath }] })
    return widgets
  }
  const routes: Component = { type: 'table', title: '单独设置的页面', query: 'access.routes.list', queryInput: fixed,
    columns: columns(['title', '页面'], ['path', '地址'], ['access', '设置']), rowActions: [{ id: 'access.routes.reset', label: '恢复默认' }] }
  if (level >= adminLevel) {
    widgets.push({ type: 'text', title: '可见页面',
      text: saved.routes ? `${fixedPages}下列设置是等级较低时保存的，现在不起作用，降到 2 级或 3 级后恢复生效。` : fixedPages })
    if (saved.routes) widgets.push(routes)
    return widgets
  }
  widgets.push(
    routes,
    { type: 'form', title: '放行或隐藏页面', action: 'access.routes.set', fixed, submitLabel: '保存页面设置', fields: [
      field('access', '设置', { kind: 'select', required: true, default: 'opened', options: [
        { value: 'opened', label: '放行', description: '等级不足也能打开' }, { value: 'hidden', label: '隐藏', description: '等级足够也看不到' }] }),
      field('routeId', '页面', { kind: 'select', source: 'access.routes.options', sourceBy: 'access', sourceInputs: ['userId'], required: true,
        hint: '页面中的数据和操作仍按等级与游戏账号授权显示。' }),
    ] },
  )
  return widgets
}

function presetWidget(preset: AccessPreset): Component {
  return {
    type: 'form', title: '等级设置', action: 'access.levels.save', fixed: { level: preset.level },
    initial: { name: preset.name, allAccounts: preset.allAccounts },
    submitLabel: '保存权限等级', fields: [
      field('name', '等级名称', { required: true }),
      ...preset.level === 2 ? [field('allAccounts', '可访问全部游戏账号', { kind: 'boolean',
        hint: '启用后，这一级的登录账号可以查看和修改所有现有和新增的游戏账号。关闭时逐个授权。' })] : [],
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

  /** The account an administrator is about to change: only accounts below the administrator's own level. */
  function manageable(input: Input, actor: AccessPrincipal | undefined, key = 'userId') {
    const userId = requireAccount(input, key)
    if (!access.manages(actor, access.accountLevel(userId))) throw new Error('只能管理等级低于自己的登录账号')
    return userId
  }

  function grantIds(input: Input, actor: AccessPrincipal | undefined) {
    return { userId: manageable(input, actor), scriptId: text(input, 'scriptId', '托管'), accountId: text(input, 'accountId', '游戏账号') }
  }

  /** Grants can only be added or changed where they decide something. Revoking one is always possible. */
  function requireGrantable(userId: string) {
    const unused = grantsUnused(access.preset(access.accountLevel(userId)))
    if (unused) throw new Error(unused)
  }

  /** Changes one permission of an existing grant. Its row is named by `id`, see access.hosted.list. */
  async function changeGrant(input: Input, actor: AccessPrincipal | undefined, change: { runNow?: boolean; readOnly?: boolean }) {
    const [target, scriptId, accountId] = text(input, 'id', '授权').split(':')
    const userId = manageable({ userId: target }, actor)
    requireGrantable(userId)
    const grant = access.listHostedGrants(userId).find(item => item.scriptId === scriptId && item.accountId === accountId)
    if (!grant) throw new Error('游戏账号授权已被回收')
    await access.setHostedGrant(userId, scriptId, accountId, { runNow: grant.runNow, readOnly: grant.readOnly, ...change })
  }

  const guestRoutes = () => registry.delegatedRoutes().filter(route => route.id.startsWith('page:') && (route.level === 1 || route.openable))
  /** Pages worth opening to an account whose level is too low, or worth hiding from one that sees them. */
  const routeChoices = (userId: string, setting: 'opened' | 'hidden') => {
    const level = access.accountLevel(userId)
    if (level >= adminLevel) throw new Error(fixedPages)
    return registry.delegatedRoutes().filter(route => {
      const required = access.routeLevel(route.id, route.level ?? defaultLevel)
      return setting === 'hidden' ? level >= required : route.openable && level < required
    })
  }
  const levelName = (level: AccessLevel) => `${level} 级 · ${access.preset(level).name}`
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
    'access.levels': () => access.presets().map(({ level, name, allAccounts }) => ({
      level, name, permissions: levelScopes[level], scope: level === 1 ? '无' : allAccounts ? '全部账号' : '逐账号授权',
    })),
    'access.pages.list': () => {
      const routes = new Map(registry.delegatedRoutes().map(route => [route.id, route]))
      return access.changedPages().map(routeId => {
        const route = routes.get(routeId)
        const declared = route?.level ?? defaultLevel
        return { routeId, title: route?.title ?? `当前不可用（${routeId}）`, path: route?.path,
          level: route ? levelName(access.routeLevel(routeId, declared)) : '', declared: route ? levelName(declared) : '' }
      })
    },
    'access.hosted.list': async (input: Input) => {
      const userId = requireAccount(input)
      return Promise.all(access.listHostedGrants(userId).map(async ({ scriptId, accountId, runNow, readOnly }) => {
        const [script, gameAccount] = await Promise.all([database.get('scripts', scriptId), database.get('accounts', accountId)])
        const exists = !!script && gameAccount?.scriptId === scriptId
        return { id: `${userId}:${scriptId}:${accountId}`, userId, scriptId, accountId, runNow, editable: !readOnly,
          name: script?.name ?? `已删除的托管（${scriptId}）`,
          accountName: exists ? gameAccount.name : `已移除的游戏账号（${accountId}）` }
      }))
    },
    'access.routes.list': (input: Input) => {
      const userId = requireAccount(input)
      const routes = new Map(registry.delegatedRoutes().map(route => [route.id, route]))
      const { opened, hidden } = access.routeGrants(userId)
      const row = (routeId: string, setting: string) => {
        const route = routes.get(routeId)
        return { userId, routeId, title: route?.title ?? `当前不可用（${routeId}）`, path: route?.path, access: setting }
      }
      return [...opened.map(id => row(id, '已放行')), ...hidden.map(id => row(id, '已隐藏'))]
    },
  }
  const actions = {
    'access.history.confirm': (input: Input) => confirmHistoryOwnership(database, history,
      text(input, 'accountId', '游戏账号'), text(input, 'revision', '候选版本'), input.runId === undefined ? undefined : text(input, 'runId', '运行记录')),
    'access.account.create': (input: Input) => auth.createAccount({ username: text(input, 'username', '用户名'), password: readPassword(input) }),
    'access.account.toggle': (input: Input, actor?: AccessPrincipal) => auth.setAccountEnabled(manageable(input, actor, 'id'), readBoolean(input, 'value')),
    'access.account.level': (input: Input, actor?: AccessPrincipal) => {
      const userId = manageable(input, actor)
      const level = readLevel(input.level)
      if (!access.manages(actor, level)) throw new Error('只能授予低于自己的等级')
      if (level >= adminLevel && access.accountLevel(userId) < adminLevel && auth.tokens.active(userId).length && input.acknowledged !== true) {
        throw new Error('此账号有有效的访问令牌，提升为管理员前请先确认风险')
      }
      return access.setAccountLevel(userId, level)
    },
    'access.account.reset-password': (input: Input, actor?: AccessPrincipal) => auth.resetAccountPassword(manageable(input, actor), readPassword(input)),
    'access.levels.save': (input: Input) => {
      const { level, allAccounts } = access.preset(readLevel(input.level))
      return access.setPreset({ level, name: text(input, 'name', '等级名称'), allAccounts: level === 2 ? readBoolean(input, 'allAccounts') : allAccounts })
    },
    'access.pages.set': (input: Input) => {
      const routeId = text(input, 'routeId', '页面')
      const level = readLevel(input.level)
      const route = registry.delegatedRoutes().find(route => route.id === routeId)
      if (!route) throw new Error('页面当前不可设置')
      const declared = route.level ?? defaultLevel
      if (level < declared && !route.openable) throw new Error(`「${route.title}」的内容没有向更低等级开放，只能提高等级`)
      return access.setPageLevel(routeId, level, declared)
    },
    'access.pages.reset': (input: Input) => access.setPageLevel(text(input, 'routeId', '页面'), undefined),
    'access.guest.save': (input: Input) => {
      const routes = input.routes
      const available = new Set([...guestRoutes().map(route => route.id), ...access.guestSettings().routes])
      if (!Array.isArray(routes) || !routes.every(route => typeof route === 'string' && available.has(route))) throw new Error('请选择可用的游客页面')
      return access.setGuestSettings(!readBoolean(input, 'requireLogin'), routes)
    },
    'access.hosted.grant': (input: Input, actor?: AccessPrincipal) => {
      const { userId, scriptId, accountId } = grantIds(input, actor)
      requireGrantable(userId)
      return access.setHostedGrant(userId, scriptId, accountId, { runNow: input.runNow === undefined ? false : readBoolean(input, 'runNow'),
        readOnly: input.editable === undefined ? false : !readBoolean(input, 'editable') })
    },
    'access.hosted.run-now': (input: Input, actor?: AccessPrincipal) => changeGrant(input, actor, { runNow: readBoolean(input, 'value') }),
    'access.hosted.editable': (input: Input, actor?: AccessPrincipal) => changeGrant(input, actor, { readOnly: !readBoolean(input, 'value') }),
    'access.hosted.revoke': (input: Input, actor?: AccessPrincipal) => {
      const { userId, scriptId, accountId } = grantIds(input, actor)
      return access.setHostedGrant(userId, scriptId, accountId, null)
    },
    'access.routes.set': (input: Input, actor?: AccessPrincipal) => {
      const userId = manageable(input, actor)
      const routeId = text(input, 'routeId', '页面')
      if (input.access !== 'opened' && input.access !== 'hidden') throw new Error('请选择放行或隐藏')
      if (!routeChoices(userId, input.access).some(route => route.id === routeId)) throw new Error('页面当前不可设置')
      return access.setRouteGrant(userId, routeId, input.access)
    },
    'access.routes.reset': (input: Input, actor?: AccessPrincipal) => access.setRouteGrant(manageable(input, actor), text(input, 'routeId', '页面'), undefined),
  }
  const page: Page = {
    id: 'access', path: accessPath, title: '账号与权限', icon: 'settings', nav: false, parent: settingsAccessPath,
    parentNavFallback: true,
    description: '管理登录账号、权限等级和游戏账号授权。', links: [{ href: guestPath, label: '游客访问设置' }, { href: pagesPath, label: '页面等级' }, { href: tokensPath, label: '访问令牌' }, { href: '/my-tokens/records', label: '操作记录' }, { href: historyPath, label: '旧历史归属' }],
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
  registry.scope(ctx, page, queries, actions, { level: 4,
    queries: { 'access.pages.list': 5 }, actions: { 'access.levels.save': 5, 'access.pages.set': 5, 'access.pages.reset': 5,
      // New ways to sign in would outlive a token that was revoked.
      'access.account.create': { level: 4, interactive: true }, 'access.account.reset-password': { level: 4, interactive: true } },
    operations: {
      'access.accounts': { name: '列出登录账号' },
      'access.levels': { name: '列出权限等级' },
      'access.hosted.list': { name: '列出账号的授权', params: textParams({ userId: '登录账号 ID' }) },
      'access.routes.list': { name: '列出账号单独设置的页面', params: textParams({ userId: '登录账号 ID' }) },
      'access.account.create': { name: '新建登录账号' }, 'access.account.reset-password': { name: '重置登录密码' },
      'access.account.toggle': { name: '启停登录账号', description: '停用后立即不能登录，它的访问令牌也不能使用。',
        params: Schema.object({ id: Schema.string().required().description('登录账号 ID'), value: Schema.boolean().required().description('启用') }) },
      'access.account.level': { name: '修改账号等级', description: '立即改变这个登录账号和它的访问令牌能做的事。4 级起可以控制整台主机。', effect: 'host',
        params: Schema.object({ userId: Schema.string().required().description('登录账号 ID'), level: Schema.union(['1', '2', '3', '4']).required().description('等级，只能低于自己'),
          acknowledged: Schema.boolean().description('账号有访问令牌又要升到 4 级时，填 true 确认风险') }) },
      'access.hosted.grant': { name: '授权游戏账号', description: '让一个登录账号能查看和修改指定的游戏账号。',
        params: Schema.object({ userId: Schema.string().required().description('登录账号 ID'), scriptId: Schema.string().required().description('托管 ID'), accountId: Schema.string().required().description('账号 ID'),
          runNow: Schema.boolean().default(false).description('允许立即运行'), editable: Schema.boolean().default(true).description('允许修改设置') }) },
      'access.hosted.revoke': { name: '回收游戏账号授权', params: textParams({ userId: '登录账号 ID', scriptId: '托管 ID', accountId: '账号 ID' }) },
      'access.routes.set': { name: '单独开放或隐藏页面', params: textParams({ userId: '登录账号 ID', routeId: '页面标识', access: 'opened 开放，hidden 隐藏' }) },
      'access.routes.reset': { name: '恢复页面的默认权限', params: textParams({ userId: '登录账号 ID', routeId: '页面标识' }) },
      'access.pages.set': { name: '修改页面等级', description: '提高等级后，低于它的账号立即看不到页面，也不能调用它的操作。', params: textParams({ routeId: '页面标识', level: '等级，2 到 5' }) },
      'access.history.confirm': { name: '确认旧历史的归属', description: '把旧版记录归给一个游戏账号，不能撤销。', params: textParams({ accountId: '游戏账号 ID', revision: '候选版本' }, { runId: '只归属这一条运行' }), effect: 'destructive' },
    } })
  registerTokenPages(ctx, auth, access)
  const options: Record<string, (values: Input, actor?: AccessPrincipal) => FieldOption[] | Promise<FieldOption[]>> = {
    'access.levels.options': (_values, actor) => access.presets().filter(({ level }) => access.manages(actor, level)).map(({ level, name }) => ({ value: String(level), label: `${level} 级 · ${name}` })),
    'access.pages.options': () => registry.delegatedRoutes().map(({ id, title, path, level = defaultLevel, openable }) => ({
      value: id, label: `${title} · ${path}`, description: `默认 ${levelName(level)}${openable ? '' : '，只能提高'}` })),
    'access.hosted.options': async () => (await database.list('scripts', { fields: ['name'] })).map(({ id, name }) => ({ value: id, label: name })),
    'access.hosted.account-options': async values => {
      const scriptId = text(values, 'scriptId', '托管')
      return (await database.list('accounts', { where: { scriptId }, fields: ['name'] })).map(({ id, name }) => ({ value: id, label: name }))
    },
    'access.routes.options': values => routeChoices(requireAccount(values), values.access === 'hidden' ? 'hidden' : 'opened')
      .map(({ id, title, path }) => ({ value: id, label: `${title} · ${path}` })),
  }
  for (const [name, list] of Object.entries(options)) {
    registry.optionSource(ctx, name, { cache: false, access: name === 'access.pages.options' ? 5 : 4, resolve: context => list(context.values, context.actor) })
  }
  ctx.inject(['mas.settings'], scope => {
    const settings = scope.get('mas.settings') as SettingsService
    settings.section(scope, 'access', { title: '服务与访问', components: [
      { type: 'choices', title: '访问控制', items: [
        { label: page.title, href: accessPath, access: 4 },
        { label: '配置控制台认证', href: '/plugins?plugin=auth', access: 5 },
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
        description: '修改后立即应用到该等级的所有登录账号。主账号固定为 5 级，并保留账号与权限管理入口。', level: 5, components: [presetWidget(preset)] }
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
    if (path === pagesPath) {
      return { id: 'access-pages', path, nav: false, parent: accessPath, title: '页面等级', level: 5,
        description: '修改打开页面所需的等级。页面里要求更高的操作和设置保持原样，单独放行或隐藏的登录账号不受影响。', components: [
          { type: 'table', title: '已修改的页面', query: 'access.pages.list',
            columns: columns(['title', '页面'], ['path', '地址'], ['level', '当前等级'], ['declared', '默认等级']),
            rowActions: [{ id: 'access.pages.reset', label: '恢复默认' }] },
          { type: 'form', title: '修改页面等级', action: 'access.pages.set', submitLabel: '保存页面等级', fields: [
            field('routeId', '页面', { kind: 'select', source: 'access.pages.options', required: true }),
            field('level', '最低等级', { kind: 'select', required: true,
              options: accessLevels.filter(level => level > 1).map(level => ({ value: String(level), label: levelName(level) })) }),
          ] },
        ] }
    }
    if (path === tokensPath) return { id: 'access-tokens', path, nav: false, parent: accessPath, title: '访问令牌', level: 5,
      description: 'Agent 和脚本用访问令牌以某个登录账号的身份访问。', links: [{ href: ownTokensPath, label: '我的令牌' }], components: [tokenSwitch(auth)] }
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
    const { opened, hidden } = access.routeGrants(user.id)
    return { id: 'access-user', path, nav: false, parent: accessPath, icon: 'settings', title: user.username,
      description: '管理权限等级、登录密码、游戏账号和页面授权。',
      links: [{ label: '以该账号预览', href: `/?preview=${encodeURIComponent(user.id)}` }],
      components: accountWidgets(user.id, access.preset(access.accountLevel(user.id)),
        { hosted: access.listHostedGrants(user.id).length > 0, routes: opened.length + hidden.length > 0,
          tokens: auth.tokens.active(user.id).length }) }
  }, { match: path => {
    const subpage = accessSubpage(path)
    return subpage === null ? undefined : subpage === 'pages' || subpage === 'tokens' || subpage.startsWith('levels/') ? 5 : 4
  } })
}
