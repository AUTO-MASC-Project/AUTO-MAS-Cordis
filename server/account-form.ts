import { createHash } from 'node:crypto'
import { optionalText, targetSupport, type AdapterCatalog, type AdapterSpec } from './adapters.ts'
import { adminLevel, type AccessLevel } from './access-policy.ts'
import type { Account, Script } from './execution.ts'
import { FieldError, fieldAccess, fieldIssue, fieldsForLevel, levelled, mergeFields } from './fields.ts'
import { clearedSecrets, isSealed } from './field-secrets.ts'
import { defaultGameClock, type GameClock } from './game-clock.ts'
import { legacyDraft } from './migration/convert.ts'
import type { NotificationService } from './notifications/service.ts'
import type { ScriptManager } from './script-manager.ts'
import type { Component, Field, FieldHooks, FormSection, Input, UiRegistry } from './ui.ts'

/**
 * The account form (docs/contracts/access.md): one set of fields for administrators and for the user who owns the account.
 * What a caller sees and may change follows from the level of each field, both here and when saving.
 */

type EditorValue = string | number | boolean | string[]
type HookLookup = (field: Field) => FieldHooks | undefined

/** Puts fields that do not name their own section into `title`. Adapter fields keep the sections they declare. */
export const inSection = (title: string, fields: Field[]): Field[] => fields.map(field => field.section ? field : { ...field, section: title })

const basicFields: Field[] = [
  { key: 'name', label: '账号备注', required: true, hint: '用于托管列表、调度选择和运行历史。', level: 3, readLevel: 2 },
  { key: 'remainingDays', label: '剩余天数', kind: 'number', min: -1, max: 9999, step: 1, default: -1, level: 3, readLevel: 2,
    hint: '-1 表示不限。每天首次成功运行后减 1，减到 0 时该账号不再参与调度。' },
  { key: 'note', label: '备注说明', kind: 'textarea', maxLength: 500, level: 3, hint: '仅供管理人员查看，例如账号用途或到期时间。用户看不到。' },
  { key: 'enabled', label: '参与调度', kind: 'boolean', default: true, level: 3, readLevel: 2 },
]
const loginField: Field = { key: 'loginAccount', label: '登录账号', level: 2, hint: '记录游戏账号标识，执行时由所选执行插件的配置决定。' }
const hookFields: Field[] = [
  { key: 'scriptBefore', label: '任务前脚本', maxLength: 1000, level: 4,
    hint: '该账号每次运行前执行一次，重试时不会重复执行。支持 .bat .cmd .ps1 .py .js .sh .exe；失败只记录并通知，不会中断任务。' },
  { key: 'scriptAfter', label: '任务后脚本', maxLength: 1000, level: 4, hint: '该账号运行结束后执行一次，任务失败或被取消也会执行。' },
]
/** Settings whose options depend on the installed plugins; only their level matters when saving. */
const linkFields: Field[] = [
  { key: 'emulatorId', label: '模拟器', level: 3 },
  { key: 'gameId', label: '游戏', level: 3 }, { key: 'planId', label: '计划表', level: 3 },
]

const accountSections: FormSection[] = [
  { title: '基本信息' }, { title: '专项配置', description: '这个账号运行的内容，留空时继承托管配置。' },
  { title: '登录凭证', description: '切换账号所需的登录信息。' },
  { title: '运行设备', description: '留空时继承托管配置。', collapsed: true },
  { title: '计划表', description: '按游戏日覆盖设置，优先于托管和队列的计划。', collapsed: true },
  { title: '前后脚本', description: '每次运行前后执行的本机脚本。', collapsed: true },
  { title: '单独通知', description: '把这个账号的通知额外发给它自己的接收方，例如本人的邮箱。', collapsed: true },
]

