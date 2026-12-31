import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path'
import type { Context } from 'cordis'
import { AdapterCatalog, adapterTargets, optionalText, targetSupport, textList, type AdapterSpec, type AdapterTargets, type TargetClose, type TargetKind, type TargetRunning } from './adapters.ts'
import type { DatabaseMirror, DatabaseTransaction, MasDatabase } from './database.ts'
import type { ManagedScript } from './core-models.ts'
import { accountTarget, forAccount, targetsFor, type Account, type AccountNotify, type Script, type ScriptNotify } from './execution.ts'
import { owned, type Feature } from './features.ts'
import type { Row } from './storage.ts'
import { managedEmulator, profileInstance, type EmulatorProfile } from './environment/emulators.ts'
import type { CloudProvider, GameProfile, TargetPlan } from './environment/games.ts'
import type { Installation, InstallationSnapshot } from './environment/installations.ts'
import { acceptsGame, gameCatalog, gameIdentity, identityLabel, parseIdentity, type GameDefinition } from './environment/game-catalog.ts'
import { launchUrl } from './environment/host.ts'
import { starwardSettings } from './environment/starward.ts'
import { FieldError, StaleFormError, fieldAccess, fieldIssue, levelled, parseFields, visibleFields } from './fields.ts'
import { accountRules, accountValues, changedFields, formRevision, legacyValues, mergeForLevel, revisionKey } from './account-form.ts'
import { adminLevel, type AccessLevel } from './access-policy.ts'
import type { Component, Field, Input, UiRegistry } from './ui.ts'
import { clearedSecrets, isSealed, isSecretField, type FieldSecrets } from './field-secrets.ts'
import { PlanService } from './plans.ts'
import type { NotificationService } from './notifications/service.ts'
import { parseNoticeKind } from './notifications/types.ts'

type AssociationReader<T> = { get(id: string): (Partial<T> & { id: string; enabled?: boolean }) | undefined }
type GameReader = AssociationReader<GameProfile> & { cloudProvider?(service: string | undefined): CloudProvider | undefined; cloudLabel?(service: string | undefined): string; catalog?(): GameDefinition[] }
/** Profiles that scripts link to. Absent while the environment plugin is disabled. */
type InstallationReader = AssociationReader<Installation> & { snapshot(installation: Installation): InstallationSnapshot; label(kind: string | undefined): string }
type EnvironmentReader = { emulators: AssociationReader<EmulatorProfile>; games: GameReader; installations?: InstallationReader }
type Associations = {
  environment?: () => EnvironmentReader | undefined
  /** The UI registry, for form sources' `parse` and `level` hooks and the option source checks before saving. */
  ui?: () => Pick<UiRegistry, 'hooksFor' | 'checkSourcedValues'> | undefined
  /** The notification center, for the account's own recipients and the 托管's per-kind switches. */
  notifications?: () => Pick<NotificationService, 'accountFields'> | undefined
}
/**
 * On whose behalf a configuration is saved. Without a level everything may change, which is what the host's own callers need.
 * `authorize` throws when the caller lost access; it runs again right before the row is written.
 */
export type SaveCaller = { level?: AccessLevel; actor?: string; authorize?: () => void }
/** How many entries the change record of an account keeps. */
const editLimit = 20
type ConfigurationIssue = { kind: 'adapter' | 'emulator' | 'game' | 'target' | 'installation'; message: string; targetId?: string }

const targetLabels: Record<TargetKind, string> = { emulator: '模拟器', pc: '桌面游戏', cloud: '云游戏', other: '其它' }
const closePolicies: readonly TargetClose[] = ['started', 'always', 'never']
const runningPolicies: readonly TargetRunning[] = ['restart', 'reuse']

/** The target kind a game profile runs on: Android games run on an emulator. */
export function gameTargetKind(game: Partial<GameProfile> | undefined): TargetKind | undefined {
  return game?.platform === 'android' ? 'emulator' : game?.platform === 'pc' ? 'pc' : game?.platform === 'cloud' ? 'cloud' : undefined
}

/** Which kind a selection resolves to, or why it cannot run. */
function selectionKind(targets: AdapterTargets, emulator: Partial<EmulatorProfile> | undefined, game: Partial<GameProfile> | undefined): TargetKind | string {
  const gameKind = game ? gameTargetKind(game) : undefined
  if (game && !gameKind) return '游戏配置的平台无效，请重新保存游戏配置'
  if (emulator && gameKind && gameKind !== 'emulator') return '模拟器只能与安卓游戏一起使用'
  const kind = gameKind ?? (emulator ? 'emulator' : 'other')
  if (kind === 'other') return targetSupport(targets, 'other') ? 'other' : '请选择启动目标'
  return targetSupport(targets, kind) ? kind : `该专项不支持${targetLabels[kind]}目标`
}

/** Which target fields the editor offers for a declaration (server/workspace.ts associations): none without `targets`. */
export function offeredTargets(spec: Pick<AdapterSpec, 'targets'> | undefined) {
  const targets = spec?.targets
  const has = (kind: TargetKind) => !!targets && !!targetSupport(targets, kind)
  return { emulator: has('emulator'), game: has('emulator') || has('pc') || has('cloud'), close: has('emulator') || has('pc') || has('cloud'), running: has('pc') }
}

/** The「跟随专项」option of the target policy selects; Element Plus treats an empty string as no value. */
export const followAdapter = 'adapter'

// A managed profile is one instance, so a profile saved before that rule must be edited first.
function assertInstance(emulator: Partial<EmulatorProfile> | undefined) {
  if (managedEmulator(emulator?.kind) && profileInstance(emulator) === undefined) throw new Error(`模拟器配置「${emulator?.name ?? ''}」未选择实例，请先在运行环境中编辑`)
}

function targetClose(value: unknown): TargetClose | undefined {
  if (value == null || value === '' || value === followAdapter) return undefined
  if (!closePolicies.includes(value as TargetClose)) throw new Error('「结束后关闭」的选项无效')
  return value as TargetClose
}

function targetRunning(value: unknown): TargetRunning | undefined {
  if (value == null || value === '' || value === followAdapter) return undefined
  if (!runningPolicies.includes(value as TargetRunning)) throw new Error('「游戏已在运行时」的选项无效')
  return value as TargetRunning
}

const protectedFields = new Set([
  'id', 'name', 'adapter', 'enabled', 'accountId', 'accountConfig', 'adapterConfig', 'emulatorId', 'gameId', 'installationId',
  'command', 'cwd', 'projectPath', 'installRoot', 'env', 'device',
])

function required(value: unknown, label: string) {
  const text = optionalText(value)
  if (!text) throw new Error(`请填写${label}`)
  return text
}

