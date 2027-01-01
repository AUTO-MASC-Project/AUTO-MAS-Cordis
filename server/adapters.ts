import type { Context } from 'cordis'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { definePlugin, wantedServices, type Feature, type Want, type Wire } from './features.ts'
import type { LogObserver, TaskLogParser } from './run-lifecycle.ts'
import type { RunPolicy } from './run-policy.ts'
import { Runner, runProcess, type Adapter, type Script } from './execution.ts'
import type { ContractException, IdleCheck, ManagedFilesService } from './managed-files.ts'
import { contractLimits } from './adapter-contract.ts'
import { isSealed, Redactor, type FieldSecrets, type RunCredentials } from './field-secrets.ts'
import type { RunOptions, TargetRunOptions } from './run-lifecycle.ts'
import type { TargetPlan } from './environment/games.ts'
import { parseIdentity } from './environment/game-catalog.ts'
import type { Environment } from './environment/index.ts'
import type { InstallationSnapshot } from './environment/installations.ts'
import type { MirrorChyan } from './mirrorchyan.ts'
import { NonRetryableError } from './run-lifecycle.ts'
import { errorText, mapRunLogger, runLogger, type RunLogger } from './logging.ts'
import { checkFields, fieldAccess, levelled } from './fields.ts'
import { adminLevel, defaultLevel, type AccessLevel } from './access-policy.ts'
import type { OptionSourceSpec } from './option-sources.ts'
import { generalExtras, withGeneralExtras } from './general-extras.ts'
import { generalResultRules, withGeneralResult } from './general-result.ts'
import type { Component, Field, FormSection, Input, LevelEntry, UiRegistry } from './ui.ts'
import { checkGameClock, clockFromDayReset, dayResetField, type GameClock } from './game-clock.ts'
import { scopeLabels, weekdayLabel, type PlanBody, type PlanImporter } from './plans.ts'
import { checkNoticeSpecs, type NoticeSpec, type RunNotice } from './notifications/types.ts'
import type { NotificationService } from './notifications/service.ts'

export type AccountTag = { text: string; tone?: 'info' | 'primary' | 'success' | 'warning' }

/**
 * How an adapter hands its configuration to the script (docs/contracts/isolation.md):
 * - `arguments`: command line, environment or stdin only; nothing is written.
 * - `copy`: files are written only under MASuzuran's data or work folders and the script is pointed there.
 * - `managed`: the script's own folder is written, only through `options.files`, and undone when the run ends.
 */
export type AdapterIsolation = {
  mode: 'arguments' | 'copy' | 'managed'
  /** Whether the script owning these files is idle, so changes a crashed run left behind can be undone. A string says why not. */
  idle?: IdleCheck
}

/** Where a script can run, see docs/contracts/targets.md. */
export type TargetKind = 'emulator' | 'pc' | 'cloud' | 'other'
/** Which game and emulator processes the host closes after a run: those it started, also ones that already ran, or none. */
export type TargetClose = 'started' | 'always' | 'never'
/** What the host does with a pc game that already runs when a run starts. */
export type TargetRunning = 'restart' | 'reuse'

export type TargetSupport =
  | { kind: 'emulator' }
  /** `launch` defaults to 'host'. 'script' needs a `target.self-launch` exception whose scope names the kind. */
  | { kind: 'pc' | 'cloud'; launch?: 'host' | 'script' }
  /** Runs without a selected target. `note` explains the「上游托管」stage; without it the stage shows「跳过」. */
  | { kind: 'other'; note?: string }

