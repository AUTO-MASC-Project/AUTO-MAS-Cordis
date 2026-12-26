/**
 * Plans (docs/contracts/plans.md): per-day overrides of plannable script and account fields, resolved by game day and merged
 * into the run snapshot before the adapter runs.
 */
import type { AdapterCatalog } from './adapters.ts'
import type { DatabaseMirror, MasDatabase } from './database.ts'
import type { Account, Script } from './execution.ts'
import { FieldError, fieldIssue, fieldKinds, levelled, visibleFields, type Field } from './fields.ts'
import { checkGameClock, dateOrdinal, defaultGameClock, gameDay, ordinalDate, type GameClock, type GameDay } from './game-clock.ts'
import { NonRetryableError } from './run-lifecycle.ts'
import type { Row } from './storage.ts'
import type { Input, UiRegistry } from './ui.ts'

/** One slot: a sparse override of plannable fields; keys not written inherit from the layer below. */
export type PlanSlot = {
  /** Overrides of script fields. */
  script?: Input
  /** Overrides of account fields. */
  account?: Input
  /** false: scheduled runs skip this day; true: explicitly runs again; unset inherits. */
  run?: boolean
  /** A note for the user, at most 200 characters. */
  note?: string
}

export type PlanCycle =
  | { kind: 'fixed' }
  | { kind: 'weekly' }
  | { kind: 'rotate'; length: number; anchor: string }

export type Plan = Row & PlanFields

/** A plan without its id. */
export type PlanFields = {
  name: string
  description?: string
  adapter: string
  cycle: PlanCycle
  base: PlanSlot
  days: Record<string, PlanSlot>
  dates: Record<string, PlanSlot>
  /** Which script option sources are queried with while editing. */
  referenceScriptId?: string
  /** The account this plan belongs to. Only that account can use it, its owner may edit it, and it is deleted with the account. */
  accountId?: string
}

/** Plan content that imports and legacy conversion hand to the host. */
export type PlanBody = Pick<Plan, 'cycle' | 'base' | 'days' | 'dates'> & { name?: string; description?: string }

export type PlanScope = 'queue' | 'script' | 'account'

export type PlanTrace = {
  run: boolean
  /** `keys` lists the field keys this plan decided (the highest layer that wrote them). */
  sources: { scope: PlanScope; planId: string; name: string; slots: string[]; keys: string[] }[]
  /** Keys plans changed (keys only, no values). */
  script: string[]; account: string[]
  ignored?: { key: string; reason: string }[]
  /** Skipped plan references, shown in the preflight result and the run log. */
  warnings?: string[]
}

export type PlanImporter = {
  /** `<adapter id>.<name>`. */
  id: string
  label: string
  description?: string
  /** Inputs of the import dialog (C2 fields; option sources get scriptId / accountId). */
  fields?: Field[]
  /** Reads the script's own settings; `script.installation` is the selected program, as in runs. Only plannable fields of this adapter may be used; the host validates as usual. */
  read(context: { script: Readonly<Script>; account?: Readonly<Account>; input: Input; signal: AbortSignal }): Promise<PlanBody>
}

export const scopeLabels: Record<PlanScope, string> = { queue: '队列', script: '托管', account: '账号' }
export const weekdayLabel = (weekday: number) => `周${'日一二三四五六'[weekday]}`
const datePattern = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u

function record(value: unknown): value is Input {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isEmpty(value: unknown) {
  return value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length)
}

export function validDate(value: unknown): value is string {
  return typeof value === 'string' && datePattern.test(value) && ordinalDate(dateOrdinal(value)) === value
}

/** Which rotation day (1…length) `day` is. */
export function rotateIndex(cycle: { length: number; anchor: string }, day: Pick<GameDay, 'ordinal'>) {
  const offset = (day.ordinal - dateOrdinal(cycle.anchor)) % cycle.length
  return (offset + cycle.length) % cycle.length + 1
}

