import type { Context } from 'cordis'
import { isSealed } from './field-secrets.ts'
import { defaultGameClock, gameDay, type GameClock } from './game-clock.ts'
import { AdapterCatalog, optionalText, targetSupport, type AdapterSpec } from './adapters.ts'
import type { MasDatabase } from './database.ts'
import { Runner, type Account, type Script } from './execution.ts'
import { legacyDraft } from './migration/convert.ts'
import { followAdapterClose, sortByOrder, type ScriptManager } from './script-manager.ts'
import { UiRegistry, type Component, type Field, type FormSection, type Input, type Page } from './ui.ts'
import type { NotificationService } from './notifications/service.ts'

import { Schema } from './schema.ts'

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

/** Marks password fields that hold a sealed value, so the form can say so without ever receiving the value. */
function markSaved(fields: Field[], stored: Input): Field[] {
  return fields.map(field => field.kind === 'password' && isSealed(stored[field.key]) ? { ...field, saved: true } : field)
}

function initial(input: Input, fields: Field[]): Record<string, EditorValue> {
  const value: Record<string, EditorValue> = {}
  for (const field of fields) {
    const data = input[field.key]
    if (field.kind === 'password' || data == null) continue
    if ((field.kind === 'textarea' || field.kind === 'json-object' || field.kind === 'json') && typeof data === 'object') value[field.key] = JSON.stringify(data, null, 2)
    else if (typeof data === 'number' || typeof data === 'boolean' || typeof data === 'string') value[field.key] = data
    else if (Array.isArray(data) && data.every(item => typeof item === 'string')) value[field.key] = data
  }
  return value
}

const basic: Field[] = [{ key: 'name', label: '托管名称', required: true }]
/** Puts fields that do not name their own section into `title`. Adapter fields keep the sections they declare. */
const inSection = (title: string, fields: Field[]): Field[] => fields.map(field => field.section ? field : { ...field, section: title })
const scriptSections: FormSection[] = [
  { title: '基本信息' }, { title: '专项配置', description: '执行插件读取的路径和运行选项。' },
  { title: '关联设备', description: '运行时使用的模拟器、实例和游戏。' },
  { title: '计划表', description: '按游戏日覆盖托管和账号设置，托管下所有账号都会使用。' },
  { title: '运行限制', description: '超时、重试和每日次数，留空沿用专项默认值。', collapsed: true },
  { title: '通知', description: '按种类覆盖推送规则：开启或关闭这个托管的通知，关闭后只进通知中心。', collapsed: true },
]
const accountSections: FormSection[] = [
  { title: '基本信息' }, { title: '专项配置', description: '这个账号运行的内容，留空时继承托管配置。' },
  { title: '登录凭证', description: '切换账号所需的登录信息，已保存的密码不会回显。' },
  { title: '运行设备', description: '留空时继承托管配置。' },
  { title: '计划表', description: '按游戏日覆盖设置，优先于托管和队列的计划。' },
  { title: '前后脚本', description: '每次运行前后执行的本机脚本。', collapsed: true },
  { title: '单独通知', description: '把这个账号的通知额外发给它自己的接收方，例如本人的邮箱。', collapsed: true },
]
/** The three run limits every adapter shares. The adapter's own defaults show as hints, not as saved values. */
function runtimeFields(spec?: AdapterSpec): Field[] {
  const attempts = spec?.runDefaults?.attempts
  const idle = spec?.runDefaults?.idleMinutes
  return [
    { key: 'timeoutSeconds', label: '超时（秒）', kind: 'number', min: 1, max: 86400, step: 1, hint: '留空沿用任务执行插件的默认时限。' },
    { key: 'runTimesLimit', label: '运行次数上限', kind: 'number', min: 1, max: 99, step: 1, hint: `一次运行失败后整体重试，最多尝试几次。留空时${attempts ? `使用专项默认的 ${attempts} 次` : '不重试'}。` },
    { key: 'runIdleMinutes', label: '日志超时（分钟）', kind: 'number', min: 0, max: 9999, step: 1, hint: `连续这么久没有任何输出就判为卡死并终止本次尝试，0 表示不检查。留空时${idle ? `使用专项默认的 ${idle} 分钟` : '不检查'}。` },
    { key: 'proxyTimesLimit', label: '每日代理次数上限', kind: 'number', min: 0, max: 9999, step: 1, hint: '队列运行时，每个账号每天最多成功运行几次，0 表示不限。手动选择的单次运行不受限制。' },
    { key: 'enabled', label: '允许调度执行', kind: 'boolean', default: true },
  ]
}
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