export type AdapterTargets = {
  supports: TargetSupport[]
  /** Whether accounts can pick their own emulator and game. Defaults to true. */
  perAccount?: boolean
  /**
   * Whether it can run in the desktop session (every process must go through `options.launchProcess`). Defaults to false.
   * Windows only: elsewhere the host rejects such runs whatever is declared here.
   */
  desktopSession?: boolean
  /** Whether a pc / cloud game the host launches must show its window before the adapter starts. Profiles with「等待主窗口」always wait. */
  window?: (script: Readonly<Script>) => boolean | Promise<boolean>
  /** Close policy when the script follows the adapter. Defaults to 'started'. */
  close?: TargetClose | ((script: Readonly<Script>) => TargetClose)
  /**
   * What to do with a pc game that already runs, when the script follows the adapter. Defaults to 'restart', so every run
   * starts from a fresh game. Declare 'reuse' only when the script itself gets a running game back to a usable state.
   */
  running?: TargetRunning | ((script: Readonly<Script>) => TargetRunning)
  /** Games the adapter runs, as `game` or `game:server` of the catalogue (docs/contracts/targets.md §2.11). Omit to accept any. */
  games?: readonly string[]
  /** After a successful run, how many seconds (0 to 3600) to wait for the game to exit by itself before applying the close policy. */
  exitGraceSeconds?: number | ((script: Readonly<Script>) => number)
  /** Called right before the host launches a pc game (not when it goes on with a running one). Returned `args` replace the profile's arguments. */
  beforeLaunch?: (plan: TargetPlan, options: TargetRunOptions) => Promise<{ args?: string[] } | void>
}

/** What an adapter without a `targets` declaration supports. Such adapters show no target selection. */
export const defaultTargets: AdapterTargets = Object.freeze({ supports: Object.freeze([{ kind: 'other' }]) as TargetSupport[] })

export function adapterTargets(spec: Pick<AdapterSpec, 'targets'> | undefined): AdapterTargets {
  return spec?.targets ?? defaultTargets
}

export function targetSupport(targets: AdapterTargets, kind: TargetKind) {
  return targets.supports.find(support => support.kind === kind)
}

/** Why a run cannot go to the desktop session, which exists on Windows only; checked before the session itself (docs/contracts/targets.md §2.8). */
export function desktopSessionIssue(spec: Pick<AdapterSpec, 'targets'> | undefined, kind: TargetKind | undefined) {
  if (process.platform !== 'win32') return `桌面分身仅支持 Windows，当前系统为 ${process.platform}，请改为在主桌面运行`
  if (spec?.targets?.desktopSession !== true) return '该专项不支持在桌面分身中运行'
  if (kind === 'emulator' || kind === 'cloud') return '桌面分身中不能使用模拟器和云游戏，请改选桌面游戏或不关联启动目标'
  return undefined
}

export type AdapterInstallation = {
  /** Installation provider kinds (`mas.environment` installations) the adapter accepts. */
  kinds: readonly string[]
  /** The script cannot run without one. */
  required?: boolean
}