/** The keys of `days` a cycle uses. */
export function cycleKeys(cycle: PlanCycle): string[] {
  if (cycle.kind === 'weekly') return ['1', '2', '3', '4', '5', '6', '0']
  if (cycle.kind === 'rotate') return Array.from({ length: cycle.length }, (_, index) => String(index + 1))
  return []
}

export function cycleKeyLabel(cycle: PlanCycle, key: string) {
  return cycle.kind === 'weekly' ? weekdayLabel(Number(key)) : `第 ${key} 天`
}

export function dateLabel(date: string) { return date.slice(5) }

/** The cycle key `day` falls on, if the cycle has one. */
export function cycleKeyOf(cycle: PlanCycle, day: Pick<GameDay, 'weekday' | 'ordinal'>): string | undefined {
  if (cycle.kind === 'weekly') return String(day.weekday)
  if (cycle.kind === 'rotate') return String(rotateIndex(cycle, day))
  return undefined
}

export function slotEmpty(slot: PlanSlot | undefined) {
  return !slot || (!Object.keys(slot.script ?? {}).length && !Object.keys(slot.account ?? {}).length && slot.run === undefined && !slot.note)
}

/** The slots that apply on `day`, base first, then the cycle slot, then the date slot. */
export function planSlots(plan: Plan, day: GameDay): { key: string; label: string; slot: PlanSlot }[] {
  const slots: { key: string; label: string; slot: PlanSlot }[] = []
  if (plan.base) slots.push({ key: 'base', label: '每天', slot: plan.base })
  const cycleKey = cycleKeyOf(plan.cycle, day)
  const own = cycleKey !== undefined ? plan.days?.[cycleKey] : undefined
  if (own && cycleKey !== undefined) slots.push({ key: cycleKey, label: cycleKeyLabel(plan.cycle, cycleKey), slot: own })
  const dated = plan.dates?.[day.date]
  if (dated) slots.push({ key: day.date, label: dateLabel(day.date), slot: dated })
  return slots
}

/** The anchor that keeps today's rotation day of old data (Python `date.toordinal() % length + 1`). */
export function anchorFromOrdinal(length: number, day: GameDay): string {
  // Python's ordinal of 1970-01-01 is 719163.
  const index = (day.ordinal + 719163) % length + 1
  return ordinalDate(day.ordinal - (index - 1))
}

/** The anchor that makes `day` rotation day `index`. */
export function anchorForIndex(index: number, day: Pick<GameDay, 'ordinal'>): string {
  return ordinalDate(day.ordinal - (index - 1))
}

export type PlanResolution = {
  day: GameDay
  script: Input
  account: Input
  run: boolean
  /** The plan and slot that decided `run`, when one did. */
  runSource?: { plan: Plan; label: string }
  /** Per `script.<key>` / `account.<key>`: the plan and slot whose value won. */
  origins: Map<string, { plan: Plan; label: string }>
  sources: PlanTrace['sources']
  /** Planned keys that are not plannable fields (anymore) and were dropped. */
  ignored: { key: string; reason: string }[]
  /** Plan references that could not be used and were skipped. */
  warnings: string[]
}

/** What a game clock is computed from: the adapter and the configuration before plans apply. */
export type ClockTarget = { adapter: string; adapterConfig?: unknown; accountConfig?: unknown; [key: string]: unknown }

type ResolverOptions = {
  ui?: () => Pick<UiRegistry, 'hooksFor' | 'checkSourcedValues'> | undefined
}

/** The collections plans are resolved against. They are read while a run snapshot is taken, so they are kept in memory. */
type PlanRecords = {
  plans: DatabaseMirror<'plans'>
  queues: DatabaseMirror<'queues'>
  scripts: DatabaseMirror<'scripts'>
  accounts: DatabaseMirror<'accounts'>
}