/** Every field an account is saved with, as the level check sees it. */
export function accountRules(spec: Pick<AdapterSpec, 'accountFields' | 'accountSections'> | undefined, notifyFields: readonly Field[] = []): Field[] {
  const own = levelled(spec?.accountFields ?? [], spec?.accountSections)
  const keys = new Set(own.map(field => field.key))
  return [...own, ...[...basicFields, loginField, ...hookFields, ...linkFields, ...notifyFields].filter(field => !keys.has(field.key))]
}

/** Starting values converted from AUTO-MAS at import time, offered until the entry is first saved for that adapter. */
export function legacyValues(spec: Pick<AdapterSpec, 'id'> | undefined, row: object, scope: 'script' | 'account'): Input {
  const draft = legacyDraft(row)
  if (!spec || !draft) return {}
  if (scope === 'script' && draft.adapter !== spec.id) return {}
  return draft.values
}

/** The account form's「单独通知」values: recipients are keyed `notifyTo.<channel>`; sealed ones only mark the field as saved. */
function accountNotifyValues(account: Account | undefined): Input {
  const notify = account?.notify
  if (!notify) return {}
  return { notifyEnabled: notify.enabled, ...notify.kinds ? { notifyKinds: notify.kinds } : {},
    ...Object.fromEntries(Object.entries(notify.to ?? {}).map(([channel, value]) => [`notifyTo.${channel}`, value])) }
}

/** The stored settings of an account under the keys of its form. Passwords are sealed values. */
export function accountValues(spec: Pick<AdapterSpec, 'id'> | undefined, account: Account): Input {
  return { emulatorId: account.emulatorId, gameId: account.gameId, planId: account.planId,
    ...legacyValues(spec, account, 'account'), ...account.accountConfig as Input | undefined, name: account.name, loginAccount: account.loginAccount,
    enabled: account.enabled, note: account.note, remainingDays: account.remainingDays ?? -1, scriptBefore: account.scriptBefore, scriptAfter: account.scriptAfter,
    ...accountNotifyValues(account) }
}

/** The secret source that hands out the passwords of a form, and the input naming their owner. */
export type FormSecrets = { source: string; input: Input }

/** Marks password fields that hold a sealed value, so the form can say so without ever receiving the value. */
export function markSaved(fields: Field[], stored: Input, secrets?: FormSecrets): Field[] {
  return fields.map(field => field.kind === 'password' && isSealed(stored[field.key])
    ? { ...field, saved: true, ...secrets && { reveal: { source: secrets.source, input: { ...secrets.input, key: field.key } } } } : field)
}

/** Stored values in the shape the form controls take. Passwords are left out. */
export function initial(input: Input, fields: readonly Field[]): Record<string, EditorValue> {
  const value: Record<string, EditorValue> = {}
  for (const field of fields) {
    const data = input[field.key]
    if (field.kind === 'password' || data == null) continue
    if ((field.kind === 'textarea' || field.kind === 'json-object' || field.kind === 'json') && typeof data === 'object') value[field.key] = JSON.stringify(data, null, 2)
    else if ((field.kind === 'form' || field.kind === 'list') && typeof data === 'object') value[field.key] = JSON.stringify(data)
    else if (typeof data === 'number' || typeof data === 'boolean' || typeof data === 'string') value[field.key] = data
    else if (Array.isArray(data) && data.every(item => typeof item === 'string')) value[field.key] = data
  }
  return value
}

/**
 * Stored values for a form shown to a caller of `level`, and the fields to show. Hooks that split a value by level turn
 * it into the caller's part; a field whose value they cannot show is left out.
 */
export function formValues(fields: readonly Field[], stored: Input, level: AccessLevel, lookup: HookLookup, secrets?: FormSecrets): { fields: Field[]; initial: Record<string, EditorValue> } {
  const values = { ...stored }
  const shown = level >= adminLevel ? [...fields] : fields.filter(field => {
    const hooks = lookup(field)?.level
    if (!hooks || stored[field.key] === undefined || fieldAccess(field, level) === 'hidden') return true
    try { values[field.key] = hooks.read(stored[field.key], level) } catch { return false }
    return true
  })
  return { fields: markSaved(shown, stored, secrets), initial: initial(values, shown) }
}