export type AdapterSpec = {
  id: string; title: string; description: string; group?: string; icon?: string
  scriptFields: Field[]; accountFields?: Field[]; run: Adapter
  /**
   * Descriptions and initial collapse state for the sections named by `scriptFields` / `accountFields` (`Field.section`).
   * Fields without a section are shown under the host's「专项配置」section.
   */
  scriptSections?: FormSection[]; accountSections?: FormSection[]
  /** Public display labels for the account list. Omit credentials and private configuration. */
  accountTags?: (config: Input, account: Input) => AccountTag[] | Promise<AccountTag[]>
  parseTaskLog?: TaskLogParser
  /**
   * Maps an original AUTO-MAS script or account configuration to this adapter's form values. Called once while importing;
   * the host saves the result through `prepare`/`prepareAccount`, or offers it in the editor when that validation fails. Return only fields you can map with confidence;
   * never return credentials the original stored in plain text unless the field is a secret one.
   */
  fromLegacy?: (legacy: { type: string; config: Input }, scope: 'script' | 'account') => Input
  /** What the original used as its attempt and idle-time defaults. Users can still change them per script. */
  runDefaults?: Pick<RunPolicy, 'attempts' | 'idleMinutes'>
  /** Builds a fresh observer per run to accumulate results (drops, sanity…) from the log. */
  observeLog?: (script: Readonly<Script>) => LogObserver
  /** Validates and normalizes the script form. `context.installation` is the selected script program when the adapter declares `installation`. */
  prepare?: (input: Input, previous?: Input, context?: { installation?: InstallationSnapshot }) => Input | Promise<Input>
  prepareAccount?: (script: Script, input: Input, previous?: Input, accountId?: string) => Promise<Input>
  validateAccount?: (script: Script, config: Input) => void | Promise<void>
  validateRun?: (script: Script, signal?: AbortSignal) => void | Promise<void>
  detailComponents?: (script: Script) => Component[]
  /** Extra links shown next to「返回」on the script editor page, e.g. a related plugin page. */
  links?: { label: string; href: string }[]
  supports?: () => string | undefined
  isolation: AdapterIsolation
  /** Where this adapter deviates from a contract because of the script's own limits. Listed to users. */
  exceptions?: ContractException[]
  /** Targets the adapter runs on, see docs/contracts/targets.md. Omitted means `{ supports: [{ kind: 'other' }] }` and no target selection. */
  targets?: AdapterTargets
  /**
   * Script programs the adapter runs (docs/contracts/installations.md). The script editor offers the registered
   * installations of these kinds; the run snapshot carries the chosen one as `script.installation`.
   */
  installation?: AdapterInstallation
  /**
   * This adapter's option sources keyed by full name, which must start with `<id>.` (docs/contracts/options.md §2.3).
   * adapterFeature registers them with `adapter: id` and `exceptions`.
   */
  optionSources?: Record<string, OptionSourceSpec>
  /**
   * Game clock (docs/contracts/plans.md §2.2). The function form gets the script and account configuration before plans
   * apply, e.g. to tell servers apart. Defaults to defaultGameClock. Fields that decide the clock must not be plannable.
   */
  gameClock?: GameClock | ((config: Readonly<{ script: Input; account: Input }>) => GameClock)
  /** Every notice this adapter raises, see docs/contracts/notifications.md. Undeclared keys are dropped. */
  notices?: NoticeSpec[]
  /** Plan imports and conversion of original AUTO-MAS plans (docs/contracts/plans.md §2.9). */
  plans?: {
    /** One-off imports the user starts: the script's own per-day settings become a MASuzuran plan. */
    importers?: PlanImporter[]
    /**
     * Original AUTO-MAS migration: scope 'plan' receives an old plan table (a PlanConfig entry); scope 'account' receives
     * an old account configuration and returns a plan when the account kept per-day settings of its own.
     */
    fromLegacy?(legacy: { type: string; config: Input }, scope: 'plan' | 'account'): PlanBody | undefined
  }
}

/** Script field keys copied to the top level of a run, and keys the host keeps for itself: never plannable. */
const unplannableKeys = new Set(['command', 'args', 'cwd', 'env', 'id', 'name', 'adapter', 'enabled', 'accountId', 'accountConfig', 'adapterConfig',
  'emulatorId', 'gameId', 'installationId', 'installation', 'projectPath', 'installRoot', 'device', 'planId', 'queueId', 'initiator', 'runOverrides', 'day', 'plan', 'target'])

/** Keys that decide which program runs on the host: only administrators may change them. */
const hostKeys = new Set(['command', 'args', 'cwd', 'env'])

export function optionalText(value: unknown) { return typeof value === 'string' ? value.trim() : '' }

export function textList(value: unknown): string[] {
  if (!value) return []
  const list = typeof value === 'string'
    ? value.trim().startsWith('[') ? JSON.parse(value) : value.split(/[\n,]+/).map(x => x.trim()).filter(Boolean)
    : value
  if (!Array.isArray(list) || list.some(item => typeof item !== 'string')) throw new Error('请输入有效的字符串列表')
  return list
}

export class AdapterCatalog {
  private entries = new Map<string, AdapterSpec>()

