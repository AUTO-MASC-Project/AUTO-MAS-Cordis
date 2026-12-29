import { randomUUID } from 'node:crypto'
import type { AdapterSpec } from '../adapters.ts'
import { defaultGameClock, gameDay } from '../game-clock.ts'
import { sanitizePlanBody, type PlanBody } from '../plans.ts'
import type { Input } from '../ui.ts'
import type { MigrationPreview } from './index.ts'
import { record, type LegacyRecord } from './source.ts'

type Catalog = { list(): AdapterSpec[]; get(id: string): AdapterSpec | undefined }
type Saver = { save(input: Input): Promise<unknown>; saveAccount(input: Input): unknown }
export type LegacyDraft = { adapter?: string; values: Input }

function converted(spec: AdapterSpec, legacy: LegacyRecord, scope: 'script' | 'account'): Input | undefined {
  if (!spec.fromLegacy || typeof legacy.type !== 'string' || !legacy.config || typeof legacy.config !== 'object') return undefined
  try {
    const values = spec.fromLegacy({ type: legacy.type, config: legacy.config as Input }, scope)
    return values && typeof values === 'object' && Object.keys(values).length ? values : undefined
  } catch { return undefined }
}

/**
 * Converts each imported AUTO-MAS script and account once, while the raw configuration is still in memory.
 * The result is stored as `legacy.draft`. The raw configuration is dropped before the rows are written.
 */
export function convertLegacyConfigs(preview: MigrationPreview, adapters: Catalog | undefined) {
  if (!adapters) {
    convertLegacyPlans(preview, undefined, new Map())
    return
  }
  const scriptAdapters = new Map<unknown, string>()
  for (const script of preview.scripts) {
    const legacy = record(script.legacy)
    const own = script.adapter !== 'legacy' ? adapters.get(String(script.adapter)) : undefined
    const spec = own ?? adapters.list().find(candidate => converted(candidate, legacy, 'script'))
    if (!spec) continue
    scriptAdapters.set(script.id, spec.id)
    const values = converted(spec, legacy, 'script')
    if (values) script.legacy = { ...legacy, draft: { adapter: spec.id, values } satisfies LegacyDraft }
  }
  for (const account of preview.accounts) {
    const spec = adapters.get(scriptAdapters.get(account.scriptId) ?? '')
    const legacy = record(account.legacy)
    const values = spec && converted(spec, legacy, 'account')
    if (values) account.legacy = { ...legacy, draft: { values } satisfies LegacyDraft }
  }
  convertLegacyPlans(preview, adapters, scriptAdapters)
}

/**
 * An adapter's conversion of an original plan, checked like an import: only plannable fields with valid values are kept.
 * Dropped values are reported as migration warnings under `label`.
 */
function legacyPlan(spec: AdapterSpec | undefined, legacy: LegacyRecord, scope: 'plan' | 'account', label: string, warnings: string[]): PlanBody | undefined {
  if (!spec?.plans?.fromLegacy || typeof legacy.type !== 'string' || !legacy.config || typeof legacy.config !== 'object') return undefined
  try {
    const body = spec.plans.fromLegacy({ type: legacy.type, config: legacy.config as Input }, scope)
    if (!body || typeof body !== 'object' || !body.cycle) return undefined
    const fields = { script: spec.scriptFields.filter(field => field.plannable), account: (spec.accountFields ?? []).filter(field => field.plannable) }
    const clock = spec.gameClock && typeof spec.gameClock !== 'function' ? spec.gameClock : defaultGameClock
    const result = sanitizePlanBody(fields, body, gameDay(clock))
    if (result.dropped.length) warnings.push(`${label}中以下设置无法转换，已忽略：${result.dropped.join('、')}`)
    return result.body
  } catch { return undefined }
}

/** The original MaaEnd essence plan reference (Info.AutoEssenceMode), which the host does not bind (see convertLegacyPlans). */
function essencePlanId(account: LegacyRecord) {
  return record(record(record(account.legacy).config).Info).AutoEssenceMode
}