/** Starting values converted from AUTO-MAS at import time, offered until the entry is first saved for that adapter. */
function legacyValues(spec: AdapterSpec | undefined, row: object, scope: 'script' | 'account'): Input {
  const draft = legacyDraft(row)
  if (!spec || !draft) return {}
  if (scope === 'script' && draft.adapter !== spec.id) return {}
  return draft.values
}

/** A one-line reminder of the paths AUTO-MAS used, shown only while an imported entry still needs its executor. */
function migrationNote(script?: Script): Component[] {
  const paths = script?.adapter === 'legacy' ? migrationPaths(script) : []
  return paths.length ? [{ type: 'text', title: '旧 MAS 记录的路径', text: paths.map(({ label, path }) => `${label}：${path}`).join('\n') }] : []
}

const closeOptions = [
  { label: '跟随专项', value: followAdapterClose }, { label: '只关闭本轮启动的', value: 'started' }, { label: '总是关闭', value: 'always' }, { label: '不关闭', value: 'never' },
]

/** Target fields the adapter's declaration allows (docs/contracts/targets.md §2.4). None when it declares no targets. */
function associations(ui: UiRegistry, spec: AdapterSpec | undefined, selected?: { emulatorId?: unknown; gameId?: unknown }, scope: 'script' | 'account' = 'script'): Field[] {
  const targets = spec?.targets
  if (!targets) return []
  const emulator = !!targetSupport(targets, 'emulator')
  const pc = !!targetSupport(targets, 'pc')
  const cloud = !!targetSupport(targets, 'cloud')
  const platforms = [emulator && 'android', pc && 'pc', cloud && 'cloud'].filter(Boolean).join(',')
  const select = (key: string, label: string, source: string, sourceInputs?: string[]): Field => {
    const value = optionalText(selected?.[key as 'emulatorId' | 'gameId'])
    if (ui.hasOptionSource(source)) return { key, label, kind: 'select', source, ...(sourceInputs ? { sourceInputs } : {}) }
    return { key, label, kind: 'select', options: value ? [{ value, label: value }] : [] }
  }
  const fields: Field[] = []
  if (emulator) {
    fields.push(select('emulatorId', '关联模拟器', 'emulators.options'))
    if (ui.hasOptionSource('emulators.instances')) {
      fields.push({ key: 'emulatorInstance', label: '模拟器实例', kind: 'select', source: 'emulators.instances', sourceBy: 'emulatorId',
        hint: '留空时使用模拟器配置中已有的默认实例。' })
    }
  }
  if (platforms) fields.push(select('gameId', '关联游戏', 'games.options', ['platforms']))
  if (scope === 'script' && (pc || cloud)) {
    fields.push({ key: 'targetClose', label: '结束后关闭游戏', kind: 'select', options: closeOptions, default: followAdapterClose,
      hint: '跟随专项时按专项的设定，通常只关闭本轮启动的游戏。由脚本连接的云游戏不由宿主关闭。' })
  }
  return fields
}

/** The script program select, when the adapter declares `installation` (docs/contracts/installations.md). */
function installationFields(ui: UiRegistry, spec: AdapterSpec | undefined, selected?: { installationId?: unknown }): Field[] {
  const declared = spec?.installation
  if (!declared) return []
  const hint = `可选择${declared.required ? '' : '（可留空）'}在「脚本程序」页登记的程序。设置了运行前更新的程序会在每次运行前检查更新。`
  if (ui.hasOptionSource('installations.options')) {
    return [{ key: 'installationId', label: '脚本程序', kind: 'select', source: 'installations.options', sourceInputs: ['kinds'], required: declared.required, hint }]
  }
  const value = optionalText(selected?.installationId)
  return [{ key: 'installationId', label: '脚本程序', kind: 'select', options: value ? [{ value, label: value }] : [], hint: '启用「运行环境」插件后可选择脚本程序。' }]
}