  get(id: string) { return this.entries.get(id) }

  list() { return [...this.entries.values()] }

  register(spec: AdapterSpec) {
    if (this.entries.has(spec.id)) throw new Error(`专项已登记: ${spec.id}`)
    if (!['arguments', 'copy', 'managed'].includes(spec.isolation?.mode)) throw new Error(`专项 ${spec.id} 未声明配置隔离方式（isolation.mode），见 docs/contracts/isolation.md`)
    for (const [fields, sections] of [[spec.scriptFields, spec.scriptSections], [spec.accountFields ?? [], spec.accountSections]] as const) {
      try { checkFields(fields) }
      catch (error) { throw new Error(`专项 ${spec.id}：${(error as Error).message}`) }
      for (const field of fields) {
        const level = field.level ?? sections?.find(section => section.title === field.section)?.level ?? defaultLevel
        if (hostKeys.has(field.key) && level < adminLevel) {
          throw new Error(`专项 ${spec.id} 的字段 ${field.key} 决定宿主上运行的程序，level 不能低于 ${adminLevel}`)
        }
      }
    }
    for (const field of [...spec.scriptFields, ...spec.accountFields ?? []]) {
      if (field.plannable && unplannableKeys.has(field.key)) throw new Error(`专项 ${spec.id} 的字段 ${field.key} 由宿主使用，不能标记 plannable`)
    }
    if (spec.gameClock && typeof spec.gameClock !== 'function') {
      try { checkGameClock(spec.gameClock) }
      catch (error) { throw new Error(`专项 ${spec.id} 的游戏时钟无效：${(error as Error).message}`) }
    }
    const importers = new Set<string>()
    for (const importer of spec.plans?.importers ?? []) {
      if (typeof importer?.id !== 'string' || !importer.id.startsWith(`${spec.id}.`) || importer.id.length <= spec.id.length + 1) {
        throw new Error(`专项 ${spec.id} 的计划导入器 ${String(importer?.id)} 必须以 ${spec.id}. 开头`)
      }
      if (importers.has(importer.id)) throw new Error(`专项 ${spec.id} 重复声明了计划导入器 ${importer.id}`)
      importers.add(importer.id)
      if (typeof importer.read !== 'function') throw new Error(`计划导入器 ${importer.id} 缺少 read`)
      try { checkFields(importer.fields ?? []) }
      catch (error) { throw new Error(`计划导入器 ${importer.id}：${(error as Error).message}`) }
    }
    if (spec.notices !== undefined) checkNoticeSpecs(spec.notices, `专项 ${spec.id}`)
    for (const name of Object.keys(spec.optionSources ?? {})) {
      if (!name.startsWith(`${spec.id}.`)) throw new Error(`专项 ${spec.id} 的选项源 ${name} 必须以 ${spec.id}. 开头`)
    }
    if (spec.targets) {
      const { supports } = spec.targets
      if (!supports?.length) throw new Error(`专项 ${spec.id} 声明了启动目标，但 supports 为空`)
      const grace = spec.targets.exitGraceSeconds
      if (typeof grace === 'number' && !(grace >= 0 && grace <= 3600)) throw new Error(`专项 ${spec.id} 的 exitGraceSeconds 必须介于 0 至 3600 秒`)
      const { games } = spec.targets
      if (games && (!games.length || games.some(game => !parseIdentity(game)))) throw new Error(`专项 ${spec.id} 的 games 须为「游戏」或「游戏:区服」标识，且不能为空`)
      const kinds = new Set<string>()
      for (const support of supports) {
        if (!['emulator', 'pc', 'cloud', 'other'].includes(support.kind)) throw new Error(`专项 ${spec.id} 声明了未知的启动目标种类：${support.kind}`)
        if (kinds.has(support.kind)) throw new Error(`专项 ${spec.id} 重复声明了启动目标种类：${support.kind}`)
        kinds.add(support.kind)
        if ((support.kind === 'pc' || support.kind === 'cloud') && support.launch === 'script'
          && !spec.exceptions?.some(exception => exception.kind === 'target.self-launch' && exception.scope?.includes(support.kind))) {
          throw new Error(`专项 ${spec.id} 的 ${support.kind} 目标由脚本启动，但没有声明 target.self-launch 例外`)
        }
      }
    }
    this.entries.set(spec.id, spec)
    return () => this.entries.delete(spec.id)
  }
}