function planRow(id: string, name: string, adapter: string, body: PlanBody): LegacyRecord {
  return { id, name: (body.name ?? name).slice(0, 60), ...(body.description ? { description: String(body.description).slice(0, 500) } : {}),
    adapter, cycle: body.cycle, base: body.base ?? {}, days: body.days ?? {}, dates: body.dates ?? {} }
}

/**
 * Original plan tables become MASuzuran plans of the adapter of the accounts that use them (docs/contracts/plans.md §2.9).
 * Plans that cannot be converted are dropped with a warning, and accounts lose the reference.
 */
function convertLegacyPlans(preview: MigrationPreview, adapters: Catalog | undefined, scriptAdapters: Map<unknown, string>) {
  const plans: LegacyRecord[] = []
  for (const row of preview.plans) {
    const name = String(row.name ?? row.id)
    const users = preview.accounts.filter(account => account.planId === row.id)
    // An essence plan of an original MaaEnd account is converted too, but only kept: a MASuzuran plan overrides the account's
    // sanity task as well, so binding it would change the days the original ran the account's own sanity settings.
    const essenceUsers = preview.accounts.filter(account => account.planId !== row.id && essencePlanId(account) === row.id)
    const adapter = [...users, ...essenceUsers].map(account => scriptAdapters.get(account.scriptId)).find(Boolean)
    const body = legacyPlan(adapter ? adapters?.get(adapter) : undefined, record(row.legacy), 'plan', `旧计划「${name}」`, preview.warnings)
    if (adapter && body) {
      plans.push(planRow(String(row.id), name, adapter, body))
      // Accounts of another adapter cannot use this plan.
      for (const account of users) if (scriptAdapters.get(account.scriptId) !== adapter) delete account.planId
      for (const account of essenceUsers) {
        preview.warnings.push(`账号「${String(account.name ?? account.id)}」的基质刷取计划表「${name}」已转换为计划但未绑定：MASuzuran 用理智任务的「当天改刷基质」安排基质刷取，请检查后手动绑定`)
      }
      continue
    }
    preview.warnings.push(`旧计划「${name}」无法转换，已忽略`)
    for (const account of users) delete account.planId
  }
  for (const account of preview.accounts) {
    const adapter = scriptAdapters.get(account.scriptId)
    const body = legacyPlan(adapter ? adapters?.get(adapter) : undefined, record(account.legacy), 'account',
      `账号「${String(account.name ?? account.id)}」的旧版按天设置`, preview.warnings)
    if (!adapter || !body) continue
    const id = randomUUID()
    plans.push(planRow(id, `${String(account.name ?? account.id)}（旧版按天设置）`, adapter, { ...body, name: undefined }))
    if (!account.planId) account.planId = id
  }
  preview.plans = plans
}

export function legacyDraft(row: unknown): LegacyDraft | undefined {
  const draft = record(record(record(row).legacy).draft)
  const values = draft.values
  if (!values || typeof values !== 'object' || Array.isArray(values)) return undefined
  return { ...(typeof draft.adapter === 'string' ? { adapter: draft.adapter } : {}), values: values as Input }
}

/**
 * Saves converted drafts through the normal editors so each adapter validates them. A row that fails validation,
 * for example because its program is missing on this host, keeps its draft as the starting values of its editor.
 */
export async function applyLegacyDrafts(preview: MigrationPreview, scripts: Saver) {
  const ready = new Set<unknown>()
  let converted = 0
  for (const script of preview.scripts) {
    const draft = legacyDraft(script)
    if (!draft?.adapter) continue
    try {
      await scripts.save({ ...draft.values, id: script.id, name: script.name, adapter: draft.adapter, enabled: false })
      ready.add(script.id)
      converted++
    } catch { /* The editor offers the draft. */ }
  }
  for (const account of preview.accounts) {
    const draft = legacyDraft(account)
    if (!draft || !ready.has(account.scriptId)) continue
    try {
      await scripts.saveAccount({ ...draft.values, id: account.id, scriptId: account.scriptId, name: account.name, enabled: false })
      converted++
    } catch { /* The editor offers the draft. */ }
  }
  return converted
}
