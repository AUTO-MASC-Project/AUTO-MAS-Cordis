import type { Context } from 'cordis'
import { initiatorOf, type AccessPrincipal } from './access.ts'
import type { AccessLevel } from './access-policy.ts'
import { accountForm, accountRules, accountValues, associations, formValues, inSection, legacyValues, planField, targetPlatforms } from './account-form.ts'
import type { FieldSecrets, SecretOwner } from './field-secrets.ts'
import { fieldAccess, levelled } from './fields.ts'
import { defaultGameClock, gameDay } from './game-clock.ts'
import { AdapterCatalog, optionalText, type AdapterSpec } from './adapters.ts'
import type { MasDatabase } from './database.ts'
import type { ManagedFilesService } from './managed-files.ts'
import { Runner, type Account, type Script } from './execution.ts'
import { followAdapter, offeredTargets, sortByOrder, type SaveCaller, type ScriptManager } from './script-manager.ts'
import { UiRegistry, type Component, type Field, type FormSection, type Input, type Page } from './ui.ts'
import type { NotificationService } from './notifications/service.ts'

import { Schema } from './schema.ts'
import { textParams } from './operations.ts'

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

const basic: Field[] = [{ key: 'name', label: '托管名称', required: true }]
const scriptSections: FormSection[] = [
  { title: '基本信息' }, { title: '专项配置', description: '执行插件读取的路径和运行选项。' },
  { title: '关联设备', description: '运行时使用的模拟器、实例和游戏。' },
  { title: '计划表', description: '按游戏日覆盖托管和账号设置，托管下所有账号都会使用。' },
  { title: '运行限制', description: '超时、重试和每日次数，留空沿用专项默认值。', collapsed: true },
  { title: '通知', description: '按种类覆盖推送规则：开启或关闭这个托管的通知，关闭后只进通知中心。', collapsed: true },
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

/** A one-line reminder of the paths AUTO-MAS used, shown only while an imported entry still needs its executor. */
function migrationNote(script?: Script): Component[] {
  const paths = script?.adapter === 'legacy' ? migrationPaths(script) : []
  return paths.length ? [{ type: 'text', title: '旧 AUTO-MAS 记录的路径', text: paths.map(({ label, path }) => `${label}：${path}`).join('\n') }] : []
}

const closeOptions = [
  { label: '跟随专项', value: followAdapter }, { label: '只关闭本轮启动的', value: 'started' }, { label: '总是关闭', value: 'always' }, { label: '不关闭', value: 'never' },
]

/** The script program select, when the adapter declares `installation` (docs/contracts/installations.md). */
function installationFields(ui: UiRegistry, spec: AdapterSpec | undefined, selected?: { installationId?: unknown }): Field[] {
  const declared = spec?.installation
  if (!declared) return []
  const hint = `可选择${declared.required ? '' : '（可留空）'}在「脚本程序」页登记的程序。设置了运行前更新的程序会在每次运行前检查更新。`
  if (ui.hasOptionSource('installations.options')) {
    return [{ key: 'installationId', label: '脚本程序', kind: 'select', source: 'installations.options', sourceInputs: ['kinds'], required: declared.required, level: 3, hint }]
  }
  const value = optionalText(selected?.installationId)
  return [{ key: 'installationId', label: '脚本程序', kind: 'select', options: value ? [{ value, label: value }] : [], level: 3, hint: '启用「运行环境」插件后可选择脚本程序。' }]
}

/** The close policy, for adapters that can run a desktop or cloud game. */
const runningOptions = [
  { label: '跟随专项', value: followAdapter }, { label: '关闭后重新打开', value: 'restart' }, { label: '继续使用', value: 'reuse' },
]

/** What happens to the game and emulator before and after a run (docs/contracts/targets.md §2.6). */
function policyFields(spec: AdapterSpec): Field[] {
  const offered = offeredTargets(spec)
  return [...offered.running ? [{
    key: 'targetRunning', label: '游戏已在运行时', kind: 'select' as const, options: runningOptions, default: followAdapter,
    hint: '只对桌面游戏生效。跟随专项时通常关闭后重新打开，保证每次从刚打开的状态开始。' }] : [], ...offered.close ? [{
    key: 'targetClose', label: '结束后关闭', kind: 'select' as const, options: closeOptions, default: followAdapter,
    hint: '对关联的模拟器和游戏生效。跟随专项时通常只关闭本轮启动的。真机和由脚本连接的云游戏不会被关闭。' }] : []]
}

/** Every exception the adapter declares, in the words of the declaration (docs/contracts/README.md §0.1). */
function specialBehaviour(spec: AdapterSpec | undefined): Component[] {
  const lines = spec?.exceptions?.map(({ kind, summary, reason, scope = [] }) => {
    const hosts = kind === 'option.cloud' ? [...new Set(scope.flatMap(name => spec.optionSources?.[name]?.cloud ?? []))] : []
    return `• ${summary}${hosts.length ? `（访问 ${hosts.join('、')}，网络不可用时使用上次读取的结果）` : ''}\n  原因：${reason}`
  }) ?? []
  return lines.length ? [{ type: 'text', title: '本专项的特殊行为', text: lines.join('\n') }] : []
}

/** What MASuzuran changed for good in the files of the adapter's script, with a way back (docs/contracts/isolation.md §2.5). */
function permanentChanges(script: Script, spec: AdapterSpec | undefined): Component[] {
  // Changes outlive the plugin that made them, so an adapter that is not loaded still gets the table.
  if (spec ? !spec.exceptions?.some(exception => exception.kind === 'isolation.persistent') : script.adapter === 'legacy') return []
  return [{ type: 'table', title: 'MASuzuran 的永久改动', query: 'scripts.permanent-changes', queryInput: { scriptId: script.id }, level: 4,
    columns: [{ key: 'file', label: '文件' }, { key: 'at', label: '首次改动时间' }, { key: 'original', label: '改动前的值' }],
    rowActions: [{ id: 'scripts.revert-changes', label: '撤销',
      confirm: '把这个文件里 MASuzuran 改过的设置写回改动前的值？之后在脚本里对这些设置的修改也会被覆盖。再次运行需要这项改动的托管时，MASuzuran 会重新改动。' }] }]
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

/** Saves on behalf of the caller of an action: their level decides what may change, losing access stops the write. */
function savedBy(actor?: AccessPrincipal, isCurrent?: () => boolean): SaveCaller {
  return { level: actor?.level, actor: actor?.username, authorize: () => { if (isCurrent?.() === false) throw new Error('访问权限已变更，请重新加载') } }
}

export function workspace(ctx: Context) {
  const ui = ctx.get('mas.ui') as UiRegistry
  const database = ctx.get('mas.database') as MasDatabase
  const adapters = ctx.get('mas.adapters') as AdapterCatalog
  const runner = ctx.get('mas.runner') as Runner
  const scripts = ctx.get('mas.scripts') as ScriptManager
  const managed = () => ctx.get('mas.managed-files') as ManagedFilesService
  /** Optional: without the notification center the forms have no notification sections. */
  const notifications = () => ctx.get('mas.notifications') as NotificationService | undefined

  async function listAccounts(input: Input) {
    const scriptId = optionalText(input.scriptId)
    const [accounts, plans, owners] = await Promise.all([
      database.list('accounts', { where: scriptId ? { scriptId } : undefined }),
      database.list('plans', { fields: ['name'] }),
      scriptId ? database.get('scripts', scriptId).then(script => script ? [script] : []) : database.list('scripts'),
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
      const [scripts, accounts] = await Promise.all([database.list('scripts'),
        database.list('accounts', { fields: ['scriptId'] })])
      const counts = new Map<string, number>()
      for (const account of accounts) counts.set(account.scriptId, (counts.get(account.scriptId) ?? 0) + 1)
      return sortByOrder(scripts).map(script => summary(script, counts.get(script.id) ?? 0))
    }, 'accounts.list': listAccounts,
    'scripts.workbench': async () => {
      const [allScripts, accounts, savedPlans] = await Promise.all([
        database.list('scripts'), database.list('accounts'), database.list('plans', { fields: ['name'] }),
      ])
      const accountsByScript = new Map<string, Account[]>()
      for (const account of accounts) {
        const group = accountsByScript.get(account.scriptId) ?? []
        group.push(account)
        accountsByScript.set(account.scriptId, group)
      }
      const plans = new Map(savedPlans.map(plan => [plan.id, typeof plan.name === 'string' ? plan.name : undefined]))
      return Promise.all(sortByOrder(allScripts).map(async script => {
        const spec = adapters.get(script.adapter)
        const accountRows = await Promise.all(sortByOrder(accountsByScript.get(script.id) ?? []).map(async account => {
          const { id, name, enabled, planId, lastStatus, lastRunAt } = account
          const tags = await accountTags(spec, script, account)
          return { id, name, enabled: enabled !== false, plan: planId ? plans.get(planId) : undefined,
            ...(lastRunAt ? { lastStatus: lastStatus ?? '未知', lastRunAt } : {}), ...(tags?.length ? { tags } : {}) }
        }))
        return { ...summary(script, accountRows.length), accountRows }
      }))
    },
    'accounts.edits': input => (scripts.getAccount(required(input, 'accountId', '账号'))?.edits ?? []).map(({ at, by, fields }) => ({ at: new Date(at).toLocaleString('zh-CN', { hour12: false }), by, fields: fields.join('、') })),
    'scripts.permanent-changes': async input => {
      const script = scripts.get(required(input, 'scriptId', '托管'))
      if (!script) throw new Error('托管不存在')
      return [...Map.groupBy(await managed().persistent(script.adapter), item => item.file)].map(([file, items]) => ({
        id: `${script.adapter}/${file}`, file, at: new Date(items[0]!.at).toLocaleString('zh-CN', { hour12: false }),
        original: items.map(item => `${item.path.join('.')}：${item.existed ? JSON.stringify(item.original) : '没有这一项'}`).join('；'),
      }))
    },
    'scripts.migrationPaths': input => migrationPaths(scripts.get(required(input, 'id', '托管'))),
  }, {
    'scripts.create': async (input, actor, isCurrent) => {
      const { id, name, adapter } = await scripts.save(input, savedBy(actor, isCurrent))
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
    'scripts.run': async (input, actor) => {
      const snapshot = await scripts.snapshot(required(input, 'id', '托管'), runOptions(input))
      await scripts.validateRun(snapshot)
      return (await runner.startAsync({ ...snapshot, initiator: initiatorOf(actor) })).run
    },
    'scripts.toggle': input => {
      const { value } = input
      if (value !== undefined && typeof value !== 'boolean') throw new Error('启用状态必须为布尔值')
      return scripts.toggle(required(input, 'id', '托管'), value)
    },
    'accounts.create': async (input, actor, isCurrent) => {
      const { id, scriptId, name } = await scripts.saveAccount(input, savedBy(actor, isCurrent))
      return { id, scriptId, name }
    },
    'accounts.run': async (input, actor) => {
      const account = scripts.getAccount(required(input, 'id', '账号'))
      const script = account && scripts.get(account.scriptId)
      if (!account || !script) throw new Error('账号或托管不存在')
      const snapshot = scripts.forAccount(script, account.id)
      await scripts.validateRun(snapshot)
      return (await runner.startAsync({ ...snapshot, initiator: initiatorOf(actor) })).run
    },
    'scripts.revert-changes': async input => {
      const [, adapter, file] = /^([^/]+)\/(.+)$/su.exec(required(input, 'id', '记录')) ?? []
      if (!adapter || !file) throw new Error('记录无效')
      await managed().revertPersistent(adapter, file, adapters.get(adapter)?.isolation.idle)
      return { message: '已写回改动前的值' }
    },
    'scripts.delete': input => scripts.deleteScript(required(input, 'id', '托管')),
    'scripts.copy': async input => ({ id: (await scripts.copyScript(required(input, 'id', '托管'))).id }),
    'scripts.move-up': input => scripts.move('scripts', required(input, 'id', '托管'), 'up'),
    'scripts.move-down': input => scripts.move('scripts', required(input, 'id', '托管'), 'down'),
    'accounts.delete': input => scripts.deleteAccount(required(input, 'id', '账号')),
    'accounts.copy': async input => ({ id: (await scripts.copyAccount(required(input, 'id', '账号'))).id }),
    'accounts.move-up': input => scripts.move('accounts', required(input, 'id', '账号'), 'up'),
    'accounts.move-down': input => scripts.move('accounts', required(input, 'id', '账号'), 'down'),
    'accounts.reorder': input => scripts.move('accounts', required(input, 'id', '账号'), { id: required(input, 'to', '目标账号') }),
    'accounts.toggle': async input => {
      const value = input.value === undefined ? input.enabled : input.value
      if (value !== undefined && typeof value !== 'boolean') throw new Error('参与调度必须为布尔值')
      const account = await scripts.toggleAccount(required(input, 'id', '账号'), value)
      return { id: account.id, enabled: account.enabled !== false }
    },
  }, { level: 3, shared: ['accounts.create'], queries: { 'scripts.permanent-changes': 4 }, actions: {
    // Creating a 托管 picks the program and paths it runs with.
    'scripts.create': input => ({ level: input.id ? 3 : 4 }), 'scripts.import-template': 4, 'scripts.revert-changes': 4,
    'scripts.run': input => ({ level: input.overrides === undefined ? 3 : 4 }),
    // Owners save their own accounts; which settings they may change is decided per field (server/account-form.ts).
    'accounts.create': input => ({ level: input.id ? 2 : 3, permit: 'edit', scriptId: input.scriptId as string, accountId: input.id as string | undefined }),
  }, operations: {
    'scripts.workbench': { name: '列出托管和账号', description: '全部托管和它们下面的账号，包含启用状态和计划。', output: '托管列表' },
    'scripts.migrationPaths': { name: '查看旧 AUTO-MAS 路径', description: '从旧版导入、尚未配置执行插件的托管当时使用的路径。', params: textParams({ id: '托管 ID' }) },
    'accounts.edits': { name: '查看账号修改记录', description: '谁在什么时候改了账号的哪些设置。', params: textParams({ accountId: '账号 ID' }) },
    'scripts.create': { name: '保存托管', description: '新建托管，或在带 id 时修改已有托管。字段由专项决定，先打开 /scripts/<托管 ID>/edit 或 /scripts/new/<专项 ID> 读取表单。',
      params: Schema.object({ id: Schema.string().description('托管 ID，留空新建'), name: Schema.string().required().description('托管名称'), adapter: Schema.string().required().description('专项 ID') }), listedFrom: 3 },
    'scripts.import-template': { name: '导入通用脚本模板', description: '用分享的模板 JSON 新建一个通用脚本托管。模板会指定要运行的程序，先核对来源。' },
    'scripts.run': { name: '运行托管', description: '立即运行一个托管的全部账号，或只运行指定的账号。', params: textParams({ id: '托管 ID' }, { accountId: '账号 ID' }), effect: 'run', listedFrom: 3 },
    'scripts.delete': { name: '删除托管', description: '删除托管和它下面的全部账号，不能恢复。', params: textParams({ id: '托管 ID' }), effect: 'destructive' },
    'scripts.copy': { name: '复制托管', params: textParams({ id: '托管 ID' }), output: '新托管的 ID' },
    'scripts.move-up': { name: '上移托管', params: textParams({ id: '托管 ID' }) }, 'scripts.move-down': { name: '下移托管', params: textParams({ id: '托管 ID' }) },
    'scripts.permanent-changes': { name: '查看永久改动', description: 'MASuzuran 在专项脚本的文件里留下的改动和改动前的值。', params: textParams({ scriptId: '托管 ID' }) },
    'scripts.revert-changes': { name: '撤销永久改动', description: '把文件里改过的设置写回改动前的值，之后在脚本里对这些设置的修改也会被覆盖。', params: textParams({ id: '记录 ID，来自「查看永久改动」' }), effect: 'destructive' },
    'accounts.create': { name: '保存账号', description: '新建游戏账号，或在带 id 时修改已有账号。字段由专项决定，先打开账号设置页读取表单，再交回要保存的字段。',
      params: Schema.object({ id: Schema.string().description('账号 ID，留空新建'), scriptId: Schema.string().required().description('托管 ID'), name: Schema.string().required().description('账号备注') }), listedFrom: 2 },
    'accounts.run': { name: '运行账号', description: '立即运行一个账号，会占用设备。', params: textParams({ id: '账号 ID' }), effect: 'run' },
    'accounts.delete': { name: '删除账号', description: '删除游戏账号的设置和凭据，不能恢复。', params: textParams({ id: '账号 ID' }), effect: 'destructive' },
    'accounts.copy': { name: '复制账号', params: textParams({ id: '账号 ID' }), output: '新账号的 ID' },
    'accounts.move-up': { name: '上移账号', params: textParams({ id: '账号 ID' }) }, 'accounts.move-down': { name: '下移账号', params: textParams({ id: '账号 ID' }) },
    'accounts.reorder': { name: '调整账号顺序', description: '把一个账号移到同一托管下另一个账号现在的位置。', params: textParams({ id: '要移动的账号 ID', to: '目标位置的账号 ID' }) },
    'scripts.list': { workflow: true, name: '列出托管', category: '宿主数据', description: '列出全部托管的摘要。', output: '托管列表' },
    'accounts.list': { workflow: true, name: '列出账号', category: '宿主数据', description: '列出一个托管下的账号摘要。',
      params: Schema.object({ scriptId: Schema.string().default('').description('托管 ID') }), output: '账号列表' },
    'scripts.toggle': { workflow: true, name: '启停托管', category: '宿主数据', description: '启用或停用一个托管。',
      params: Schema.object({ id: Schema.string().default('').description('托管 ID'), value: Schema.boolean().default(true).description('启用') }), output: '托管' },
    'accounts.toggle': { workflow: true, name: '启停账号', category: '宿主数据', description: '让一个账号参与或退出调度。',
      params: Schema.object({ id: Schema.string().default('').description('账号 ID'), value: Schema.boolean().default(true).description('参与调度') }), output: '账号状态' },
  } })

  /** One sealed password of a script or account, when the caller of `level` finds that field in the form. */
  function savedSecret(rules: readonly Field[], stored: Input, owner: SecretOwner, key: unknown, level: AccessLevel) {
    const field = rules.find(field => field.key === key)
    if (field?.kind !== 'password' || fieldAccess(field, level) === 'hidden') throw new Error('没有可查看的密码字段')
    return (ctx.get('mas.field-secrets') as FieldSecrets | undefined)?.reveal(stored[field.key], owner, field.key)
  }
  ui.secretSource(ctx, 'scripts.secret', { reveal(input, actor) {
    const script = scripts.get(required(input, 'id', '托管'))
    const spec = script && adapters.get(script.adapter)
    if (!spec) throw new Error('托管不存在或专项未启用')
    return savedSecret(levelled(spec.scriptFields, spec.scriptSections), script.adapterConfig as Input | undefined ?? {}, { kind: 'script', id: script.id }, input.key, actor.level)
  } })
  ui.secretSource(ctx, 'accounts.secret', { reveal(input, actor) {
    const account = scripts.getAccount(required(input, 'id', '账号'))
    const script = account && scripts.get(account.scriptId)
    if (!script) throw new Error('账号不存在')
    const spec = adapters.get(script.adapter)
    return savedSecret(accountRules(spec, notifications()?.accountFields(script.adapter)), accountValues(spec, account), { kind: 'account', id: account.id }, input.key, actor.level)
  } })

  function editor(path: string, adapter: string, script?: Script, actor?: AccessPrincipal): Page | undefined {
    const spec = adapters.get(adapter)
    if (!spec) return undefined
    const runtime = runtimeFields(spec)
    const plannable = scripts.plans.fields(adapter)
    const plan = plannable.script.length || plannable.account.length ? [planField(scripts.plans.adapterClock(adapter, script), 'script')] : []
    // The script program comes before the adapter's fields, which often depend on it (profiles, project options).
    const fields = [...inSection('基本信息', [...basic, ...runtime.filter(field => field.key === 'enabled')]), ...inSection('脚本程序', installationFields(ui, spec, script)),
      ...inSection('专项配置', levelled(spec.scriptFields, spec.scriptSections)),
      ...inSection('关联设备', [...associations(ui, spec, script), ...policyFields(spec)]), ...plan, ...inSection('运行限制', runtime.filter(field => field.key !== 'enabled'))]
    const noticeFields = notifications()?.scriptFields(spec.id) ?? []
    fields.push(...inSection('通知', noticeFields))
    const stored: Input = script ? { ...script, ...legacyValues(spec, script, 'script'), ...(script.adapterConfig as Input | undefined), emulatorId: script.emulatorId,
      gameId: script.gameId, installationId: script.installationId, targetClose: script.targetClose ?? followAdapter, targetRunning: script.targetRunning ?? followAdapter, planId: script.planId,
      ...scriptNoticeValues(script, noticeFields) } : { name: `新${spec.title.split(' · ', 1)[0]}托管` }
    const unavailable = spec.supports?.()
    const parent = script ? `/scripts/${script.id}` : '/scripts/new'
    return { id: 'script-editor', path, nav: false, parent, title: `配置${spec.title}`, description: spec.description,
      links: [...script?.planId ? [{ label: '编辑计划', href: `/plans/${script.planId}` }] : [], ...spec.links ?? []],
      components: [...migrationNote(script), ...(unavailable ? [{ type: 'text' as const, title: '当前主机不可用', text: unavailable }] : [{
        type: 'form' as const, title: '托管配置', action: 'scripts.create', ...formValues(fields, stored, actor?.level ?? 5, field => ui.hooksFor(field),
          script && { source: 'scripts.secret', input: { id: script.id } }),
        sections: [...spec.scriptSections ?? [], ...scriptSections], fixed: { adapter, ...targetPlatforms(spec), ...(script ? { id: script.id } : {}) },
        submitLabel: script ? '保存配置' : '创建托管', successHref: '/scripts/{id}',
      }])],
    }
  }

  ui.pageRoutes(ctx, (path, actor) => {
    if (path === '/scripts/new') return {
      id: 'script-new', path, nav: false, parent: '/scripts', title: '新建托管', description: '选择专项类型，再填写该专项所需的配置。',
      components: ['通用', '游戏专项'].flatMap(group => {
        const specs = adapters.list().filter(spec => (spec.group ?? '游戏专项') === group)
        if (!specs.length) return []
        // Titles start with the game, so sorting keeps the adapters of one game together.
        if (group === '游戏专项') specs.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'))
        return [{ type: 'choices' as const, title: group === '通用' ? '通用执行器' : '游戏专项', items: specs.map(spec => ({
          label: spec.title, description: spec.description, icon: spec.icon, tag: spec.supports?.() || undefined, href: `/scripts/new/${spec.id}`,
        })) }]
      }),
    }
    const creation = /^\/scripts\/new\/([\w-]+)$/.exec(path)
    if (creation) return editor(path, creation[1], undefined, actor)
    const match = /^\/scripts\/([\w-]+)(?:\/(.*))?$/.exec(path)
    if (!match) return undefined
    const [, id, route = ''] = match
    const script = scripts.get(id)
    if (!script) return undefined
    const base = `/scripts/${id}`
    if (route === 'edit') return editor(path, script.adapter, script, actor)
    if (script.adapter === 'legacy' && route === 'reconfigure') return {
      id: 'script-reconfigure', path, nav: false, parent: base, title: '配置迁移后的托管', description: '选择当前可用的执行插件并核对所需参数。原有账号及关联队列会保留。',
      components: [{ type: 'choices', title: '选择可用执行插件', items: adapters.list().map(spec => ({
        label: spec.title, description: spec.description, icon: spec.icon, tag: spec.supports?.() || undefined, href: `${base}/reconfigure/${spec.id}`,
      })) }],
    }
    const newAdapter = /^reconfigure\/([\w-]+)$/.exec(route)
    if (newAdapter && script.adapter === 'legacy') return editor(path, newAdapter[1], script, actor)
    const accountEdit = /^accounts\/([\w-]+)\/edit$/.exec(route)
    if (route === 'accounts/new' || accountEdit) {
      const account = accountEdit ? scripts.getAccount(accountEdit[1]) : undefined
      if (accountEdit && (!account || account.scriptId !== id)) return undefined
      return { id: 'account-editor', path, nav: false, parent: base, title: account ? '编辑账号' : '添加账号', description: script.name,
        links: account?.planId ? [{ label: '编辑计划', href: `/plans/${account.planId}` }] : undefined,
        components: [{ ...accountForm({ ui, adapters, scripts, notifications: notifications() }, script, account, actor?.level ?? 5), successHref: base },
          ...account?.edits?.length ? [{ type: 'table' as const, title: '最近修改', query: 'accounts.edits', queryInput: { scriptId: id, accountId: account.id },
            columns: [{ key: 'at', label: '时间' }, { key: 'by', label: '修改者' }, { key: 'fields', label: '修改的设置' }] }] : []],
      }
    }
    if (route) return undefined
    const spec = adapters.get(script.adapter)
    const { runnable, canReconfigure } = summary(script)
    return { id: 'script-detail', path, nav: false, parent: '/scripts', title: script.name, description: spec?.title ?? `专项暂不可用 · ${script.adapter}`,
      links: [{ label: '添加账号', href: `${base}/accounts/new`, primary: true }, ...(spec ? [{ label: '编辑托管', href: `${base}/edit` }] : []),
        ...(runnable ? [{ label: '新建运行', href: `/queues/new-run/script/${id}` }] : []),
        ...(canReconfigure ? [{ label: '配置执行插件', href: `${base}/reconfigure` }] : [])],
      components: [...(spec?.detailComponents?.(script) ?? []), { type: 'table', title: '账号列表', query: 'accounts.list', queryInput: { scriptId: id }, columns: accountsColumns,
        reorder: 'accounts.reorder', rowActions: [{ label: '编辑', href: `${base}/accounts/{id}/edit` }, { label: '切换启用', id: 'accounts.toggle' },
          { id: 'accounts.move-up', label: '上移', menu: true }, { id: 'accounts.move-down', label: '下移', menu: true },
          { id: 'accounts.copy', label: '复制', menu: true }, { id: 'accounts.delete', label: '删除', menu: true, confirm: '删除该账号？此操作不能撤销。' }],
      }, ...specialBehaviour(spec), ...permanentChanges(script, spec)],
    }
  }, { match: path => /^\/scripts\/(?:new|[\w-]+\/reconfigure)(?:\/|$)/u.test(path) ? 4 : path.startsWith('/scripts/') ? 3 : undefined })
}
