import type { Context } from 'cordis'
import { AdapterCatalog, optionalText, type AdapterSpec } from './adapters.ts'
import type { MasDatabase } from './database.ts'
import { Runner, type Account, type Script } from './execution.ts'
import { supportsAccountEmulator, type ScriptManager } from './script-manager.ts'
import { UiRegistry, type Component, type Field, type Input, type Page } from './ui.ts'

type EditorValue = string | number | boolean | string[]

async function accountTags(spec: AdapterSpec | undefined, script: Script, account: Account) {
  try {
    const tags = await spec?.accountTags?.(script.adapterConfig as Input ?? {}, account.accountConfig as Input ?? {})
    return tags?.filter(tag => optionalText(tag?.text)).map(({ text, tone }) => ({ text: text.trim(), tone }))
  } catch {
    // An unavailable adapter configuration should still be accessible for editing.
    return undefined
  }
}

function required(input: Input, key: string, label: string) {
  const value = optionalText(input[key])
  if (!value) throw new Error(`请填写${label}`)
  return value
}

function initial(input: Input, fields: Field[]): Record<string, EditorValue> {
  const value: Record<string, EditorValue> = {}
  for (const field of fields) {
    const data = input[field.key]
    if (field.kind === 'password' || data == null) continue
    if ((field.kind === 'textarea' || field.kind === 'json-object') && typeof data === 'object') value[field.key] = JSON.stringify(data, null, 2)
    else if (typeof data === 'number' || typeof data === 'boolean' || typeof data === 'string') value[field.key] = data
    else if (Array.isArray(data) && data.every(item => typeof item === 'string')) value[field.key] = data
  }
  return value
}

const basic: Field[] = [{ key: 'name', label: '托管名称', required: true }]
const runtime: Field[] = [
  { key: 'timeoutSeconds', label: '超时（秒）', kind: 'number', hint: '留空沿用任务执行插件的默认时限。' },
  { key: 'enabled', label: '允许调度执行', kind: 'boolean', default: true },
]
const migratedPathLabels = {
  scriptDirectory: '原脚本目录', scriptExecutable: '原脚本程序', gameExecutable: '原游戏程序',
  emulatorExecutable: '原模拟器程序', adbExecutable: '原 ADB 程序',
}

function migrationPaths(script?: Script) {
  const source = script?.legacy as { paths?: Record<string, unknown> } | undefined
  return Object.entries(migratedPathLabels).flatMap(([key, label]) => {
    const path = source?.paths?.[key]
    return typeof path === 'string' && path ? [{ label, path }] : []
  })
}

function migrationPanel(script?: Script): Component[] {
  return script && migrationPaths(script).length ? [{
    type: 'table', title: '旧 MAS 配置路径', query: 'scripts.migrationPaths', queryInput: { id: script.id },
    columns: [{ key: 'label', label: '配置项' }, { key: 'path', label: '已迁移路径' }],
  }] : []
}

function associations(ui: UiRegistry, script?: Script): Field[] {
  const fields: Field[] = [
    { key: 'emulatorId', label: '关联模拟器', source: 'emulators.options' },
    { key: 'gameId', label: '关联游戏', source: 'games.options' },
  ].map(({ key, label, source }) => {
    const value = optionalText(script?.[key])
    if (ui.queries.has(source)) return { key, label, kind: 'select', source }
    return { key, label, kind: 'select', options: value ? [{ value, label: value }] : [] }
  })
  if (ui.queries.has('emulators.instances')) {
    fields.splice(1, 0, { key: 'emulatorInstance', label: '模拟器实例', kind: 'select', source: 'emulators.instances', sourceBy: 'emulatorId',
      hint: '留空时使用模拟器配置中已有的默认实例。' })
  }
  return fields
}

function runOptions(input: Input) {
  const overrides = input.overrides
  if (overrides !== undefined && (!overrides || typeof overrides !== 'object' || Array.isArray(overrides))) throw new Error('运行覆盖必须是 JSON 对象')
  return { ...overrides, accountId: input.accountId }
}