/** The lowest level that sees a field reading its options from `source`; 4 when no field names it. */
function sourceLevel(spec: AdapterSpec, source: string): AccessLevel {
  const uses = ([[spec.scriptFields, spec.scriptSections], [spec.accountFields ?? [], spec.accountSections]] as const).flatMap(([fields, sections]) =>
    fields.filter(field => field.source === source).map(field => ({ field, sections })))
  return ([2, 3] as const).find(level => uses.some(({ field, sections }) => fieldAccess(field, level, sections) !== 'hidden')) ?? defaultLevel
}

/** apply 和可选依赖的接线函数之间传递的部分。 */
type AdapterState = { icon?: string }

/** 专项公共部分的可选依赖，再并上专项自己声明的；同一个服务两边都有接线函数时都运行。 */
function adapterWants(spec: AdapterSpec, file: URL | undefined, extra: Want | undefined): Record<string, Wire<AdapterState> | true> {
  const notices = spec.notices
  const wants: Record<string, Wire<AdapterState> | true> = {
    'mas.environment': true,
    'mas.mirrorchyan': true,
    ...notices?.length ? { 'mas.notifications': (scope: Context) => {
      const notifications = scope.get('mas.notifications') as NotificationService
      notifications.catalog(scope, spec.id, notices, { label: spec.title, adapter: true })
    } } : {},
    'mas.ui': (scope, state) => {
      const ui = scope.get('mas.ui') as UiRegistry
      const entries = (detail: string, fields: readonly Field[] = [], sections?: FormSection[]): LevelEntry[] =>
        levelled(fields, sections).map(({ label, level, readLevel }) => ({ kind: 'field', label, detail, level, readLevel }))
      ui.declareLevels?.(scope, () => [
        ...entries('托管', spec.scriptFields, spec.scriptSections), ...entries('账号', spec.accountFields, spec.accountSections)])
      for (const [name, source] of Object.entries(spec.optionSources ?? {})) {
        ui.optionSource(scope, name, { access: sourceLevel(spec, name), ...source, adapter: spec.id }, spec.exceptions)
      }
      if (!file || !ui.image) return
      const url = ui.image(scope, `adapter-${spec.id}-icon`, fileURLToPath(file))
      scope.effect(() => {
        state.icon = url
        return () => { state.icon = undefined }
      })
    },
  }
  for (const name of wantedServices(extra)) {
    const own = Array.isArray(extra) ? true : (extra as Record<string, Wire | true>)[name]!
    const base = wants[name]
    if (own === true) wants[name] = base ?? true
    else wants[name] = typeof base === 'function' ? (scope, state) => { base(scope, state); return own(scope, state) } : own
  }
  return wants
}