function record(value: unknown): value is Input {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function object(value: unknown, label: string): Input {
  if (value === undefined) return {}
  if (!record(value)) throw new Error(`${label}必须是 JSON 对象`)
  return value
}

function timeout(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > 86400) throw new Error('超时必须为 1 到 86400 秒')
  return value
}

/** Blank means "not set". Anything else must be a whole number in range. */
function optionalWhole(value: unknown, label: string, min: number, max: number): number | undefined {
  if (value == null || value === '') return undefined
  const number = Number(value)
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${label}必须是 ${min} 到 ${max} 的整数`)
  return number
}

async function checkFile(path: string, label: string, directory = false) {
  const metadata = await stat(path).catch(() => undefined)
  if (!(directory ? metadata?.isDirectory() : metadata?.isFile())) throw new Error(`${label}不存在或类型有误`)
}

async function checkExecutable(program: string, label: string, cwd?: string) {
  if (!program) throw new Error(`请配置${label}`)
  if (isAbsolute(program) || /[/\\]/u.test(program)) return checkFile(resolve(cwd || process.cwd(), program), label)
  const extensions = process.platform === 'win32' && !extname(program) ? ['', '.exe', '.com'] : ['']
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = join(directory.replace(/^"|"$/g, ''), `${program}${extension}`)
      if ((await stat(candidate).catch(() => undefined))?.isFile()) return
    }
  }
  throw new Error(`${label}未在 PATH 中找到`)
}

function runtimeFields(adapter: string, config: Input) {
  return adapter === 'general' || adapter === 'maafw' ? config : {}
}

function executionParameters(adapter: string, value: unknown): Pick<Script, 'args' | 'timeoutSeconds'> {
  const params = object(value, '临时执行参数')
  for (const key of Object.keys(params)) {
    if (!['args', 'timeoutSeconds'].includes(key)) throw new Error(`不支持的临时执行参数：${key}`)
  }
  const result: Pick<Script, 'args' | 'timeoutSeconds'> = {}
  if (Object.hasOwn(params, 'args')) {
    const args = params.args
    if (adapter !== 'general' || !Array.isArray(args) || args.some(item => typeof item !== 'string')) throw new Error('启动参数必须是通用脚本的字符串列表')
    result.args = args
  }
  if (Object.hasOwn(params, 'timeoutSeconds')) {
    if (typeof params.timeoutSeconds !== 'number') throw new Error('超时必须为 1 到 86400 秒')
    result.timeoutSeconds = timeout(params.timeoutSeconds)
  }
  return result
}

/**
 * The 托管's per-kind switches from `notice.<kind>` selects: 'follow' (or empty) follows the global rules, 'on' / 'off' force them.
 * Kinds the input does not name keep their stored switch.
 */
function scriptNotify(input: Input, previous: ScriptNotify | undefined): ScriptNotify | undefined {
  const kinds: Record<string, boolean> = { ...previous?.kinds }
  for (const [key, value] of Object.entries(input)) {
    if (!key.startsWith('notice.')) continue
    const kind = key.slice('notice.'.length)
    if (!parseNoticeKind(kind)) throw new Error(`通知种类无效：${kind}`)
    if (value === 'on' || value === true) kinds[kind] = true
    else if (value === 'off' || value === false) kinds[kind] = false
    else if (value === undefined || value === null || value === '' || value === 'follow') delete kinds[kind]
    else throw new Error('托管的通知设置无效')
  }
  return Object.keys(kinds).length ? { kinds } : undefined
}

/** Rows without an order keep their stored position after those that have one. */
export function sortByOrder<T extends { order?: number }>(rows: T[]): T[] {
  return rows.map((row, index) => ({ row, index })).sort((left, right) =>
    (left.row.order ?? Number.MAX_SAFE_INTEGER) - (right.row.order ?? Number.MAX_SAFE_INTEGER) || left.index - right.index).map(entry => entry.row)
}

type Mirrors = { scripts: DatabaseMirror<'scripts'>; accounts: DatabaseMirror<'accounts'>; games: DatabaseMirror<'games'> }

export class ScriptManager {
  private readonly database: MasDatabase
  /** Synchronous copies for the reads other services make while building pages and run snapshots. */
  private readonly mirrors: Mirrors
  private readonly adapters: AdapterCatalog
  private readonly associations: Associations

  private readonly secrets?: FieldSecrets
  /** Plans applied to every run snapshot (docs/contracts/plans.md §2.6). */
  readonly plans: PlanService
  /** Set when `create` made the plan service itself, which then ends with this manager. */
  private readonly ownedPlans?: PlanService

  private constructor(database: MasDatabase, mirrors: Mirrors, adapters: AdapterCatalog, associations: Associations, secrets: FieldSecrets | undefined,
    plans: PlanService, ownedPlans: PlanService | undefined) {
    this.database = database
    this.mirrors = mirrors
    this.adapters = adapters
    this.associations = associations
    this.secrets = secrets
    this.plans = plans
    this.ownedPlans = ownedPlans
  }

  /** Loads the mirrors the synchronous reads use. Call `dispose` when the manager is no longer used. */
  static async create(database: MasDatabase, adapters: AdapterCatalog, associations: Associations = {}, secrets?: FieldSecrets, plans?: PlanService): Promise<ScriptManager> {
    const opened: { dispose(): void }[] = []
    try {
      const open = async <K extends 'scripts' | 'accounts' | 'games'>(collection: K) => {
        const mirror = await database.mirror(collection)
        opened.push(mirror)
        return mirror
      }
      const mirrors: Mirrors = { scripts: await open('scripts'), accounts: await open('accounts'), games: await open('games') }
      const owned = plans ? undefined : await PlanService.create(database, adapters, { ui: () => associations.ui?.() })
      if (owned) opened.push(owned)
      return new ScriptManager(database, mirrors, adapters, associations, secrets, plans ?? owned!, owned)
    } catch (error) {
      for (const item of opened) item.dispose()
      throw error
    }
  }

  dispose() {
    this.mirrors.scripts.dispose()
    this.mirrors.accounts.dispose()
    this.mirrors.games.dispose()
    this.ownedPlans?.dispose()
  }

  /** The plan a script or account binds: empty is none, otherwise it must exist, belong to the adapter and not to another account. */
  private planId(input: Input, adapter: string, current: string | undefined, accountId?: string) {
    if (!Object.hasOwn(input, 'planId')) return current
    const value = input.planId
    if (value == null || value === '') return undefined
    if (typeof value !== 'string') throw new FieldError('planId', '计划不存在或不属于该专项')
    const plan = this.plans.get(value)
    if (!plan || plan.adapter !== adapter) throw new FieldError('planId', '计划不存在或不属于该专项')
    if (plan.accountId && plan.accountId !== accountId) throw new FieldError('planId', '这是其他账号的专属计划')
    return value
  }

  private emulators() { return this.associations.environment?.()?.emulators }
  private games() { return this.associations.environment?.()?.games }
  private installations() { return this.associations.environment?.()?.installations }

  /** A copy of a stored script with `installation` filled in as a run snapshot has it, for adapter hooks outside runs. */
  private withInstallation<T extends Script>(script: T): T {
    const installation = script.installationId ? this.installation(script.installationId) : undefined
    return installation ? { ...script, installation } : script
  }

  /** The enabled script program `id` as a run snapshot carries it, for option sources and adapters' account checks. */
  installation(id: string): InstallationSnapshot | undefined {
    const installations = this.installations()
    const installation = installations?.get(id)
    return installation && installation.enabled !== false ? installations!.snapshot(installation as Installation) : undefined
  }

  private readonly hooks = (field: Field) => this.associations.ui?.()?.hooksFor(field)

  /** New values of sourced fields must be in their option source (docs/contracts/options.md §2.8). Skipped without a UI registry. */
  private async checkSourced(fields: readonly Field[], input: Input, context: Input, previous: unknown, keys?: readonly string[]) {
    await this.associations.ui?.()?.checkSourcedValues(fields, input, { context, previous: record(previous) ? previous : undefined, keys })
  }

  /**
   * The account's own recipients from the form (docs/contracts/notifications.md §2.8). Without the notification center, or
   * when the input names none of its fields, the stored value stays as it is.
   */
  private accountNotify(input: Input, account: Account | undefined, id: string, adapter: string): AccountNotify | undefined | Promise<AccountNotify | undefined> {
    const service = this.associations.notifications?.()
    const cleared = [...clearedSecrets(input)].filter(key => key.startsWith('notifyTo.'))
    const touched = Object.keys(input).some(key => key === 'notifyEnabled' || key === 'notifyKinds' || key.startsWith('notifyTo.'))
    // Answered synchronously when nothing changes, so saving other account fields takes no extra turn.
    if (!service || (!touched && !cleared.length)) return account?.notify
    return this.parseAccountNotify(service, input, account, id, adapter, cleared)
  }

  private async parseAccountNotify(service: Pick<NotificationService, 'accountFields'>, input: Input, account: Account | undefined, id: string, adapter: string,
    cleared: string[]): Promise<AccountNotify> {
    const previous = account?.notify
    // Recipients are kept while the switch is off, so the visibility conditions do not apply here.
    const fields = service.accountFields(adapter).map(({ visibleWhen, ...field }) => { void visibleWhen; return field })
    const stored: Input = { notifyEnabled: previous?.enabled ?? false, ...previous?.kinds ? { notifyKinds: previous.kinds } : {},
      ...Object.fromEntries(Object.entries(previous?.to ?? {}).map(([channel, value]) => [`notifyTo.${channel}`, value])) }
    // Keys the input leaves out keep their stored value; sealed ones are restored by `seal` below.
    const plain = Object.fromEntries(Object.entries(stored).filter(([, value]) => !isSealed(value)))
    const merged = { ...plain, ...input }
    await this.checkSourced(fields, merged, { ...merged, ...account ? { accountId: id } : {} }, stored)
    const values = await this.sealFields(fields, parseFields(fields, merged), stored, { kind: 'account', id }, input)
    const to: AccountNotify['to'] = {}
    for (const [key, value] of Object.entries(values)) {
      if (!key.startsWith('notifyTo.') || value === undefined || value === '') continue
      to[key.slice('notifyTo.'.length)] = isSealed(value) ? value : String(value)
    }
    // Recipients of channels that are not registered now (plugin disabled) are kept.
    for (const [channel, value] of Object.entries(previous?.to ?? {})) {
      if (!fields.some(field => field.key === `notifyTo.${channel}`) && !cleared.includes(`notifyTo.${channel}`)) to[channel] = value
    }
    // An emptied list means "none"; parseFields would read it as the field default.
    const chosen = Array.isArray(merged.notifyKinds) && !merged.notifyKinds.length ? []
      : Array.isArray(values.notifyKinds) ? values.notifyKinds.map(String) : undefined
    const defaults = fields.find(field => field.key === 'notifyKinds')?.default
    // The defaults are not stored: missing kinds follow each kind's account default, including kinds declared later.
    const same = Array.isArray(defaults) && chosen?.length === defaults.length && defaults.every(kind => chosen.includes(String(kind)))
    const kinds = same ? undefined : chosen
    return { enabled: values.notifyEnabled === true, ...kinds ? { kinds } : {}, to }
  }

  /** Seals password fields; without the service (tests, tools) a password field is refused rather than stored in plain text. */
  private async sealFields(fields: readonly Field[], values: Input, previous: Input | undefined, owner: { kind: 'script' | 'account'; id: string }, input: Input) {
    if (this.secrets) return this.secrets.seal(fields, values, previous, owner, clearedSecrets(input))
    if (fields.some(field => isSecretField(field) && typeof values[field.key] === 'string')) throw new Error('当前宿主未提供凭据加密，无法保存密码类字段')
    return values
  }

  list() { return this.mirrors.scripts.list() }

  get(id: string) { return this.mirrors.scripts.get(id) }

  /** What the adapter adds to the script's detail page. A builder that fails yields nothing; the page itself reports the error. */
  detailComponents(id: string): Component[] {
    const script = this.get(id)
    try { return script && this.adapters.get(script.adapter)?.detailComponents?.(script) || [] } catch { return [] }
  }

  listAccounts(scriptId?: string) {
    const accounts = this.mirrors.accounts.list()
    return scriptId ? accounts.filter(account => account.scriptId === scriptId) : accounts
  }

  getAccount(id: string) { return this.mirrors.accounts.get(id) }

  private requireScript(id: string) {
    const script = this.get(id)
    if (!script) throw new Error('托管不存在')
    return script
  }

  private requireAdapter(adapter: string): AdapterSpec {
    const spec = this.adapters.get(adapter)
    if (!spec) throw new Error('该专项未启用')
    const unavailable = spec.supports?.()
    if (unavailable) throw new Error(unavailable)
    return spec
  }

  /** Rejects a selection the adapter does not declare. Nothing selected is checked before a run, see configurationIssues. */
  private checkSelection(spec: AdapterSpec, emulatorId: string | undefined, gameId: string | undefined) {
    if (!emulatorId && !gameId) return
    // Without the managing plugin a stored link is kept as it is: an emulator is still an emulator, a game cannot be classified.
    const emulators = this.emulators(), games = this.games()
    const emulator = emulatorId ? emulators ? emulators.get(emulatorId) : {} : undefined
    if (emulatorId && !emulator) throw new Error('关联的模拟器不存在')
    if (gameId && !games) return
    const game = gameId ? games?.get(gameId) : undefined
    if (gameId && !game) throw new Error('关联的游戏不存在')
    const kind = selectionKind(adapterTargets(spec), emulator, game)
    if (!['emulator', 'pc', 'cloud', 'other'].includes(kind)) throw new Error(kind)
    const wrong = this.wrongGame(adapterTargets(spec), game)
    if (wrong) throw new Error(wrong)
  }

  /** Why the adapter cannot run this game, when it is known which one it is (docs/contracts/targets.md §2.11). */
  private wrongGame(targets: AdapterTargets, game: Partial<GameProfile> | undefined) {
    const catalog = this.games()?.catalog?.() ?? gameCatalog
    const identity = game && gameIdentity(game, catalog)
    if (!identity || acceptsGame(targets.games, identity)) return undefined
    const accepted = targets.games!.map(value => identityLabel(parseIdentity(value)!, catalog)).join('、')
    return `所选游戏是「${identityLabel(identity, catalog)}」，该专项只支持「${accepted}」`
  }

  private linkedId(input: Input, field: 'emulatorId' | 'gameId' | 'installationId', current: string | undefined, find: { get(id: string): unknown } | undefined, label: string) {
    if (!Object.hasOwn(input, field)) return current
    const value = input[field]
    if (value == null) return undefined
    if (typeof value !== 'string') throw new Error(`${label} ID 必须是字符串`)
    const id = value.trim()
    if (!id) return undefined
    if (id !== current && !find?.get(id)) throw new Error(`${label}不存在或对应插件未启用`)
    return id
  }

  async save(submitted: Input, caller: SaveCaller = {}): Promise<ManagedScript> {
    let input = submitted
    const requested = input.id ? required(input.id, '托管') : undefined
    const existing = requested ? await this.database.get('scripts', requested) : undefined
    if (requested && !existing) throw new Error('托管不存在')
    const adapter = optionalText(input.adapter) || existing?.adapter || 'general'
    if (existing && existing.adapter !== 'legacy' && existing.adapter !== adapter) throw new Error('已配置托管的专项类型不可更改')
    if (existing && existing.adapter !== adapter && (caller.level ?? 5) < adminLevel) throw new Error('只有管理员可以为托管选择专项')
    // Checked before the adapter's own preparation, and again in the writing transaction.
    if (existing) await this.assertEditable(existing.id)
    const spec = this.requireAdapter(adapter)
    const name = required(input.name, '托管名称')
    const id = existing?.id ?? randomUUID()
    const previousConfig = existing?.adapter === adapter ? existing.adapterConfig : undefined
    input = mergeForLevel(levelled(spec.scriptFields, spec.scriptSections), input,
      { ...existing ? legacyValues(spec, existing, 'script') : {}, ...previousConfig }, caller.level ?? 5, this.hooks)
    await this.checkSourced(spec.scriptFields, input, input, previousConfig)
    const values = await this.sealFields(spec.scriptFields, parseFields(spec.scriptFields, input, { context: input, hooks: this.hooks }),
      previousConfig, { kind: 'script', id }, input)
    const installationId = spec.installation ? this.linkedId(input, 'installationId', existing?.installationId, this.installations(), '脚本程序') : undefined
    if (installationId && installationId !== existing?.installationId) {
      const kind = this.installations()?.get(installationId)?.kind
      if (!kind || !spec.installation!.kinds.includes(kind)) throw new Error('该专项不支持所选的脚本程序类型')
    }
    const adapterConfig = spec.prepare ? await spec.prepare(values, previousConfig, { installation: installationId ? this.installation(installationId) : undefined }) : values
    const timeoutSeconds = input.timeoutSeconds == null || input.timeoutSeconds === '' ? undefined : timeout(Number(input.timeoutSeconds))
    const runTimesLimit = optionalWhole(input.runTimesLimit, '运行次数上限', 1, 99)
    const runIdleMinutes = optionalWhole(input.runIdleMinutes, '日志超时', 0, 9999)
    const proxyTimesLimit = optionalWhole(input.proxyTimesLimit, '每日代理次数上限', 0, 9999)
    // Links the editor does not offer for this adapter are dropped, so a stale one can never block saving.
    const offered = offeredTargets(spec)
    const emulatorId = offered.emulator ? this.linkedId(input, 'emulatorId', existing?.emulatorId, this.emulators(), '模拟器') : undefined
    assertInstance(emulatorId ? this.emulators()?.get(emulatorId) : undefined)
    const gameId = offered.game ? this.linkedId(input, 'gameId', existing?.gameId, this.games(), '游戏') : undefined
    this.checkSelection(spec, emulatorId, gameId)
    const close = !offered.close ? undefined : Object.hasOwn(input, 'targetClose') ? targetClose(input.targetClose) : existing?.targetClose
    const running = !offered.running ? undefined : Object.hasOwn(input, 'targetRunning') ? targetRunning(input.targetRunning) : existing?.targetRunning
    const planId = this.planId(input, adapter, existing?.adapter === adapter ? existing.planId : undefined)
    const notify = scriptNotify(input, existing?.notify)
    const script = { ...existing, ...runtimeFields(adapter, adapterConfig), id, name, adapter, adapterConfig, timeoutSeconds, runTimesLimit, runIdleMinutes, proxyTimesLimit,
      enabled: input.enabled === undefined ? existing?.enabled ?? true : input.enabled !== false, emulatorId, gameId, installationId, targetClose: close, targetRunning: running, planId, notify }
    // An imported AUTO-MAS record is converted once. After it is saved for a real adapter only the new configuration remains.
    if (adapter !== 'legacy') delete (script as { legacy?: unknown }).legacy
    return this.database.transaction(async tx => {
      if (existing && JSON.stringify(await tx.get('scripts', id)) !== JSON.stringify(existing)) {
        throw new Error('托管配置已变化，请重新加载后保存')
      }
      if (existing) await this.assertEditable(id, undefined, tx)
      const saved = await tx.put('scripts', script)
      if (!existing) await tx.put('accounts', { id: randomUUID(), name: '默认账号', scriptId: id, enabled: true })
      return saved
    })
  }

  toggle(id: string, enabled?: boolean) {
    return this.setEnabled('scripts', id, enabled)
  }

  private accountRules(script: Script) {
    return accountRules(this.adapters.get(script.adapter), this.associations.notifications?.()?.accountFields(script.adapter))
  }

  /** What the account form of a caller of `level` sends back, see `formRevision`. */
  accountRevision(account: Account, level: AccessLevel): string {
    const script = this.requireScript(account.scriptId)
    return formRevision(this.accountRules(script), accountValues(this.adapters.get(script.adapter), account), level, this.hooks)
  }

  /** Saves an account. The form of the administrator and the one of its user both end here (docs/contracts/access.md). */
  async saveAccount(submitted: Input, caller: SaveCaller = {}) {
    caller.authorize?.()
    const scriptId = required(submitted.scriptId, '所属托管')
    const script = this.requireScript(scriptId)
    const id = optionalText(submitted.id) || randomUUID()
    const account = this.getAccount(id)
    if (submitted.id && (!account || account.scriptId !== scriptId)) throw new Error('账号不属于该托管')
    if (account) await this.assertEditable(scriptId, id)
    const spec = this.adapters.get(script.adapter)
    const rules = this.accountRules(script)
    const revision = submitted[revisionKey]
    if (account && revision !== undefined && revision !== this.accountRevision(account, caller.level ?? 5)) {
      throw new StaleFormError('这个账号的设置刚被修改过。已载入最新内容并保留你改动的项，请核对后再次保存')
    }
    const before = account ? accountValues(spec, account) : {}
    const input = mergeForLevel(rules, submitted, before, caller.level ?? 5, this.hooks)
    const name = required(input.name, '账号备注')
    if (input.loginAccount !== undefined && typeof input.loginAccount !== 'string') throw new Error('登录账号必须是文本')
    const loginAccount = input.loginAccount === undefined ? account?.loginAccount : optionalText(input.loginAccount) || undefined
    const enabled = input.enabled === undefined ? account?.enabled ?? true : input.enabled !== false
    if (input.note !== undefined && typeof input.note !== 'string') throw new Error('备注必须是文本')
    const note = input.note === undefined ? account?.note : optionalText(input.note).slice(0, 500) || undefined
    const remainingDays = input.remainingDays === undefined ? account?.remainingDays : optionalWhole(input.remainingDays, '剩余天数', -1, 9999)
    const pathField = (key: 'scriptBefore' | 'scriptAfter', label: string) => {
      const value = input[key]
      if (value === undefined) return account?.[key]
      if (typeof value !== 'string' || value.length > 1000) throw new Error(`${label}必须是不超过 1000 字的路径`)
      return value.trim() || undefined
    }
    const scriptBefore = pathField('scriptBefore', '任务前脚本')
    const scriptAfter = pathField('scriptAfter', '任务后脚本')
    const parsed = this.accountNotify(input, account, id, script.adapter)
    const notify = parsed instanceof Promise ? await parsed : parsed
    const shared = { ...account, id, scriptId, name, loginAccount, enabled, note, remainingDays, scriptBefore, scriptAfter, notify }
    const planId = this.planId(input, script.adapter, account?.planId, id)
    const persist = (row: Account) => this.database.transaction(async tx => {
      caller.authorize?.()
      if (JSON.stringify(await tx.get('scripts', scriptId)) !== JSON.stringify(script) ||
          JSON.stringify(await tx.get('accounts', id)) !== JSON.stringify(account)) {
        throw new StaleFormError('托管或账号刚被修改过。已载入最新内容并保留你改动的项，请核对后再次保存')
      }
      if (account) await this.assertEditable(scriptId, id, tx)
      const fields = account && caller.actor ? changedFields(rules, before, accountValues(spec, row)) : []
      return tx.put('accounts', !fields.length ? row
        : { ...row, edits: [{ at: new Date().toISOString(), by: caller.actor!, fields }, ...account?.edits ?? []].slice(0, editLimit) })
    })
    if (!spec) return persist({ ...shared, planId })
    const accountFields = spec.accountFields?.filter(field => field.key !== 'loginAccount') ?? []
    await this.checkSourced(accountFields, input, { ...input, scriptId, ...account ? { accountId: id } : {} }, account?.accountConfig)
    const accountConfig = await this.sealFields(accountFields, parseFields(accountFields, input, { context: { ...input, scriptId }, hooks: this.hooks }),
      record(account?.accountConfig) ? account.accountConfig : undefined,
      { kind: 'account', id }, input)
    const perAccount = !!spec.targets && spec.targets.perAccount !== false
    const offered = offeredTargets(spec)
    const emulatorId = perAccount && offered.emulator ? this.linkedId(input, 'emulatorId', account?.emulatorId, this.emulators(), '模拟器') : undefined
    const gameId = perAccount && offered.game ? this.linkedId(input, 'gameId', account?.gameId, this.games(), '游戏') : undefined
    // The account's choice replaces the script's, so the effective pair is what must be supported.
    if (emulatorId || gameId) {
      const effective = accountTarget(script, { emulatorId, gameId }, id => this.games()?.get(id)?.platform)
      this.checkSelection(spec, effective.emulatorId, effective.gameId)
    }
    assertInstance(emulatorId ? this.emulators()?.get(emulatorId) : undefined)
    const save = (config: Input) => {
      const args = script.adapter === 'general' ? textList(config.args) : []
      const row: Account & { legacy?: unknown } = { ...shared, args, planId, accountConfig: config, emulatorId, gameId }
      delete row.legacy
      return persist(row)
    }
    // `persist` checks inside its transaction that neither row changed while the adapter prepared or validated.
    const hooked = this.withInstallation(script)
    if (spec.prepareAccount) return spec.prepareAccount(hooked, accountConfig, record(account?.accountConfig) ? account.accountConfig : undefined, account?.id).then(async config => {
      await spec.validateAccount?.(hooked, config)
      return save(config)
    })
    const validation = spec.validateAccount?.(hooked, accountConfig)
    return validation ? validation.then(() => save(accountConfig)) : save(accountConfig)
  }

  /** Key of the script field that takes a workflow's JSON input: the adapter's only overridable `json` field. */
  jsonInputField(adapter: string): string | undefined {
    const fields = this.adapters.get(adapter)?.scriptFields.filter(field => field.kind === 'json' && !protectedFields.has(field.key)) ?? []
    return fields.length === 1 ? fields[0].key : undefined
  }

  /**
   * The inputs an adapter's option source gets from a caller below level 4: values the caller may change are taken from the
   * request, the others from the stored account and script, so that no other host path or login can be tried out.
   */
  queryValues(adapter: string, source: string, submitted: Readonly<Input>, level: AccessLevel): Input {
    const spec = this.adapters.get(adapter)
    const owner = typeof submitted.scriptId === 'string' ? this.get(submitted.scriptId) : undefined
    const script = owner?.adapter === adapter ? owner : undefined
    const found = script && typeof submitted.accountId === 'string' ? this.getAccount(submitted.accountId) : undefined
    const account = found && found.scriptId === script?.id ? found : undefined
    const result: Input = { ...script ? { scriptId: script.id } : {}, ...account ? { accountId: account.id } : {} }
    if (!spec) return result
    const forms = [accountRules(spec), levelled(spec.scriptFields, spec.scriptSections)]
    const stored: Input = { ...script?.adapterConfig as Input | undefined }
    for (const [key, value] of Object.entries(account ? accountValues(spec, account) : {})) if (value !== undefined && value !== '') stored[key] = value
    for (const fields of forms) for (const { source: name, sourceBy, sourceInputs = [] } of fields) {
      if (name !== source) continue
      for (const key of sourceBy ? [sourceBy, ...sourceInputs] : sourceInputs) {
        const open = forms.some(form => form.some(field => field.key === key && fieldAccess(field, level) === 'edit'))
        let value = open && submitted[key] !== undefined ? submitted[key] : stored[key]
        // The browser only holds the caller's part of a value a form source splits by level.
        const field = value === submitted[key] ? forms.flat().find(field => field.key === key) : undefined
        const hooks = field ? this.hooks(field)?.level : undefined
        if (hooks) try { value = hooks.merge(value, stored[key], level) } catch { value = stored[key] }
        if (value !== undefined && !isSealed(value)) result[key] = value
      }
    }
    return result
  }

  /**
   * Refuses a change to configuration a run is using (docs/contracts/isolation.md §2.6): the script's own settings while
   * any of its runs is active, an account's while that account runs. Pass `tx` to check inside the writing transaction.
   */
  async assertEditable(scriptId: string, accountId?: string, tx: Pick<DatabaseTransaction, 'list'> = this.database) {
    const running = await tx.list('runs', { where: { status: 'running', scriptId } })
    if (accountId === undefined) {
      if (running.length) throw new Error(`托管「${this.get(scriptId)?.name ?? scriptId}」正在运行，运行结束后才能修改`)
    } else if (running.some(run => run.accountId === accountId)) {
      throw new Error(`账号「${this.getAccount(accountId)?.name ?? accountId}」正在运行，运行结束后才能修改`)
    }
  }

  private async requireIdle(scriptId: string, what: string) {
    if ((await this.database.list('runs', { where: { status: 'running', scriptId }, fields: ['id'], limit: 1 })).length) {
      throw new Error(`${what}正在运行，请先停止`)
    }
  }

  /** Removes a hosted script; its accounts go with it. Refused while it runs; the database refuses while a queue or workflow uses it. */
  async deleteScript(id: string) {
    const script = this.requireScript(id)
    await this.requireIdle(id, `托管「${script.name}」`)
    await this.database.remove('scripts', id)
  }

  async deleteAccount(id: string) {
    const account = this.getAccount(id)
    if (!account) throw new Error('账号不存在')
    await this.requireIdle(account.scriptId, `账号「${account.name}」所属托管`)
    await this.database.remove('accounts', id)
  }

  /** Duplicates a script with its accounts. Run counters and last results start fresh in the copy. */
  async copyScript(id: string) {
    const script = this.requireScript(id)
    const copyId = randomUUID()
    const adapterConfig = await this.rebind(script.adapterConfig, { kind: 'script', id }, { kind: 'script', id: copyId })
    const accounts = await Promise.all(this.listAccounts(id).map(account => this.freshAccount(account, copyId)))
    return this.database.transaction(async tx => {
      const copy = await tx.put('scripts', { ...script, id: copyId, adapterConfig, name: `${script.name} 副本`, order: undefined })
      for (const account of accounts) await tx.put('accounts', account)
      return copy
    })
  }

  async copyAccount(id: string) {
    const account = this.getAccount(id)
    if (!account) throw new Error('账号不存在')
    return this.database.put('accounts', { ...await this.freshAccount(account, account.scriptId), name: `${account.name} 副本`, order: undefined })
  }

  /** Sealed values are bound to their owner, so a copy gets them sealed again for itself. */
  private async rebind<T>(values: T, from: { kind: 'script' | 'account'; id: string }, to: { kind: 'script' | 'account'; id: string }): Promise<T> {
    if (!record(values) || !this.secrets) return structuredClone(values)
    return await this.secrets.rebind(values, from, to) as T
  }

  /** Recipients are sealed under `notifyTo.<channel>`, so they are rebound under that key. */
  private async rebindRecipients(recipients: AccountNotify['to'], from: { kind: 'account'; id: string }, to: { kind: 'account'; id: string }) {
    const keyed = Object.fromEntries(Object.entries(recipients).map(([channel, value]) => [`notifyTo.${channel}`, value]))
    const rebound = await this.rebind(keyed, from, to)
    return Object.fromEntries(Object.entries(rebound).map(([key, value]) => [key.slice('notifyTo.'.length), value])) as AccountNotify['to']
  }

  private async freshAccount(account: Account, scriptId: string): Promise<Account> {
    const { proxyDay, proxyCount, lastStatus, lastRunAt, edits, ...rest } = structuredClone(account)
    void [proxyDay, proxyCount, lastStatus, lastRunAt, edits]
    // A plan of its own stays with the original account.
    if (rest.planId && this.plans.get(rest.planId)?.accountId) delete rest.planId
    const id = randomUUID()
    const from = { kind: 'account' as const, id: account.id }, to = { kind: 'account' as const, id }
    const accountConfig = await this.rebind(account.accountConfig, from, to)
    const notify = account.notify && { ...account.notify, to: await this.rebindRecipients(account.notify.to, from, to) }
    return { ...rest, id, scriptId, accountConfig, notify, order: undefined } as Account
  }

  /** Moves a script or account one place up or down among its siblings (accounts of the same script). */
  /** Moves one step up or down, or to the place a sibling has now. */
  async move(collection: 'scripts' | 'accounts', id: string, to: 'up' | 'down' | { id: string }) {
    await this.database.transaction(async tx => {
      let rows: Array<Row & { order?: number }>
      if (collection === 'scripts') rows = await tx.list('scripts')
      else {
        const scriptId = (await tx.get('accounts', id))?.scriptId
        rows = scriptId === undefined ? [] : await tx.list('accounts', { where: { scriptId } })
      }
      const ordered = sortByOrder(rows)
      const index = ordered.findIndex(row => row.id === id)
      if (index < 0) throw new Error(collection === 'scripts' ? '托管不存在' : '账号不存在')
      const target = typeof to === 'object' ? ordered.findIndex(row => row.id === to.id) : index + (to === 'up' ? -1 : 1)
      if (typeof to === 'object' && target < 0) throw new Error(collection === 'scripts' ? '目标托管不存在' : '目标账号不在同一托管')
      if (target < 0 || target >= ordered.length) return
      ordered.splice(target, 0, ...ordered.splice(index, 1))
      // Renumber the whole sibling list so ties and gaps never leave the order ambiguous.
      for (const [place, row] of ordered.entries()) {
        if (row.order === place + 1) continue
        if (collection === 'scripts') await tx.put('scripts', { ...row as ManagedScript, order: place + 1 })
        else await tx.put('accounts', { ...row as Account, order: place + 1 })
      }
    })
  }

  toggleAccount(id: string, enabled?: boolean) {
    return this.setEnabled('accounts', id, enabled)
  }

  private async setEnabled<K extends 'scripts' | 'accounts'>(collection: K, id: string, enabled?: boolean) {
    try {
      return await this.database.transaction(async tx => {
        const row = await tx.get(collection, id)
        if (!row) throw new Error(collection === 'scripts' ? '托管不存在' : '账号不存在')
        if (enabled !== undefined && row.enabled === enabled) return row
        return tx.put(collection, { ...row, enabled: enabled ?? (row.enabled === false) })
      })
    } catch (error) {
      // Another request may already have applied the same explicit setting.
      if (enabled !== undefined && error instanceof Error && 'code' in error && error.code === 'MAS_STORAGE_CONFLICT') {
        const current = await this.database.get(collection, id)
        if (current?.enabled === enabled) return current
      }
      throw error
    }
  }

  forAccount(script: Script, accountId: string): Script {
    const account = this.getAccount(accountId)
    if (!account) throw new Error('账号不存在')
    return forAccount(this.mirrors.games, script, account)
  }

  targetsFor(script: Script, selectedIds?: string[]): Script[] {
    if (selectedIds === undefined) return targetsFor(this.listAccounts(script.id), this.mirrors.games, script)
    const enabled = this.listAccounts(script.id).filter(account => account.enabled !== false)
    if (selectedIds.some(id => !enabled.some(account => account.id === id))) throw new Error(`托管 ${script.name} 的账号范围已经失效`)
    return enabled.filter(account => selectedIds.includes(account.id)).map(account => forAccount(this.mirrors.games, script, account))
  }

  async snapshot(id: string, options?: unknown): Promise<Script> {
    const input = object(options, '运行覆盖')
    for (const key of Object.keys(input)) {
      if (!['accountId', 'config', 'params'].includes(key)) throw new Error(`不支持的运行覆盖项：${key}`)
    }
    let script = this.requireScript(id)
    if (script.enabled === false) throw new Error('该托管已停用')
    const accountId = input.accountId === undefined ? undefined : required(input.accountId, '账号')
    const patch = object(input.config, '临时配置')
    const params = executionParameters(script.adapter, input.params)
    if (Object.keys(patch).length) {
      const spec = this.requireAdapter(script.adapter)
      for (const [key, value] of Object.entries(patch)) {
        const field = spec.scriptFields.find(entry => entry.key === key)
        if (!field || protectedFields.has(key) || field.kind === 'hostpath') throw new Error(`不能临时覆盖配置项：${key}`)
        const issue = fieldIssue(field, value)
        if (issue) throw new FieldError(key, `临时覆盖配置格式无效：${issue}`)
      }
      const merged = { ...script, ...script.adapterConfig, ...patch }
      const shown = new Set(visibleFields(spec.scriptFields, merged, merged).map(field => field.key))
      const hidden = Object.keys(patch).find(key => !shown.has(key))
      if (hidden) throw new FieldError(hidden, `临时覆盖配置项当前不适用：${hidden}`)
      // Visibility comes from the whole field list (defaults included); only the patched fields are checked.
      await this.checkSourced(spec.scriptFields, merged, merged, script.adapterConfig, Object.keys(patch))
      const values = parseFields(spec.scriptFields, merged, { context: merged, hooks: this.hooks })
      const adapterConfig = spec.prepare ? await spec.prepare(values, script.adapterConfig, { installation: this.withInstallation(script).installation }) : values
      const runtime = Object.fromEntries(Object.entries(runtimeFields(script.adapter, adapterConfig))
        .filter(([key]) => !protectedFields.has(key)))
      script = { ...script, ...runtime, adapterConfig }
    }
    const snapshot = accountId ? this.forAccount(script, accountId) : script
    // Plans never replace what the user overrode for this run.
    const runOverrides = Object.keys(patch)
    return structuredClone({ ...snapshot, ...params, ...runOverrides.length ? { runOverrides } : {} })
  }

  /**
   * The run snapshot: today's plans merged in (docs/contracts/plans.md §2.6), then the selection resolved into `script.target`
   * against the adapter's declaration (docs/contracts/targets.md §2.4).
   */
  prepareRun(script: Script, now = new Date()): Script {
    const snapshot = structuredClone(script)
    delete snapshot.target
    delete snapshot.installation
    delete snapshot.day
    delete snapshot.plan
    this.plans.apply(snapshot, now)
    const spec = this.adapters.get(snapshot.adapter)
    const targets = adapterTargets(spec)
    const installationId = spec?.installation ? optionalText(snapshot.installationId) : ''
    if (installationId) {
      const installations = this.installations()
      const installation = installations?.get(installationId)
      if (!installations || !installation || installation.enabled === false) throw new Error('关联的脚本程序不可用')
      snapshot.installation = installations.snapshot(installation as Installation)
    } else if (spec?.installation?.required) throw new Error('请在托管配置中选择脚本程序')
    const emulatorId = optionalText(snapshot.emulatorId)
    const gameId = optionalText(snapshot.gameId)
    const emulator = emulatorId ? this.emulators()?.get(emulatorId) : undefined
    if (emulatorId && (!emulator || emulator.enabled === false)) throw new Error('关联的模拟器不可用')
    const game = gameId ? this.games()?.get(gameId) : undefined
    if (gameId && (!game || game.enabled === false)) throw new Error('关联的游戏不可用')
    const kind = selectionKind(targets, emulator, game)
    if (!['emulator', 'pc', 'cloud', 'other'].includes(kind)) throw new Error(kind)
    const support = targetSupport(targets, kind as TargetKind)
    const launch = kind === 'emulator' ? 'host' : kind === 'other' ? 'script'
      : support && 'launch' in support && support.launch === 'script' ? 'script' : 'host'
    const declared = typeof targets.close === 'function' ? targets.close(snapshot) : targets.close
    const close = targetClose(snapshot.targetClose) ?? (declared && closePolicies.includes(declared) ? declared : 'started')
    const wanted = typeof targets.running === 'function' ? targets.running(snapshot) : targets.running
    const running = targetRunning(snapshot.targetRunning) ?? (wanted && runningPolicies.includes(wanted) ? wanted : 'restart')
    const wrong = this.wrongGame(targets, game)
    if (wrong) throw new Error(wrong)
    const plan: TargetPlan = { kind: kind as TargetKind, launch, close, running }
    if (emulator) {
      plan.emulator = structuredClone(emulator) as EmulatorProfile
      if (managedEmulator(emulator.kind)) {
        const instance = profileInstance(emulator)
        if (instance !== undefined) plan.instance = instance
      }
    }
    if (game) plan.game = structuredClone(game) as GameProfile
    // The script has to share the game's desktop to see its window and send it input, so the whole run moves.
    if (kind === 'pc' && plan.game?.desktopSession) snapshot.executionTarget = 'desktop-session'
    snapshot.target = plan
    return snapshot
  }

  configurationIssues(script: Script): ConfigurationIssue[] {
    const issues: ConfigurationIssue[] = []
    const spec = this.adapters.get(script.adapter)
    const unavailable = spec?.supports?.()
    if (unavailable) issues.push({ kind: 'adapter', message: unavailable })
    const installationId = spec?.installation ? optionalText(script.installationId) : ''
    const installation = installationId ? this.installations()?.get(installationId) : undefined
    if (installationId && (!installation || installation.enabled === false)) {
      issues.push({ kind: 'installation', targetId: installationId, message: installation ? '关联的脚本程序已停用' : '关联的脚本程序不可用' })
    } else if (!installationId && spec?.installation?.required) issues.push({ kind: 'installation', message: '请在托管配置中选择脚本程序' })
    const targets = adapterTargets(spec)
    const emulatorId = optionalText(script.emulatorId)
    const emulator = emulatorId ? this.emulators()?.get(emulatorId) : undefined
    if (emulatorId && (!emulator || emulator.enabled === false)) {
      issues.push({ kind: 'emulator', targetId: emulatorId, message: emulator ? '关联的模拟器配置已停用' : '关联的模拟器配置不可用' })
    } else if (managedEmulator(emulator?.kind) && profileInstance(emulator) === undefined) {
      issues.push({ kind: 'emulator', targetId: emulatorId, message: '模拟器配置未选择实例' })
    } else if (emulator && !managedEmulator(emulator.kind) && !emulator.address) {
      issues.push({ kind: 'emulator', targetId: emulatorId, message: '模拟器缺少 ADB 地址' })
    }
    const gameId = optionalText(script.gameId)
    const game = gameId ? this.games()?.get(gameId) : undefined
    if (gameId && (!game || game.enabled === false)) {
      issues.push({ kind: 'game', targetId: gameId, message: game ? '关联的游戏配置已停用' : '关联的游戏配置不可用' })
    } else if (game?.platform === 'pc' && game.launcher === 'url') {
      try {
        if (process.platform !== 'win32') throw new Error('通过启动链接启动游戏仅适用于 Windows')
        launchUrl(game.url)
        if (!game.windowExecutable) throw new Error('游戏配置缺少游戏进程')
      } catch (error) {
        issues.push({ kind: 'game', targetId: gameId, message: error instanceof Error ? error.message : String(error) })
      }
    } else if (game?.platform === 'pc' && game.launcher !== 'starward' && !game.command) {
      issues.push({ kind: 'game', targetId: gameId, message: '游戏缺少桌面启动程序' })
    } else if (game?.platform === 'pc' && game.launcher === 'starward') {
      try {
        if (process.platform !== 'win32') throw new Error('Starward 游戏启动仅适用于 Windows')
        starwardSettings(game.gameBiz, game.installPath)
      } catch (error) {
        issues.push({ kind: 'game', targetId: gameId, message: error instanceof Error ? error.message : String(error) })
      }
    } else if (game?.platform === 'android' && !(managedEmulator(emulator?.kind) || game.address || emulator?.address)) {
      issues.push({ kind: 'game', targetId: gameId, message: '安卓游戏缺少 ADB 地址' })
    }
    if ((emulatorId && !emulator) || (gameId && !game)) return issues
    const kind = selectionKind(targets, emulator, game)
    const wrong = this.wrongGame(targets, game)
    if (!['emulator', 'pc', 'cloud', 'other'].includes(kind)) issues.push({ kind: 'target', message: kind })
    else if (wrong) issues.push({ kind: 'target', targetId: gameId, message: wrong })
    else if (kind === 'cloud' && game) {
      const support = targetSupport(targets, 'cloud')
      const launch = support && 'launch' in support ? support.launch ?? 'host' : 'host'
      if (launch === 'host' && !this.games()?.cloudProvider?.(game.service)) {
        const label = this.games()?.cloudLabel?.(game.service) ?? game.service ?? ''
        issues.push({ kind: 'target', targetId: gameId, message: `云游戏「${label}」没有可用的启动插件` })
      }
    }
    return issues
  }

  async validateRun(script: Script, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const spec = this.adapters.get(script.adapter)
    const issue = this.configurationIssues(script)[0]
    if (issue) throw new Error(issue.message)
    const snapshot = this.prepareRun(script)
    const { emulator, game } = snapshot.target ?? {}
    if (emulator?.command) await checkExecutable(emulator.command, '模拟器启动程序', emulator.cwd)
    if (game?.platform === 'pc' && game.command && snapshot.target?.launch === 'host') {
      await checkExecutable(game.command, '游戏启动程序', game.cwd)
    }
    const adbPath = !managedEmulator(emulator?.kind) && (emulator?.adbPath || (game?.platform === 'android' ? game.adbPath : undefined))
    if (adbPath) await checkExecutable(adbPath, 'ADB 程序')
    if (script.adapter === 'general') {
      if (snapshot.cwd) await checkFile(snapshot.cwd, '脚本工作目录', true)
      await checkExecutable(snapshot.command ?? '', '脚本程序', snapshot.cwd)
    }
    await spec?.validateRun?.(snapshot, signal)
    signal?.throwIfAborted()
  }
}

export function createHostingFeature(): Feature {
  return { id: 'hosting', name: '托管服务', description: '提供托管、账号和执行快照', required: true, component: {
    inject: ['mas.database', 'mas.field-secrets'], provide: ['mas.scripts', 'mas.adapters', 'mas.plans'], want: ['mas.ui', 'mas.environment', 'mas.notifications'],
    async apply(ctx: Context) {
      const adapters = new AdapterCatalog()
      const database = ctx.get('mas.database') as MasDatabase
      const ui = () => ctx.get('mas.ui') as UiRegistry | undefined
      const plans = await owned(ctx, () => PlanService.create(database, adapters, { ui }), opened => opened.dispose())
      const scripts = await owned(ctx, () => ScriptManager.create(database, adapters, {
        environment: () => ctx.get('mas.environment') as EnvironmentReader | undefined,
        ui,
        notifications: () => ctx.get('mas.notifications') as NotificationService | undefined,
      }, ctx.get('mas.field-secrets') as FieldSecrets, plans), opened => opened.dispose())
      ctx.provide('mas.adapters', adapters)
      ctx.provide('mas.plans', plans)
      ctx.provide('mas.scripts', scripts)
    },
  } }
}