/**
 * What to save when a caller of `level` submits a form: settings above the level keep their stored value, a different value
 * for one of them throws FieldError. `fields` carry explicit levels, see `levelled`.
 */
export function mergeForLevel(fields: readonly Field[], submitted: Input, stored: Input, level: AccessLevel, lookup: HookLookup): Input {
  const merged = mergeFields(fields, submitted, stored, level)
  const cleared = clearedSecrets(submitted)
  for (const field of fields) {
    const { key } = field
    const value = submitted[key]
    const empty = value === undefined || value === null || value === ''
    if (fieldAccess(field, level) !== 'edit') {
      if (cleared.has(key)) throw new FieldError(key, `没有权限修改${field.label}`)
      continue
    }
    if (field.kind === 'password' && empty && isSealed(stored[key]) && !cleared.has(key)) merged[key] = stored[key]
    const hooks = level < adminLevel ? lookup(field)?.level : undefined
    if (!hooks) continue
    if (empty && stored[key] !== undefined) {
      // The form left out a value the hooks could not show; it must not count as emptied.
      try { hooks.read(stored[key], level) } catch { merged[key] = stored[key]; continue }
    }
    const issue = fieldIssue(field, value)
    if (issue) throw new FieldError(key, issue)
    try { merged[key] = hooks.merge(empty ? undefined : value, stored[key], level) }
    catch (error) { throw new FieldError(key, error instanceof Error ? error.message : String(error)) }
  }
  return merged
}

/** The key a form carries its revision under. It is not a field, so it never becomes part of a configuration. */
export const revisionKey = '$revision'

/**
 * Identifies the stored values a caller of `level` may change. A form sends the one it was opened with, so that saving an old
 * page cannot undo what someone else saved since. Settings above the level do not count: such a form never writes them.
 */
export function formRevision(fields: readonly Field[], stored: Input, level: AccessLevel, lookup: HookLookup): string {
  const own = fields.filter(field => fieldAccess(field, level) === 'edit')
  const { fields: shown, initial } = formValues(own, stored, level, lookup)
  const values = shown.map(({ key, kind }) => [key, kind === 'password' ? stored[key] : initial[key]] as const)
    .filter(([, value]) => value !== undefined && value !== null && value !== '').sort(([a], [b]) => a < b ? -1 : 1)
  return createHash('sha256').update(JSON.stringify(values)).digest('base64url')
}

/** Labels of the fields whose stored value differs between two versions. Values are never part of the result. */
export function changedFields(fields: readonly Field[], before: Input, after: Input): string[] {
  const text = (field: Field, value: unknown) => value === undefined || value === null || value === ''
    ? field.default === undefined ? '' : JSON.stringify(field.default) : JSON.stringify(value)
  return [...new Set(fields.filter(field => text(field, before[field.key]) !== text(field, after[field.key])).map(field => field.label))]
}

/** Device and game fields the adapter's declaration allows (docs/contracts/targets.md §2.4). None when it declares no targets. */
export function associations(ui: UiRegistry, spec: AdapterSpec | undefined, selected?: { emulatorId?: unknown; gameId?: unknown }): Field[] {
  const targets = spec?.targets
  if (!targets) return []
  const { platforms } = targetPlatforms(spec)
  const select = (key: 'emulatorId' | 'gameId', label: string, source: string, sourceInputs?: string[]): Field => {
    const value = optionalText(selected?.[key])
    if (ui.hasOptionSource(source)) return { key, label, kind: 'select', source, ...(sourceInputs ? { sourceInputs } : {}), level: 3 }
    return { key, label, kind: 'select', options: value ? [{ value, label: value }] : [], level: 3 }
  }
  const fields: Field[] = []
  // A managed emulator profile is one instance, so choosing the profile chooses the instance.
  if (targetSupport(targets, 'emulator')) fields.push(select('emulatorId', '关联模拟器', 'emulators.options'))
  if (platforms) fields.push(select('gameId', '关联游戏', 'games.options', ['platforms', 'games']))
  return fields
}