export function adapterFeature(spec: AdapterSpec, options?: { inject?: string[]; want?: Want; provide?: string[]; apply?(ctx: Context): void; icon?: URL }): Feature {
  return { id: spec.id, name: spec.title, description: spec.description, adapter: true, component: definePlugin({
    inject: ['mas.runner', 'mas.adapters', 'mas.managed-files', 'mas.field-secrets', ...options?.inject ?? []],
    want: adapterWants(spec, options?.icon, options?.want),
    provide: options?.provide,
    apply(ctx: Context) {
      const catalog = ctx.get('mas.adapters') as AdapterCatalog
      const runner = ctx.get('mas.runner') as Runner
      const managed = ctx.get('mas.managed-files') as ManagedFilesService
      const secrets = ctx.get('mas.field-secrets') as FieldSecrets
      const system = ctx.logger(spec.id)
      const state: AdapterState = {}
      ctx.effect(() => {
        const deregister = catalog.register(options?.icon ? { ...spec, get icon() { return state.icon ?? spec.icon } } : spec)
        if (spec.isolation.mode === 'managed') void managed.recover(spec.id, spec.isolation.idle, (line, level = 'info') => system[level]('%s', line)).catch(error => system.error('检查上次中断运行改动的配置失败：%s', errorText(error)))
        const removeRunner = runner.register(spec.id, async (script, input) => {
          const unavailable = spec.supports?.()
          if (unavailable) throw new Error(unavailable)
          const redactor = new Redactor()
          const options = withCredentials(spec, script, input, secrets, redactor, () => {
            const environment = ctx.get('mas.environment') as Environment | undefined
            return environment ? environment.installations.cdk(script.installation?.id) : (ctx.get('mas.mirrorchyan') as MirrorChyan | undefined)?.resolveCdk()
          })
          const logger = options.logger
          const today = planLine(spec, script)
          if (today) logger[script.plan?.warnings?.length ? 'warn' : 'info'](today)
          try {
            if (spec.isolation.mode !== 'managed') return await spec.run(script, options)
            const remaining = await managed.recover(spec.id, spec.isolation.idle, (line, level = 'info') => logger[level](line))
            if (remaining.length) throw new NonRetryableError(`上次运行改动的配置尚未还原，请先处理：${remaining.join('；')}。确认不需要还原时，可在「设置 → 数据管理」中放弃`)
            const files = await managed.open(spec.id, spec.exceptions)
            try {
              return await spec.run(script, { ...options, files })
            } finally {
              const report = await files.restore()
              for (const item of report.kept) logger.info(`脚本在运行中改动了 ${item.file}${item.path ? ` 的 ${item.path.join('.')}` : ''}，保留脚本的值`)
              if (report.failed.length) {
                const text = report.failed.map(item => `${item.file}：${item.error}`).join('\n')
                logger.error(`配置未能还原，将在下次启动或运行前重试：\n${text}`)
                // A host notice: it goes to the unwrapped `notice`, which accepts `host:` kinds.
                input.notice?.({ key: 'host:managed-files-restore', level: 'error', title: '脚本配置未能还原', body: redactor.text(text).slice(0, 2000) })
              }
            }
          } catch (error) {
            throw maskedError(error, redactor)
          }
        })
        return () => { removeRunner(); deregister() }
      })
      options?.apply?.(ctx)
      return state
    },
  }) }
}

/** The「今日计划」line written before the adapter runs (docs/contracts/plans.md §2.6). */
export function planLine(spec: Pick<AdapterSpec, 'scriptFields' | 'accountFields'>, script: Pick<Script, 'day' | 'plan'>): string | undefined {
  const { day, plan } = script
  if (!day) return undefined
  const date = `游戏日 ${day.date} ${weekdayLabel(day.weekday)}`
  const notRun = plan?.run === false ? '。计划设为今天不运行，本次为手动或工作流运行，照常执行' : ''
  const warned = plan?.warnings?.length ? `。${plan.warnings.join('；')}` : ''
  if (!plan?.sources.length) return `${date}（${day.clock.label} 换日）${notRun}${warned}`
  const label = (key: string) => [...spec.scriptFields, ...spec.accountFields ?? []].find(field => field.key === key)?.label ?? key
  const parts = plan.sources.map(source => `${scopeLabels[source.scope]}计划「${source.name}」· ${source.slots.join('、')}${source.keys.length
    ? ` → ${source.keys.map(label).join('、')}` : ''}`)
  return `今日计划（${date}，${day.clock.label} 换日）：${parts.join('；')}${notRun}${warned}`
}