export class PlanService {
  private readonly database: MasDatabase
  private readonly records: PlanRecords
  private readonly adapters: AdapterCatalog
  private readonly options: ResolverOptions

  /** Use `PlanService.create`. */
  private constructor(database: MasDatabase, records: PlanRecords, adapters: AdapterCatalog, options: ResolverOptions) {
    this.database = database
    this.records = records
    this.adapters = adapters
    this.options = options
  }

  /** Keeps plans, queues, scripts and accounts in memory until `dispose`. */
  static async create(database: MasDatabase, adapters: AdapterCatalog, options: ResolverOptions = {}): Promise<PlanService> {
    const mirrors: Partial<PlanRecords> = {}
    try {
      mirrors.plans = await database.mirror('plans')
      mirrors.queues = await database.mirror('queues')
      mirrors.scripts = await database.mirror('scripts')
      mirrors.accounts = await database.mirror('accounts')
    } catch (error) {
      for (const mirror of Object.values(mirrors)) mirror.dispose()
      throw error
    }
    return new PlanService(database, mirrors as PlanRecords, adapters, options)
  }

  dispose() {
    for (const mirror of Object.values(this.records)) mirror.dispose()
  }

  /** Plannable fields of an adapter, with explicit levels. */
  fields(adapter: string): { script: Field[]; account: Field[] } {
    const spec = this.adapters.get(adapter)
    return { script: levelled(spec?.scriptFields ?? [], spec?.scriptSections).filter(field => field.plannable),
      account: levelled(spec?.accountFields ?? [], spec?.accountSections).filter(field => field.plannable) }
  }