/** Input of the game option source, passed through the form's fixed values: the platforms and games the adapter supports. */
export function targetPlatforms(spec: AdapterSpec | undefined): { platforms?: string; games?: string; kinds?: string } {
  const targets = spec?.targets
  const kinds = spec?.installation ? { kinds: spec.installation.kinds.join(',') } : {}
  if (!targets) return kinds
  return { ...kinds, ...targets.games ? { games: targets.games.join(',') } : {}, platforms: [targetSupport(targets, 'emulator') && 'android', targetSupport(targets, 'pc') && 'pc', targetSupport(targets, 'cloud') && 'cloud'].filter(Boolean).join(',') }
}

/** The plan select of the script and account editors (docs/contracts/plans.md §2.10). */
export function planField(clock: GameClock, scope: 'script' | 'account'): Field {
  return { key: 'planId', label: '计划表', kind: 'select', source: 'plans.options', sourceBy: scope === 'script' ? 'adapter' : 'scriptId',
    ...scope === 'account' ? { sourceInputs: ['id'] } : {}, section: '计划表', level: 3,
    hint: `按${clock.label}换日。留空表示不使用计划，在「计划」页面新建和编辑计划。` }
}

/** Builds the form of an account for a caller of `level`. The host still removes what the level may not see. */
export function accountForm(services: { ui: UiRegistry; adapters: AdapterCatalog; scripts: ScriptManager; notifications?: NotificationService },
  script: Script, account: Account | undefined, level: AccessLevel): Component {
  const { ui, scripts } = services
  const spec = services.adapters.get(script.adapter)
  const own = levelled(spec?.accountFields ?? [], spec?.accountSections)
  const devices = spec?.targets && spec.targets.perAccount !== false
    ? associations(ui, spec, account).map(field => field.key === 'emulatorId' ? { ...field, label: '账号单独使用的模拟器', hint: '留空时继承托管配置。托管使用桌面或云游戏时，选择模拟器后不再继承该游戏。' }
      : field.key === 'gameId' ? { ...field, label: '账号单独使用的游戏', hint: '留空时继承托管配置。选择桌面或云游戏时不再继承托管的模拟器。' } : field)
    : []
  const plannable = scripts.plans.fields(script.adapter)
  let clock = defaultGameClock
  try { clock = scripts.plans.clockFor({ adapter: script.adapter, adapterConfig: script.adapterConfig, accountConfig: account?.accountConfig }) } catch { /* default */ }
  const fields = [
    ...inSection('基本信息', basicFields),
    ...inSection('登录凭证', account?.loginAccount && !own.some(field => field.key === 'loginAccount') ? [loginField] : []),
    ...inSection('专项配置', own), ...inSection('运行设备', devices),
    ...plannable.script.length || plannable.account.length ? [planField(clock, 'account')] : [],
    ...inSection('前后脚本', hookFields), ...inSection('单独通知', services.notifications?.accountFields(script.adapter) ?? []),
  ]
  const stored = account ? accountValues(spec, account) : { name: '新账号' }
  const values = formValues(fields, stored, level, field => ui.hooksFor(field), account && { source: 'accounts.secret', input: { id: account.id } })
  return { type: 'form', title: '账号配置', action: 'accounts.create', ...values, sections: [...spec?.accountSections ?? [], ...accountSections],
    fixed: { scriptId: script.id, ...targetPlatforms(spec), ...(account ? { id: account.id, [revisionKey]: scripts.accountRevision(account, level) } : {}) }, submitLabel: account ? '保存账号' : '添加账号' }
}

/** Whether a caller of `level` finds anything to change in an account form. */
export function canEditForm(form: Component, level: AccessLevel): boolean {
  return fieldsForLevel(form.fields ?? [], level, { values: { ...form.initial, ...form.fixed }, sections: form.sections }).some(field => !field.readonly)
}