/**
 * The run's failure with revealed values masked. The same object is kept when its message can be rewritten, so its type
 * (e.g. NonRetryableError) survives; otherwise (a DOMException's getter-only message, a thrown string) a new Error carries
 * the masked message, the original as `cause` and its `retryable` flag.
 */
export function maskedError(error: unknown, redactor: Pick<Redactor, 'text'>): unknown {
  const message = error instanceof Error ? error.message : String(error)
  const masked = redactor.text(message)
  if (masked === message) return error
  if (error instanceof Error) {
    try {
      error.message = masked
      if (error.message === masked) return error
    } catch { /* read-only message: replaced below */ }
  }
  const replacement = new Error(masked, { cause: error })
  const retryable = (error as { retryable?: unknown } | null | undefined)?.retryable
  if (typeof retryable === 'boolean') Object.defineProperty(replacement, 'retryable', { value: retryable, enumerable: true })
  return replacement
}

/** Gives the run its sealed fields and masks every revealed value in what the run reports. */
function withCredentials(spec: Pick<AdapterSpec, 'id' | 'notices'>, script: Script, options: RunOptions, secrets: FieldSecrets, redactor: Redactor,
  cdk: () => string | undefined | Promise<string | undefined>): RunOptions & { logger: RunLogger } {
  const logger = mapRunLogger(runLogger(options), text => redactor.text(text))
  const account = (script.accountConfig ?? {}) as Input
  const config = (script.adapterConfig ?? {}) as Input
  const credentials: RunCredentials = {
    has: key => isSealed(account[key]) || isSealed(config[key]),
    async reveal(key) {
      const value = isSealed(account[key]) && script.accountId
        ? await secrets.reveal(account[key], { kind: 'account', id: script.accountId }, key)
        : await secrets.reveal(config[key], { kind: 'script', id: script.id }, key)
      if (value) redactor.add(value)
      return value
    },
    async cdk() {
      const value = await cdk()
      if (value) redactor.add(value)
      return value
    },
    mask: value => redactor.add(value),
  }
  const declared = new Map((spec.notices ?? []).map(notice => [notice.key, notice]))
  // Only declared keys pass, with the default level filled in, masked and prefixed with the adapter id.
  const notice = (value: RunNotice) => {
    const key = typeof value?.key === 'string' ? value.key : ''
    const declaration = declared.get(key)
    if (!declaration) {
      logger.warn(`运行中通知未声明，已忽略：${key.slice(0, 100)}`)
      return
    }
    // A mask can be longer than the value it hides, so the masked text is cut to the limits again.
    const masked = (text: string, max: number) => redactor.text(text).slice(0, max)
    const title = typeof value.title === 'string' ? masked(value.title, contractLimits.noticeTitle) : undefined
    const body = typeof value.body === 'string' ? masked(value.body, contractLimits.noticeBody) : undefined
    const fields = value.fields ? redactor.deep(value.fields) : undefined
    // The run drops repeats of kind + instance. Freeform messages differ by content, so without an instance the (masked)
    // content stands in for it: different messages all pass, and a retried attempt does not send the same one again.
    const instance = typeof value.instance === 'string' && value.instance.trim() ? masked(value.instance, contractLimits.noticeInstance)
      : declaration.freeform ? createHash('sha256').update(JSON.stringify([title, body, fields])).digest('hex').slice(0, 12) : undefined
    options.notice!({ ...value, key: `${spec.id}:${key}`, level: value.level ?? declaration.level,
      ...title !== undefined ? { title } : {}, ...body !== undefined ? { body } : {}, ...instance ? { instance } : {}, ...fields ? { fields } : {},
      ...Array.isArray(value.attachments) ? { attachments: value.attachments.map(item =>
        item?.kind === 'text' && typeof item.text === 'string' ? { ...item, text: redactor.text(item.text) } : item) } : {} })
  }
  return {
    ...options, credentials, logger,
    log: line => options.log(redactor.text(line)),
    ...options.task ? { task: event => options.task!(redactor.deep(event)) } : {},
    ...options.result ? { result: report => options.result!(redactor.deep(report)) } : {},
    ...options.notice ? { notice } : {},
    ...options.output ? { output: value => options.output!(redactor.deep(value)) } : {},
  }
}