  /** The game clock of a run target (with accountId), from the configuration before plans apply. */
  clockFor(script: ClockTarget): GameClock {
    const declared = this.adapters.get(script.adapter)?.gameClock
    if (!declared) return defaultGameClock
    try {
      const clock = typeof declared === 'function'
        ? declared({ script: record(script.adapterConfig) ? script.adapterConfig : {}, account: record(script.accountConfig) ? script.accountConfig : {} })
        : declared
      return checkGameClock(clock)
    } catch (error) {
      throw new NonRetryableError(`专项给出的游戏时钟无效：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** The clock outside a run: the adapter's static clock, its function clock on empty configuration, or the default. */
  adapterClock(adapter: string, script?: { [key: string]: unknown }): GameClock {
    try { return this.clockFor({ adapter, adapterConfig: script?.adapterConfig }) } catch { return defaultGameClock }
  }

  dayFor(script: ClockTarget, now = new Date()): GameDay {
    return gameDay(this.clockFor(script), now)
  }

  get(id: string): Plan | undefined { return this.records.plans.get(id) }

  list(): Plan[] { return this.records.plans.list() }

  /** The plan that belongs to an account. */
  own(accountId: string): Plan | undefined { return this.list().find(plan => plan.accountId === accountId) }

  /**
   * Plans a run target uses, lowest scope first. A reference to a missing plan or to a plan of another adapter never
   * fails the run: that level is skipped with a warning (docs/contracts/plans.md §2.5).
   */
  private bound(script: Script): { found: { scope: PlanScope; plan: Plan }[]; warnings: string[] } {
    const found: { scope: PlanScope; plan: Plan }[] = []
    const warnings: string[] = []
    const use = (scope: PlanScope, id: string, label: string) => {
      const plan = this.get(id)
      if (plan?.adapter === script.adapter) found.push({ scope, plan })
      else warnings.push(`${label}引用的计划${plan ? '不属于该专项' : '不存在'}，已忽略`)
    }
    const queue = script.queueId ? this.records.queues.get(script.queueId) : undefined
    if (queue && Array.isArray(queue.planIds)) {
      for (const id of queue.planIds) {
        const plan = typeof id === 'string' ? this.get(id) : undefined
        // A queue lists one plan per adapter, so plans of other adapters are expected here.
        if (!plan) warnings.push(`队列「${queue.name ?? queue.id}」引用的计划不存在，已忽略`)
        else if (plan.adapter === script.adapter) {
          found.push({ scope: 'queue', plan })
          break
        }
      }
    }
    const row = this.records.scripts.get(script.id)
    const scriptPlanId = row ? row.planId : script.planId
    if (scriptPlanId) use('script', scriptPlanId, `托管「${row?.name ?? script.name}」`)
    const account = script.accountId ? this.records.accounts.get(script.accountId) : undefined
    if (account?.planId) use('account', account.planId, `账号「${account.name}」`)
    return { found, warnings }
  }

  /**
   * Values of a run snapshot that their option source no longer offers, such as a finished activity stage; from plans or
   * saved on the script or account. Only warnings: the adapter's own fallback applies (docs/contracts/options.md §2.8).
   */
  async expired(snapshot: Script): Promise<string[]> {
    const ui = this.options.ui?.()
    const spec = this.adapters.get(snapshot.adapter)
    if (!ui || !spec) return []
    const input: Input = { ...record(snapshot.adapterConfig) ? snapshot.adapterConfig : {},
      ...record(snapshot.accountConfig) ? snapshot.accountConfig : {} }
    const context: Input = { ...input, scriptId: snapshot.id, ...snapshot.accountId ? { accountId: snapshot.accountId } : {} }
    const plan = snapshot.plan
    const scopes = [[spec.scriptFields, plan?.script, '托管'], ...snapshot.accountId ? [[spec.accountFields ?? [], plan?.account, '账号'] as const] : []] as const
    const checks = scopes.flatMap(([fields, planned, owner]) => fields.filter(field => field.source).map(async ({ key }) => {
      try {
        await ui.checkSourcedValues(fields, input, { context, keys: [key], unread: 'ignore' })
      } catch (error) {
        const name = planned?.includes(key) ? `计划「${plan!.sources.find(source => source.keys.includes(key))?.name ?? ''}」` : owner
        return `${name}的值可能已失效：${error instanceof Error ? error.message : String(error)}`
      }
    }))
    return (await Promise.all(checks)).filter(warning => warning !== undefined)
  }

  /** Turns off the references of a run target to plans that no longer exist. */
  async releaseMissing(script: Script): Promise<void> {
    await this.database.transaction(async tx => {
      const gone = async (id: unknown) => typeof id === 'string' && !!id && !await tx.get('plans', id)
      const account = script.accountId ? await tx.get('accounts', script.accountId) : undefined
      if (account && await gone(account.planId)) await tx.put('accounts', { ...account, planId: undefined })
      const row = await tx.get('scripts', script.id)
      if (row && await gone(row.planId)) await tx.put('scripts', { ...row, planId: undefined })
      const queue = script.queueId ? await tx.get('queues', script.queueId) : undefined
      if (queue && Array.isArray(queue.planIds)) {
        const kept: string[] = []
        for (const id of queue.planIds) if (typeof id === 'string' && !await gone(id)) kept.push(id)
        if (kept.length !== queue.planIds.length) await tx.put('queues', { ...queue, planIds: kept.length ? kept : undefined })
      }
    })
  }

  /** Merges the plans of a target for its game day (docs/contracts/plans.md §2.5). */
  resolve(script: Script, now = new Date(), day = this.dayFor(script, now)): PlanResolution {
    const skip = new Set(script.runOverrides ?? [])
    // Rows written outside normalize (migration, workflows, plugin updates) may hold keys that are not plannable.
    const plannable = this.fields(script.adapter)
    const allowed = { script: new Set(plannable.script.map(field => field.key)), account: new Set(plannable.account.map(field => field.key)) }
    const ignored = new Map<string, string>()
    const merged = { script: {} as Input, account: {} as Input }
    const origins = new Map<string, { plan: Plan; label: string; source: number }>()
    let run: boolean | undefined
    let runSource: { plan: Plan; label: string; source: number } | undefined
    const { found: bound, warnings } = this.bound(script)
    const sources: PlanTrace['sources'] = bound.map(({ scope, plan }) => ({ scope, planId: plan.id, name: plan.name, slots: [], keys: [] }))
    bound.forEach(({ plan }, source) => {
      for (const { label, slot } of planSlots(plan, day)) {
        let used = false
        for (const part of ['script', 'account'] as const) {
          for (const [key, value] of Object.entries(slot[part] ?? {})) {
            if (part === 'script' && skip.has(key)) continue
            if (!allowed[part].has(key)) {
              const spec = this.adapters.get(script.adapter)
              const label = (part === 'script' ? spec?.scriptFields : spec?.accountFields)?.find(field => field.key === key)?.label
              ignored.set(key, `「${label ?? key}」不能在计划中设置`)
              continue
            }
            merged[part][key] = structuredClone(value)
            origins.set(`${part}.${key}`, { plan, label, source })
            used = true
          }
        }
        if (slot.run !== undefined) {
          run = slot.run
          runSource = { plan, label, source }
          used = true
        }
        if (used) sources[source].slots.push(label)
      }
    })
    for (const [path, origin] of origins) sources[origin.source].keys.push(path.slice(path.indexOf('.') + 1))
    return { day, script: merged.script, account: merged.account, run: run ?? true, origins, warnings,
      ignored: [...ignored].map(([key, reason]) => ({ key, reason })),
      ...(runSource ? { runSource: { plan: runSource.plan, label: runSource.label } } : {}),
      sources: sources.filter(source => source.slots.length) }
  }

  /** Applies plans to a run snapshot in place (docs/contracts/plans.md §2.6). */
  apply(snapshot: Script, now = new Date()): Script {
    const day = this.dayFor(snapshot, now)
    snapshot.day = day
    const spec = this.adapters.get(snapshot.adapter)
    if (!spec) return snapshot
    const resolution = this.resolve(snapshot, now, day)
    const ignored: { key: string; reason: string }[] = [...resolution.ignored]
    const previousScript: Input = record(snapshot.adapterConfig) ? snapshot.adapterConfig : {}
    const previousAccount: Input = record(snapshot.accountConfig) ? snapshot.accountConfig : {}
    const scriptConfig: Input = { ...previousScript, ...resolution.script }
    let accountKeys = Object.keys(resolution.account)
    let accountConfig: Input = previousAccount
    if (snapshot.accountId) accountConfig = { ...previousAccount, ...resolution.account }
    else {
      for (const key of accountKeys) ignored.push({ key, reason: '该托管没有账号，账号设置不适用' })
      accountKeys = []
    }
    let scriptKeys = Object.keys(resolution.script)
    // Planned keys that are not visible after merging are put back, so a plan cannot set a value the form would not show.
    const restore = (fields: readonly Field[], config: Input, previous: Input, keys: string[], context: Input) => {
      const shown = new Set(visibleFields(fields, config, context).map(field => field.key))
      return keys.filter(key => {
        if (shown.has(key)) return true
        if (Object.hasOwn(previous, key)) config[key] = previous[key]
        else delete config[key]
        ignored.push({ key, reason: `「${fields.find(field => field.key === key)?.label ?? key}」当前不适用` })
        return false
      })
    }
    scriptKeys = restore(spec.scriptFields, scriptConfig, previousScript, scriptKeys, { ...snapshot, ...scriptConfig })
    accountKeys = restore(spec.accountFields ?? [], accountConfig, previousAccount, accountKeys, { ...accountConfig, scriptId: snapshot.id })
    const check = (fields: readonly Field[], config: Input, part: 'script' | 'account', keys: string[]) => {
      for (const key of keys) {
        const field = fields.find(item => item.key === key)
        const origin = resolution.origins.get(`${part}.${key}`)
        const issue = field ? fieldIssue(field, config[key]) : '字段已不存在'
        if (issue && origin) throw new NonRetryableError(`计划「${origin.plan.name}」${origin.label}的「${field?.label ?? key}」无效：${issue}`)
      }
    }
    check(spec.scriptFields, scriptConfig, 'script', scriptKeys)
    check(spec.accountFields ?? [], accountConfig, 'account', accountKeys)
    if (scriptKeys.length) {
      snapshot.adapterConfig = scriptConfig
      // Adapters whose configuration is also copied to the top level (general, maafw) read the planned value there too.
      for (const key of scriptKeys) if (Object.hasOwn(snapshot, key)) (snapshot as Input)[key] = scriptConfig[key]
    }
    if (accountKeys.length) snapshot.accountConfig = accountConfig
    const kept = new Set([...scriptKeys, ...accountKeys])
    snapshot.plan = { run: resolution.run, script: scriptKeys, account: accountKeys,
      sources: resolution.sources.map(source => ({ ...source, keys: source.keys.filter(key => kept.has(key)) })),
      ...(ignored.length ? { ignored } : {}), ...(resolution.warnings.length ? { warnings: resolution.warnings } : {}) }
    return snapshot
  }

  /** The reference script of a plan: that of the account it belongs to, the stored one, the first bound script, or the adapter's first script. */
  referenceScript(plan: Pick<Plan, 'adapter' | 'id' | 'referenceScriptId' | 'accountId'>): Script | undefined {
    const owner = plan.accountId ? this.records.accounts.get(plan.accountId) : undefined
    if (owner) return this.records.scripts.get(owner.scriptId)
    const scripts = this.records.scripts.list().filter(script => script.adapter === plan.adapter)
    const own = plan.referenceScriptId ? scripts.find(script => script.id === plan.referenceScriptId) : undefined
    if (own) return own
    const accountScript = this.records.accounts.list().find(account => account.planId === plan.id)?.scriptId
    return scripts.find(script => script.planId === plan.id) ?? scripts.find(script => script.id === accountScript) ?? scripts[0]
  }

  /** Accounts, scripts and queues bound to a plan. */
  bindings(id: string) {
    return {
      accounts: this.records.accounts.list().filter(account => account.planId === id),
      scripts: this.records.scripts.list().filter(script => script.planId === id),
      queues: this.records.queues.list().filter(queue => Array.isArray(queue.planIds) && queue.planIds.includes(id)),
    }
  }

  /** Validates and normalises a plan before it is saved (docs/contracts/plans.md §2.4). */
  async normalize(input: Input, existing?: Plan, now = new Date()): Promise<PlanFields> {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name || name.length > 60) throw new FieldError('name', '计划名称须为 1 至 60 个字')
    const description = typeof input.description === 'string' ? input.description.trim() : ''
    if (description.length > 500) throw new FieldError('description', '说明不能超过 500 字')
    const adapter = existing?.adapter ?? (typeof input.adapter === 'string' ? input.adapter : '')
    if (existing && input.adapter !== undefined && input.adapter !== existing.adapter) throw new Error('计划所属的专项不可更改')
    const spec = this.adapters.get(adapter)
    if (!spec) throw new Error('计划所属的专项未启用')
    const plannable = this.fields(adapter)
    if (!plannable.script.length && !plannable.account.length) throw new Error(`${spec.title}没有可在计划中设置的字段`)
    const cycle = readCycle(input.cycle)
    const referenceScriptId = typeof input.referenceScriptId === 'string' && input.referenceScriptId
      && this.records.scripts.get(input.referenceScriptId)?.adapter === adapter ? input.referenceScriptId : undefined
    const owner = existing?.accountId ? this.records.accounts.get(existing.accountId) : undefined
    const reference = this.referenceScript({ adapter, id: existing?.id ?? '', referenceScriptId, accountId: owner?.id })
    const today = gameDay(this.adapterClock(adapter, reference), now)
    const slot = async (value: unknown, label: string, previous: PlanSlot | undefined): Promise<PlanSlot | undefined> => {
      if (value === undefined || value === null) return undefined
      if (!record(value)) throw new Error(`${label}的格式无效`)
      for (const key of Object.keys(value)) if (!['script', 'account', 'run', 'note'].includes(key)) throw new Error(`${label}包含未知的项：${key}`)
      const result: PlanSlot = {}
      for (const part of ['script', 'account'] as const) {
        const values = await this.part(part === 'script' ? plannable.script : plannable.account, value[part], `${label}的${part === 'script' ? '托管设置' : '账号设置'}`,
          reference, previous?.[part], owner)
        if (Object.keys(values).length) result[part] = values
      }
      if (value.run !== undefined && value.run !== null) {
        if (typeof value.run !== 'boolean') throw new Error(`${label}的「当天运行」必须是开关`)
        result.run = value.run
      }
      if (value.note !== undefined && value.note !== null) {
        if (typeof value.note !== 'string' || value.note.length > 200) throw new Error(`${label}的说明必须是不超过 200 字的文本`)
        if (value.note.trim()) result.note = value.note.trim()
      }
      return slotEmpty(result) ? undefined : result
    }
    const base = await slot(input.base, '「每天」', existing?.base) ?? {}
    const days: Record<string, PlanSlot> = {}
    const allowed = new Set(cycleKeys(cycle))
    if (input.days !== undefined && input.days !== null && !record(input.days)) throw new Error('周期槽位的格式无效')
    for (const [key, value] of Object.entries(record(input.days) ? input.days : {})) {
      if (!allowed.has(key)) continue
      const result = await slot(value, `「${cycleKeyLabel(cycle, key)}」`, existing?.days?.[key])
      if (result) days[key] = result
    }
    const dates: Record<string, PlanSlot> = {}
    if (input.dates !== undefined && input.dates !== null && !record(input.dates)) throw new Error('指定日期的格式无效')
    for (const [key, value] of Object.entries(record(input.dates) ? input.dates : {})) {
      if (!validDate(key)) throw new Error(`指定日期无效：${key}`)
      if (dateOrdinal(key) < today.ordinal - 30) continue
      const result = await slot(value, `「${dateLabel(key)}」`, existing?.dates?.[key])
      if (result) dates[key] = result
    }
    if (Object.keys(dates).length > 60) throw new Error('指定日期最多 60 个')
    return { name, ...(description ? { description } : {}), adapter, cycle, base, days, dates, ...(referenceScriptId ? { referenceScriptId } : {}),
      ...(existing?.accountId ? { accountId: existing.accountId } : {}) }
  }

  /** Checks one part of a slot: plannable keys only, the kind check, normalisation and the option source check. */
  private async part(fields: Field[], value: unknown, label: string, reference: Script | undefined, previous: Input | undefined,
    owner?: Account) {
    if (value === undefined || value === null) return {}
    if (!record(value)) throw new Error(`${label}的格式无效`)
    const result: Input = {}
    for (const [key, raw] of Object.entries(value)) {
      const field = fields.find(item => item.key === key)
      if (!field) throw new Error(`${label}包含不能在计划中设置的字段：${key}`)
      if (isEmpty(raw)) continue
      const issue = fieldIssue(field, raw)
      if (issue) throw new Error(`${label}的「${field.label}」无效：${issue}`)
      const rule = fieldKinds[field.kind ?? 'text']
      let stored = rule.normalize ? rule.normalize(raw) : raw
      const parse = this.options.ui?.()?.hooksFor(field)?.parse
      if (parse) {
        try { stored = parse(stored, field) } catch (error) { throw new Error(`${label}的「${field.label}」无效：${error instanceof Error ? error.message : String(error)}`) }
      }
      result[key] = stored
    }
    const ui = this.options.ui?.()
    // Without a script of this adapter there is nothing to query the sources with; the run checks the values instead.
    if (ui && reference && Object.keys(result).length) {
      const saved = { ...record(reference.adapterConfig) ? reference.adapterConfig : {}, ...record(owner?.accountConfig) ? owner.accountConfig : {} }
      const input = { ...saved, ...result }
      try {
        await ui.checkSourcedValues(fields, input, { context: { ...input, scriptId: reference.id, ...owner ? { accountId: owner.id } : {} }, previous, keys: Object.keys(result) })
      } catch (error) {
        throw new Error(`${label}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return result
  }
}

/**
 * Checks a plan body that did not come through the editor (legacy conversion) without option sources: unknown or
 * non-plannable keys and invalid values are dropped, dates older than 30 days before `today` too.
 * Throws when the cycle itself is invalid. `dropped` lists what was removed, for migration warnings.
 */
export function sanitizePlanBody(fields: { script: readonly Field[]; account: readonly Field[] }, body: PlanBody, today: Pick<GameDay, 'ordinal'>):
  { body: PlanBody; dropped: string[] } {
  const dropped: string[] = []
  const cycle = readCycle(body.cycle)
  const slot = (value: unknown, label: string): PlanSlot | undefined => {
    if (!record(value)) return undefined
    const result: PlanSlot = {}
    for (const part of ['script', 'account'] as const) {
      const values: Input = {}
      for (const [key, raw] of Object.entries(record(value[part]) ? value[part] as Input : {})) {
        const field = fields[part].find(item => item.key === key)
        if (isEmpty(raw)) continue
        if (!field || fieldIssue(field, raw)) {
          dropped.push(`${label}的「${field?.label ?? key}」`)
          continue
        }
        const rule = fieldKinds[field.kind ?? 'text']
        values[key] = rule.normalize ? rule.normalize(raw) : raw
      }
      if (Object.keys(values).length) result[part] = values
    }
    if (typeof value.run === 'boolean') result.run = value.run
    if (typeof value.note === 'string' && value.note.trim()) result.note = value.note.trim().slice(0, 200)
    return slotEmpty(result) ? undefined : result
  }
  const days: Record<string, PlanSlot> = {}
  const allowed = new Set(cycleKeys(cycle))
  for (const [key, value] of Object.entries(record(body.days) ? body.days : {})) {
    const result = allowed.has(key) ? slot(value, `「${cycleKeyLabel(cycle, key)}」`) : undefined
    if (result) days[key] = result
  }
  const dates: Record<string, PlanSlot> = {}
  for (const [key, value] of Object.entries(record(body.dates) ? body.dates : {})) {
    if (!validDate(key) || dateOrdinal(key) < today.ordinal - 30 || Object.keys(dates).length >= 60) continue
    const result = slot(value, `「${dateLabel(key)}」`)
    if (result) dates[key] = result
  }
  return { body: { ...body, cycle, base: slot(body.base, '「每天」') ?? {}, days, dates }, dropped }
}

export function readCycle(value: unknown): PlanCycle {
  if (!record(value)) return { kind: 'fixed' }
  if (value.kind === 'fixed') return { kind: 'fixed' }
  if (value.kind === 'weekly') return { kind: 'weekly' }
  if (value.kind === 'rotate') {
    const length = Number(value.length)
    if (!Number.isInteger(length) || length < 2 || length > 31) throw new Error('轮换天数必须是 2 至 31 的整数')
    if (!validDate(value.anchor)) throw new Error('轮换的起始日无效')
    return { kind: 'rotate', length, anchor: value.anchor }
  }
  throw new Error('计划周期无效')
}

/** A short summary of a cycle for lists. */
export function cycleSummary(cycle: PlanCycle) {
  return cycle.kind === 'weekly' ? '按星期' : cycle.kind === 'rotate' ? `轮换 ${cycle.length} 天` : '每天相同'
}