/** Input of the game and script program option sources, passed through the form's fixed values. */
function targetPlatforms(spec: AdapterSpec | undefined) {
  const kinds = spec?.installation ? { kinds: spec.installation.kinds.join(',') } : {}
  const targets = spec?.targets
  if (!targets) return kinds
  return { ...kinds, platforms: [targetSupport(targets, 'emulator') && 'android', targetSupport(targets, 'pc') && 'pc', targetSupport(targets, 'cloud') && 'cloud'].filter(Boolean).join(',') }
}

/** States the declared `target.self-launch` exception on the script page (docs/contracts/targets.md §2.9). */
function selfLaunch(spec: AdapterSpec | undefined): Component[] {
  const kinds = spec?.targets?.supports.flatMap(support => support.kind !== 'emulator' && support.kind !== 'other' && support.launch === 'script'
    ? [support.kind === 'pc' ? '桌面游戏' : '云游戏'] : []) ?? []
  return kinds.length ? [{ type: 'text', title: '游戏由脚本启动', text: `所选${kinds.join('和')}由脚本自己启动，宿主只负责互斥和结束后的关闭。` }] : []
}

/** Lists the declared `option.cloud` exceptions with the hosts of their sources (docs/contracts/options.md §2.10). */
function cloudOptions(spec: AdapterSpec | undefined): Component[] {
  const lines = spec?.exceptions?.filter(exception => exception.kind === 'option.cloud').map(exception => {
    const hosts = [...new Set((exception.scope ?? []).flatMap(name => spec.optionSources?.[name]?.cloud ?? []))]
    return hosts.length ? `${exception.summary}（访问 ${hosts.join('、')}）` : exception.summary
  }) ?? []
  return lines.length ? [{ type: 'text', title: '选项来自网络', text: `${lines.join('\n')}\n网络不可用时使用上次读取的结果，并在字段下提示选项可能不是最新。` }] : []
}

/** The plan select of the script and account editors (docs/contracts/plans.md §2.10). */
function planField(clock: GameClock, scope: 'script' | 'account'): Field {
  return { key: 'planId', label: '计划表', kind: 'select', source: 'plans.options', sourceBy: scope === 'script' ? 'adapter' : 'scriptId', section: '计划表',
    hint: `按${clock.label}换日。留空表示不使用计划，在「计划」页面新建和编辑计划。` }
}

/** The account form's「单独通知」values: recipients are keyed `notifyTo.<channel>`; sealed ones only mark the field as saved. */
function accountNotifyValues(account: Account | undefined): Input {
  const notify = account?.notify
  if (!notify) return {}
  return { notifyEnabled: notify.enabled, ...notify.kinds ? { notifyKinds: notify.kinds } : {},
    ...Object.fromEntries(Object.entries(notify.to ?? {}).map(([channel, value]) => [`notifyTo.${channel}`, value])) }
}