export function workspace(ctx: Context) {
  const ui = ctx.get('mas.ui') as UiRegistry
  const database = ctx.get('mas.database') as MasDatabase
  const adapters = ctx.get('mas.adapters') as AdapterCatalog
  const runner = ctx.get('mas.runner') as Runner
  const scripts = ctx.get('mas.scripts') as ScriptManager

  async function listAccounts(input: Input) {
    const scriptId = optionalText(input.scriptId)
    const [accounts, plans] = await Promise.all([
      database.list<Account>('accounts', { where: scriptId ? { scriptId } : undefined }),
      database.list('plans', { fields: ['name'] }),
    ])
    const names = new Map(plans.map(plan => [plan.id, plan.name]))
    return accounts.map(({ id, name, enabled, scriptId, planId }) => (
      { id, name, enabled: enabled !== false, scriptId, plan: planId && names.get(planId) }))
  }
  const summary = (script: Script, accounts = scripts.listAccounts(script.id).length) => {
    const spec = adapters.get(script.adapter)
    const canEdit = !!spec
    return { id: script.id, name: script.name, adapter: spec?.title ?? script.adapter, adapterIcon: spec?.icon,
      canEdit, canReconfigure: !spec && script.adapter === 'legacy',
      runnable: canEdit && script.enabled !== false && !spec?.supports?.(), enabled: script.enabled !== false,
      accounts }
  }
  const accountsColumns = [
    { key: 'name', label: '账号备注' }, { key: 'plan', label: '任务计划' }, { key: 'enabled', label: '参与调度', toggle: 'accounts.toggle' },
  ]

  ui.scope(ctx, { id: 'scripts', path: '/scripts', view: 'builtin:scripts', title: '托管管理', icon: 'scripts', description: '管理各专项、执行配置和账号。',
    links: [{ label: '新建托管', href: '/scripts/new', primary: true }], components: [
      { type: 'table', title: '托管列表', query: 'scripts.list', columns: [
        { key: 'name', label: '托管名称' }, { key: 'adapter', label: '专项类型' }, { key: 'accounts', label: '账号数' }, { key: 'enabled', label: '启用', toggle: 'scripts.toggle' },
      ], rowActions: [{ label: '打开', href: '/scripts/{id}' }, { label: '配置', href: '/scripts/{id}/edit', visibleWhen: { key: 'canEdit', equals: true } },
        { label: '配置执行插件', href: '/scripts/{id}/reconfigure', visibleWhen: { key: 'canReconfigure', equals: true } },
        { label: '运行', href: '/queues/new-run/script/{id}', visibleWhen: { key: 'runnable', equals: true } }, { id: 'scripts.toggle', label: '切换启用' }] },
    ] }, {
    'scripts.list': async () => {
      const [scripts, accounts] = await Promise.all([database.list<Script>('scripts'),
        database.list<Account>('accounts', { fields: ['scriptId'] })])
      const counts = new Map<string, number>()
      for (const account of accounts) counts.set(account.scriptId, (counts.get(account.scriptId) ?? 0) + 1)
      return scripts.map(script => summary(script, counts.get(script.id) ?? 0))
    }, 'accounts.list': listAccounts,
    'scripts.workbench': async () => {
      const [allScripts, accounts, savedPlans] = await Promise.all([
        database.list<Script>('scripts'), database.list<Account>('accounts'), database.list('plans', { fields: ['name'] }),
      ])
      const accountsByScript = new Map<string, Account[]>()
      for (const account of accounts) {
        const group = accountsByScript.get(account.scriptId) ?? []
        group.push(account)
        accountsByScript.set(account.scriptId, group)
      }
      const plans = new Map(savedPlans.map(plan => [plan.id, typeof plan.name === 'string' ? plan.name : undefined]))
      return Promise.all(allScripts.map(async script => {
        const spec = adapters.get(script.adapter)
        const accountRows = await Promise.all((accountsByScript.get(script.id) ?? []).map(async account => {
          const { id, name, enabled, planId } = account
          const tags = await accountTags(spec, script, account)
          return { id, name, enabled: enabled !== false, plan: planId ? plans.get(planId) : undefined,
            ...(tags?.length ? { tags } : {}) }
        }))
        return { ...summary(script, accountRows.length), accountRows }
      }))
    },
    'scripts.migrationPaths': input => migrationPaths(scripts.get(required(input, 'id', '托管'))),
    'scripts.options': async () => (await database.list<Script>('scripts', { fields: ['name'] })).map(script => ({ label: script.name, value: script.id })),
    'accounts.plans': async () => (await database.list('plans', { fields: ['name'] })).map(plan => ({ label: plan.name, value: plan.id })),
    'scripts.adapters': () => adapters.list().map(spec => ({ label: spec.title, value: spec.id })),
  }, {
    'scripts.create': async input => {
      const { id, name, adapter } = await scripts.save(input)
      return { id, name, adapter }
    },
    'scripts.run': async input => {
      const snapshot = await scripts.snapshot(required(input, 'id', '托管'), runOptions(input))
      await scripts.validateRun(snapshot)
      return (await runner.startAsync(snapshot)).run
    },
    'scripts.toggle': input => {
      const { value } = input
      if (value !== undefined && typeof value !== 'boolean') throw new Error('启用状态必须为布尔值')
      return scripts.toggle(required(input, 'id', '托管'), value)
    },
    'accounts.create': async input => {
      const { id, scriptId, name } = await scripts.saveAccount(input)
      return { id, scriptId, name }
    },
    'accounts.run': async input => {
      const account = scripts.getAccount(required(input, 'id', '账号'))
      const script = account && scripts.get(account.scriptId)
      if (!account || !script) throw new Error('账号或托管不存在')
      const snapshot = scripts.forAccount(script, account.id)
      await scripts.validateRun(snapshot)
      return (await runner.startAsync(snapshot)).run
    },
    'accounts.toggle': input => {
      const value = input.value === undefined ? input.enabled : input.value
      if (value !== undefined && typeof value !== 'boolean') throw new Error('参与调度必须为布尔值')
      const account = scripts.toggleAccount(required(input, 'id', '账号'), value)
      return { id: account.id, enabled: account.enabled !== false }
    },
  }, { capability: 'workspace.manage' })

  function editor(path: string, adapter: string, script?: Script): Page | undefined {
    const spec = adapters.get(adapter)
    if (!spec) return undefined
    const fields = [...basic, ...spec.scriptFields, ...associations(ui, script), ...runtime]
    const unavailable = spec.supports?.()
    const parent = script ? `/scripts/${script.id}` : '/scripts/new'
    return { id: 'script-editor', path, nav: false, parent, title: `配置${spec.title}`, description: spec.description,
      links: [{ label: '返回', href: parent }, ...(['maafw', 'm9a', 'mss'].includes(adapter) ? [{ label: '预览项目', href: '/plugins?plugin=maafw-projects' }] : [])],
      components: [...migrationPanel(script), ...(unavailable ? [{ type: 'text' as const, title: '当前主机不可用', text: unavailable }] : [{
        type: 'form' as const, title: '托管配置', action: 'scripts.create', fields, fixed: { adapter, ...(script ? { id: script.id } : {}) },
        initial: script ? initial({ ...script, ...(script.adapterConfig as Input | undefined), emulatorId: script.emulatorId,
          emulatorInstance: scripts.emulatorInstance(script), gameId: script.gameId }, fields)
          : { name: `新${spec.title.split(' · ', 1)[0]}托管` },
        submitLabel: script ? '保存配置' : '创建托管', successHref: '/scripts/{id}',
      }])],
    }
  }

  ui.pageRoutes(ctx, path => {
    if (path === '/scripts/new') return {
      id: 'script-new', path, nav: false, parent: '/scripts', title: '新建托管', description: '选择专项类型，再填写该专项所需的配置。',
      components: ['通用', '游戏专项'].flatMap(group => {
        const specs = adapters.list().filter(spec => (spec.group ?? '游戏专项') === group)
        if (!specs.length) return []
        return [{ type: 'choices' as const, title: group === '通用' ? '通用执行器' : '游戏专项', items: specs.map(spec => ({
          label: spec.title, description: spec.description, tag: spec.supports?.() || spec.group, href: `/scripts/new/${spec.id}`,
        })) }]
      }),
    }
    const creation = /^\/scripts\/new\/([\w-]+)$/.exec(path)
    if (creation) return editor(path, creation[1])
    const match = /^\/scripts\/([\w-]+)(?:\/(.*))?$/.exec(path)
    if (!match) return undefined
    const [, id, route = ''] = match
    const script = scripts.get(id)
    if (!script) return undefined
    const base = `/scripts/${id}`
    if (route === 'edit') return editor(path, script.adapter, script)
    if (script.adapter === 'legacy' && route === 'reconfigure') return {
      id: 'script-reconfigure', path, nav: false, parent: base, title: '配置迁移后的托管', description: '选择当前可用的执行插件并核对所需参数。原有账号及关联队列会保留。',
      components: [{ type: 'choices', title: '选择可用执行插件', items: adapters.list().map(spec => ({
        label: spec.title, description: spec.description, tag: spec.supports?.() || spec.group, href: `${base}/reconfigure/${spec.id}`,
      })) }],
    }
    const newAdapter = /^reconfigure\/([\w-]+)$/.exec(route)
    if (newAdapter && script.adapter === 'legacy') return editor(path, newAdapter[1], script)
    const accountEdit = /^accounts\/([\w-]+)\/edit$/.exec(route)
    if (route === 'accounts/new' || accountEdit) {
      const account = accountEdit ? scripts.getAccount(accountEdit[1]) : undefined
      if (accountEdit && (!account || account.scriptId !== id)) return undefined
      const spec = adapters.get(script.adapter)
      const adapterFields = spec?.accountFields ?? []
      const savedLoginField: Field[] = account?.loginAccount && !adapterFields.some(field => field.key === 'loginAccount')
        ? [{ key: 'loginAccount', label: '登录账号', hint: '记录游戏账号标识，执行时由所选执行插件的配置决定。' }] : []
      const deviceFields = supportsAccountEmulator(script.adapter) && ui.queries.has('emulators.options')
        ? associations(ui).filter(field => field.key !== 'gameId').map(field => field.key === 'emulatorId'
          ? { ...field, label: '账号单独使用的模拟器', hint: '留空时继承托管配置。' } : field)
        : []
      const fields: Field[] = [
        { key: 'name', label: '账号备注', required: true, hint: '用于托管列表、调度选择和运行历史。' }, ...savedLoginField, ...adapterFields, ...deviceFields,
        ...(spec?.usesPlan ? [{ key: 'planId', label: '任务计划', kind: 'select', source: 'accounts.plans' }] : []),
        { key: 'enabled', label: '参与调度', kind: 'boolean', default: true },
      ]
      return { id: 'account-editor', path, nav: false, parent: base, title: account ? '编辑账号' : '添加账号', description: script.name,
        components: [{ type: 'form', title: '账号配置', action: 'accounts.create', fields,
          fixed: { scriptId: id, ...(account ? { id: account.id } : {}) }, initial: account ? initial({
            ...account, ...(account.accountConfig as Input | undefined), name: account.name, loginAccount: account.loginAccount, enabled: account.enabled,
          }, fields) : { name: '新账号' },
          submitLabel: account ? '保存账号' : '添加账号', successHref: base,
        }],
      }
    }
    if (route) return undefined
    const spec = adapters.get(script.adapter)
    const { runnable, canReconfigure } = summary(script)
    return { id: 'script-detail', path, nav: false, parent: '/scripts', title: script.name, description: spec?.title ?? `专项暂不可用 · ${script.adapter}`,
      links: [{ label: '添加账号', href: `${base}/accounts/new`, primary: true }, ...(spec ? [{ label: '编辑托管', href: `${base}/edit` }] : []),
        ...(runnable ? [{ label: '新建运行', href: `/queues/new-run/script/${id}` }] : []),
        ...(canReconfigure ? [{ label: '配置执行插件', href: `${base}/reconfigure` }] : [])],
      components: [...migrationPanel(script), ...(spec?.detailComponents?.(script) ?? []), { type: 'table', title: '账号列表', query: 'accounts.list', queryInput: { scriptId: id }, columns: accountsColumns,
        rowActions: [{ label: '编辑', href: `${base}/accounts/{id}/edit` }, { label: '切换启用', id: 'accounts.toggle' }],
      }],
    }
  }, { match: () => ({ capability: 'workspace.manage' }) })
}