const matchOptions = [{ label: '固定文本', value: 'text' }, { label: '关键字（用 | 分隔，任一命中）', value: 'keywords' }, { label: '正则表达式', value: 'regex' }]

const general: AdapterSpec = {
  id: 'general', title: '通用脚本', isolation: { mode: 'managed' }, description: '运行本机程序或命令行脚本，可为每个账号补充参数。', group: '通用',
  targets: { supports: [{ kind: 'emulator' }, { kind: 'pc' }, { kind: 'cloud' }, { kind: 'other' }], desktopSession: true },
  scriptFields: [
    { key: 'command', label: '可执行文件', kind: 'hostpath', required: true },
    { key: 'args', label: '启动参数（JSON 数组）', kind: 'textarea', hint: '每个参数是独立项。带空格的路径请使用 JSON 字符串。' },
    { key: 'cwd', label: '工作目录', kind: 'hostpath', directory: true, hint: '留空时在数据目录内为该托管或账号保留工作文件。命令参数使用的相对路径以此为准。' },
    { key: 'configPath', label: '配置文件或文件夹（可选）', kind: 'hostpath', hint: '程序读取的配置位置。账号填写了“账号配置来源”时，运行前换入账号自己的配置，运行后保存回账号并还原原配置。' },
    { key: 'logPath', label: '日志文件（可选）', kind: 'hostpath', hint: '程序不向标准输出写日志、只写文件时填写，运行期间会读取新增内容并参与成败判定。' },
    { key: 'trackProcess', label: '追踪进程名（可选）', hint: '启动的程序退出后，继续等待此进程（如 game.exe）结束；取消运行时会结束它。' },
    { key: 'startupText', label: '启动确认日志（可选）', hint: '匹配一行中的固定文本后标记已启动。' },
    { key: 'startupTimeout', label: '启动确认时限（秒）', kind: 'number', min: 1, max: 300, step: 1, default: 30, hint: '填写启动确认日志后生效。' },
    { key: 'successText', label: '成功日志（可选）', hint: '退出码为 0 且本轮日志命中才算成功。匹配方式见下一项。' },
    { key: 'successMode', label: '成功日志匹配方式', kind: 'select', default: 'text', options: matchOptions },
    { key: 'failureText', label: '失败日志（可选）', hint: '本轮日志命中即终止并记录失败。' },
    { key: 'failureMode', label: '失败日志匹配方式', kind: 'select', default: 'text', options: matchOptions },
    { key: 'pushLog', label: '推送日志（可选）', kind: 'textarea', hint: '每行一条正则表达式，命中的日志行会作为运行中通知发出，每次运行最多 10 条。' },
    dayResetField(),
  ],
  accountFields: [{ key: 'args', label: '账号额外参数', kind: 'textarea', hint: '附加到托管的启动参数之后。' },
    { key: 'configSource', label: '账号配置来源（可选）', kind: 'hostpath', plannable: true, hint: '此账号自己的配置文件或文件夹，类型须与托管的“配置文件或文件夹”一致。可在计划表中按天换用不同的配置。' }],
  gameClock: ({ script }) => clockFromDayReset(script.dayReset),
  notices: [{ key: 'push', title: '推送日志', level: 'info' }],
  prepare: input => ({ command: optionalText(input.command), args: textList(input.args), cwd: optionalText(input.cwd), ...generalExtras(input), ...generalResultRules(input),
    ...typeof input.dayReset === 'string' ? { dayReset: input.dayReset } : {} }),
  run: (script, options) => withGeneralExtras(script, options, (inner, attempt) => withGeneralResult(inner, attempt, runProcess)),
}

export const runtimeAdapters: AdapterSpec[] = [general]
