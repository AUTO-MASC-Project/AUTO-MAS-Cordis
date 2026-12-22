import { adminLevel, operatorLevel, type AccessLevel } from './access-policy.ts'
import { fieldAccess, type Field } from './fields.ts'
import { slotEmpty, type Plan, type PlanService, type PlanSlot } from './plans.ts'
import type { Input } from './ui.ts'

/**
 * Plans by level (docs/contracts/plans.md §2.11): the owner of an account edits the account settings of the one plan that
 * belongs to it. What a caller cannot change is neither sent to them nor lost when they save.
 */

const parts = ['script', 'account'] as const

function record(value: unknown): value is Input {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Plannable fields with explicit levels, limited to what a caller of `level` may change. */
export function planFields(plans: PlanService, adapter: string, level: AccessLevel): { script: Field[]; account: Field[] } {
  const { script, account } = plans.fields(adapter)
  const editable = (fields: Field[]) => fields.filter(field => fieldAccess(field, level) === 'edit')
  return { script: level < operatorLevel ? [] : editable(script), account: editable(account) }
}

/** Whether a plan of its own would offer the owner of an account anything. */
export function ownPlanAvailable(plans: PlanService, adapter: string, level: AccessLevel) {
  return planFields(plans, adapter, level).account.length > 0
}

type SlotMap = (slot: PlanSlot | undefined, group: 'base' | 'days' | 'dates', key: string) => PlanSlot | undefined

function mapSlots(plan: Pick<Plan, 'base' | 'days' | 'dates'>, change: SlotMap) {
  const each = (group: 'days' | 'dates') => Object.fromEntries(Object.entries(plan[group] ?? {}).flatMap(([key, slot]) => {
    const result = change(slot, group, key)
    return result ? [[key, result]] : []
  }))
  return { base: change(plan.base, 'base', '') ?? {}, days: each('days'), dates: each('dates') }
}

function keysOf(fields: { script: Field[]; account: Field[] }) {
  return { script: new Set(fields.script.map(field => field.key)), account: new Set(fields.account.map(field => field.key)) }
}

/** The plan as a caller of `level` gets it: without the settings above their level. */
export function planForLevel(plans: PlanService, plan: Plan, level: AccessLevel): Plan {
  if (level >= adminLevel) return plan
  const keys = keysOf(planFields(plans, plan.adapter, level))
  const { referenceScriptId, ...rest } = plan
  return { ...rest, ...level >= operatorLevel && referenceScriptId ? { referenceScriptId } : {}, ...mapSlots(plan, slot => {
    if (!slot) return
    const result: PlanSlot = { ...slot }
    for (const part of parts) {
      delete result[part]
      const values = Object.fromEntries(Object.entries(slot[part] ?? {}).filter(([key]) => keys[part].has(key)))
      if (Object.keys(values).length) result[part] = values
    }
    return slotEmpty(result) ? undefined : result
  }) }
}

/** The plan to save when a caller of `level` submits one: settings above their level keep the stored values. */
export function mergePlan(plans: PlanService, input: Input, existing: Plan | undefined, adapter: string, level: AccessLevel): Input {
  if (level >= adminLevel) return input
  const keys = keysOf(planFields(plans, adapter, level))
  const all = plans.fields(adapter)
  const merge = (submitted: unknown, stored: PlanSlot | undefined): unknown => {
    if (submitted !== undefined && submitted !== null && !record(submitted)) return submitted
    const result: Input = { ...submitted }
    for (const part of parts) {
      const values = submitted?.[part]
      if (values !== undefined && values !== null && !record(values)) return submitted
      for (const key of Object.keys(values ?? {})) {
        if (keys[part].has(key)) continue
        const label = all[part].find(field => field.key === key)?.label ?? key
        throw new Error(`没有权限在计划中设置「${label}」`)
      }
      const kept = Object.entries(stored?.[part] ?? {}).filter(([key]) => !keys[part].has(key))
      if (kept.length) result[part] = { ...values, ...Object.fromEntries(kept) }
    }
    return result
  }
  const group = (name: 'days' | 'dates') => {
    const submitted = input[name]
    if (submitted !== undefined && submitted !== null && !record(submitted)) return submitted
    const stored = existing?.[name] ?? {}
    return Object.fromEntries([...new Set([...Object.keys(submitted ?? {}), ...Object.keys(stored)])]
      .map(key => [key, merge(submitted?.[key], stored[key])]))
  }
  return { ...input, ...level < operatorLevel ? { referenceScriptId: existing?.referenceScriptId } : {},
    base: merge(input.base, existing?.base), days: group('days'), dates: group('dates') }
}