/** The 托管 form's「通知」values: one `notice.<kind>` select per kind. */
function scriptNoticeValues(script: Script | undefined, fields: Field[]): Input {
  const kinds = script?.notify?.kinds ?? {}
  return Object.fromEntries(fields.map(field => {
    const value = kinds[field.key.slice('notice.'.length)]
    return [field.key, value === true ? 'on' : value === false ? 'off' : 'follow']
  }))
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
  /** Optional: without the notification center the forms have no notification sections. */
  const notifications = () => ctx.get('mas.notifications') as NotificationService | undefined

  async function listAccounts(input: Input) {
    const scriptId = optionalText(input.scriptId)
    const [accounts, plans, owners] = await Promise.all([
      database.list<Account>('accounts', { where: scriptId ? { scriptId } : undefined }),
      database.list('plans', { fields: ['name'] }),
      scriptId ? database.get<Script>('scripts', scriptId).then(script => script ? [script] : []) : database.list<Script>('scripts'),
    ])
    const names = new Map(plans.map(plan => [plan.id, plan.name]))
    const scriptById = new Map(owners.map(script => [script.id, script]))
    const now = new Date()
    // 「今日代理」counts on each account's own game day.
    const today = (account: Account) => {
      const script = scriptById.get(account.scriptId)
      try { return script ? scripts.plans.dayFor({ adapter: script.adapter, adapterConfig: script.adapterConfig, accountConfig: account.accountConfig }, now).date : gameDay(defaultGameClock, now).date }
      catch { return gameDay(defaultGameClock, now).date }
    }
    return sortByOrder(accounts).map(account => {
      const { id, name, enabled, scriptId, planId, note, remainingDays, proxyDay: day, proxyCount, lastStatus, lastRunAt } = account
      return { id, name, enabled: enabled !== false, scriptId, plan: planId && names.get(planId), note,
        remaining: remainingDays == null || remainingDays < 0 ? '不限' : String(remainingDays),
        proxied: day === today(account) ? proxyCount ?? 0 : 0, lastStatus: lastStatus ?? '未知', lastRunAt }
    })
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
    { key: 'name', label: '账号备注' }, { key: 'note', label: '备注说明' }, { key: 'plan', label: '计划表' },
    { key: 'remaining', label: '剩余天数' }, { key: 'proxied', label: '今日代理' }, { key: 'lastStatus', label: '上次状态' }, { key: 'lastRunAt', label: '上次运行' },
    { key: 'enabled', label: '参与调度', toggle: 'accounts.toggle' },
  ]

  ui.scope(ctx, { id: 'scripts', path: '/scripts', view: 'builtin:scripts', title: '托管管理', icon: 'scripts', description: '管理各专项、执行配置和账号。',
    links: [{ label: '新建托管', href: '/scripts/new', primary: true }], components: [
      { type: 'table', title: '托管列表', query: 'scripts.list', columns: [
        { key: 'name', label: '托管名称' }, { key: 'adapter', label: '专项类型' }, { key: 'accounts', label: '账号数' }, { key: 'enabled', label: '启用', toggle: 'scripts.toggle' },
      ], rowActions: [{ label: '打开', href: '/scripts/{id}' }, { label: '配置', href: '/scripts/{id}/edit', visibleWhen: { key: 'canEdit', equals: true } },
        { label: '配置执行插件', href: '/scripts/{id}/reconfigure', visibleWhen: { key: 'canReconfigure', equals: true } },
        { label: '运行', href: '/queues/new-run/script/{id}', visibleWhen: { key: 'runnable', equals: true } }, { id: 'scripts.toggle', label: '切换启用' },
        { id: 'scripts.move-up', label: '上移' }, { id: 'scripts.move-down', label: '下移' }, { id: 'scripts.copy', label: '复制' },
        { id: 'scripts.delete', label: '删除', confirm: '删除该托管及其全部账号？此操作不能撤销。' }] },
      { type: 'form', title: '导入通用脚本模板', action: 'scripts.import-template', submitLabel: '导入为新托管', result: true,
        fields: [{ key: 'template', label: '模板 JSON', kind: 'textarea', required: true, hint: '粘贴分享的模板，字段与通用脚本配置页一致。导入后请核对可执行文件和路径。' }] },
    ] }, {
    'scripts.list': async () => {
      const [scripts, accounts] = await Promise.all([database.list<Script>('scripts'),
        database.list<Account>('accounts', { fields: ['scriptId'] })])
      const counts = new Map<string, number>()
      for (const account of accounts) counts.set(account.scriptId, (counts.get(account.scriptId) ?? 0) + 1)
      return sortByOrder(scripts).map(script => summary(script, counts.get(script.id) ?? 0))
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
  }, {
    'scripts.create': async input => {
      const { id, name, adapter } = await scripts.save(input)
      return { id, name, adapter }
    },
    // A shared template is plain JSON of the general script's own fields. Only those fields are read, nothing else is trusted.
    'scripts.import-template': async input => {
      const raw = typeof input.template === 'string' ? input.template.trim() : ''
      if (!raw || raw.length > 20000) throw new Error('请粘贴 20000 字以内的模板 JSON')
      let template: unknown
      try { template = JSON.parse(raw) } catch { throw new Error('模板不是有效的 JSON') }
      if (!template || typeof template !== 'object' || Array.isArray(template)) throw new Error('模板必须是 JSON 对象')
      const spec = adapters.get('general')
      if (!spec) throw new Error('通用脚本不可用')
      const allowed = new Set(['name', ...spec.scriptFields.map(field => field.key)])
      const values = Object.fromEntries(Object.entries(template as Record<string, unknown>).filter(([key]) => allowed.has(key)))
      if (!Object.keys(values).length) throw new Error('模板里没有可识别的通用脚本字段')
      const { id, name } = await scripts.save({ ...values, name: typeof values.name === 'string' && values.name.trim() ? values.name : '导入的通用脚本', adapter: 'general' })
      return { id, name }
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
    'scripts.delete': input => scripts.deleteScript(required(input, 'id', '托管')),
    'scripts.copy': async input => ({ id: (await scripts.copyScript(required(input, 'id', '托管'))).id }),
    'scripts.move-up': input => scripts.move('scripts', required(input, 'id', '托管'), 'up'),
    'scripts.move-down': input => scripts.move('scripts', required(input, 'id', '托管'), 'down'),
    'accounts.delete': input => scripts.deleteAccount(required(input, 'id', '账号')),
    'accounts.copy': async input => ({ id: (await scripts.copyAccount(required(input, 'id', '账号'))).id }),
    'accounts.move-up': input => scripts.move('accounts', required(input, 'id', '账号'), 'up'),
    'accounts.move-down': input => scripts.move('accounts', required(input, 'id', '账号'), 'down'),
    'accounts.toggle': input => {
      const value = input.value === undefined ? input.enabled : input.value
      if (value !== undefined && typeof value !== 'boolean') throw new Error('参与调度必须为布尔值')
      const account = scripts.toggleAccount(required(input, 'id', '账号'), value)
      return { id: account.id, enabled: account.enabled !== false }
    },
  }, { capability: 'workspace.manage', workflow: {
    'scripts.list': { name: '列出托管', category: '宿主数据', description: '列出全部托管的摘要。', output: '托管列表' },
    'accounts.list': { name: '列出账号', category: '宿主数据', description: '列出一个托管下的账号摘要。',
      params: Schema.object({ scriptId: Schema.string().default('').description('托管 ID') }), output: '账号列表' },
    'scripts.toggle': { name: '启停托管', category: '宿主数据', description: '启用或停用一个托管。',
      params: Schema.object({ id: Schema.string().default('').description('托管 ID'), value: Schema.boolean().default(true).description('启用') }), output: '托管' },
    'accounts.toggle': { name: '启停账号', category: '宿主数据', description: '让一个账号参与或退出调度。',
      params: Schema.object({ id: Schema.string().default('').description('账号 ID'), value: Schema.boolean().default(true).description('参与调度') }), output: '账号状态' },
  } })

  function editor(path: string, adapter: string, script?: Script): Page | undefined {
    const spec = adapters.get(adapter)
    if (!spec) return undefined
    const runtime = runtimeFields(spec)
    const plannable = scripts.plans.fields(adapter)
    const plan = plannable.script.length || plannable.account.length ? [planField(scripts.plans.adapterClock(adapter, script), 'script')] : []
    // The script program comes before the adapter's fields, which often depend on it (profiles, project options).
    const fields = [...inSection('基本信息', [...basic, ...runtime.filter(field => field.key === 'enabled')]), ...inSection('脚本程序', installationFields(ui, spec, script)),
      ...inSection('专项配置', spec.scriptFields), ...inSection('关联设备', associations(ui, spec, script)), ...plan, ...inSection('运行限制', runtime.filter(field => field.key !== 'enabled'))]
    const noticeFields = notifications()?.scriptFields(spec.id) ?? []
    fields.push(...inSection('通知', noticeFields))
    const unavailable = spec.supports?.()
    const parent = script ? `/scripts/${script.id}` : '/scripts/new'
    return { id: 'script-editor', path, nav: false, parent, title: `配置${spec.title}`, description: spec.description,
      links: [{ label: '返回', href: parent }, ...script?.planId ? [{ label: '编辑计划', href: `/plans/${script.planId}` }] : [], ...spec.links ?? []],
      components: [...migrationNote(script), ...(unavailable ? [{ type: 'text' as const, title: '当前主机不可用', text: unavailable }] : [{
        type: 'form' as const, title: '托管配置', action: 'scripts.create', fields: markSaved(fields, script?.adapterConfig as Input ?? {}), sections: [...spec.scriptSections ?? [], ...scriptSections], fixed: { adapter, ...targetPlatforms(spec), ...(script ? { id: script.id } : {}) },
        initial: script ? initial({ ...script, ...legacyValues(spec, script, 'script'), ...(script.adapterConfig as Input | undefined), emulatorId: script.emulatorId,
          emulatorInstance: scripts.emulatorInstance(script), gameId: script.gameId, installationId: script.installationId, targetClose: script.targetClose ?? followAdapterClose, planId: script.planId,
          ...scriptNoticeValues(script, noticeFields) }, fields)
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
      const deviceFields = spec?.targets && spec.targets.perAccount !== false
        ? associations(ui, spec, account, 'account').map(field => field.key === 'emulatorId' ? { ...field, label: '账号单独使用的模拟器', hint: '留空时继承托管配置。托管使用桌面或云游戏时，选择模拟器后不再继承该游戏。' }
          : field.key === 'gameId' ? { ...field, label: '账号单独使用的游戏', hint: '留空时继承托管配置。选择桌面或云游戏时不再继承托管的模拟器。' } : field)
        : []
      const plannable = scripts.plans.fields(script.adapter)
      let clock = defaultGameClock
      try { clock = scripts.plans.clockFor({ adapter: script.adapter, adapterConfig: script.adapterConfig, accountConfig: account?.accountConfig }) } catch { /* default */ }
      const plan = plannable.script.length || plannable.account.length ? [planField(clock, 'account')] : []
      const fields: Field[] = [
        ...inSection('基本信息', [
          { key: 'name', label: '账号备注', required: true, hint: '用于托管列表、调度选择和运行历史。' },
          { key: 'remainingDays', label: '剩余天数', kind: 'number', min: -1, max: 9999, step: 1, default: -1, hint: '-1 表示不限。每天首次成功运行后减 1，减到 0 时该账号不再参与调度。' },
          { key: 'note', label: '备注说明', kind: 'textarea', maxLength: 500, hint: '仅用于自己查看，例如账号用途或到期时间。' },
          { key: 'enabled', label: '参与调度', kind: 'boolean', default: true },
        ]),
        ...inSection('登录凭证', savedLoginField), ...inSection('专项配置', adapterFields),
        ...inSection('运行设备', deviceFields), ...plan,
        ...inSection('前后脚本', [
          { key: 'scriptBefore', label: '任务前脚本', maxLength: 1000, hint: '该账号每次运行前执行一次，重试时不会重复执行。支持 .bat .cmd .ps1 .py .js .sh .exe；失败只记录并通知，不会中断任务。' },
          { key: 'scriptAfter', label: '任务后脚本', maxLength: 1000, hint: '该账号运行结束后执行一次，任务失败或被取消也会执行。' },
        ]),
        ...inSection('单独通知', notifications()?.accountFields(script.adapter) ?? []),
      ]
      return { id: 'account-editor', path, nav: false, parent: base, title: account ? '编辑账号' : '添加账号', description: script.name,
        links: account?.planId ? [{ label: '编辑计划', href: `/plans/${account.planId}` }] : undefined,
        components: [{ type: 'form', title: '账号配置', action: 'accounts.create',
          fields: markSaved(fields, { ...account?.accountConfig as Input | undefined, ...accountNotifyValues(account) }), sections: [...spec?.accountSections ?? [], ...accountSections],
          fixed: { scriptId: id, ...targetPlatforms(spec), ...(account ? { id: account.id } : {}) }, initial: account ? initial({
            ...account, ...legacyValues(spec, account, 'account'), ...(account.accountConfig as Input | undefined), name: account.name, loginAccount: account.loginAccount, enabled: account.enabled,
            note: account.note, remainingDays: account.remainingDays ?? -1, scriptBefore: account.scriptBefore, scriptAfter: account.scriptAfter,
            ...accountNotifyValues(account),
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
      components: [...selfLaunch(spec), ...cloudOptions(spec), ...(spec?.detailComponents?.(script) ?? []), { type: 'table', title: '账号列表', query: 'accounts.list', queryInput: { scriptId: id }, columns: accountsColumns,
        rowActions: [{ label: '编辑', href: `${base}/accounts/{id}/edit` }, { label: '切换启用', id: 'accounts.toggle' },
          { id: 'accounts.move-up', label: '上移' }, { id: 'accounts.move-down', label: '下移' }, { id: 'accounts.copy', label: '复制' },
          { id: 'accounts.delete', label: '删除', confirm: '删除该账号？此操作不能撤销。' }],
      }],
    }
  }, { match: () => ({ capability: 'workspace.manage' }) })
}
