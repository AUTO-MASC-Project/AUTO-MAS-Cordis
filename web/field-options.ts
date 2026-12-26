/**
 * Option sources in the console (docs/contracts/options.md §2.7): per-field results and loading state, the options a
 * select shows (static options first, groups, values that are no longer offered) and the hints below the field.
 * Used by WidgetSection.vue and the declared sub forms.
 */
import { onBeforeUnmount, reactive } from 'vue'
import { errorMessage, options as queryOptions } from './api'
import type { FieldOption, FieldScalar, FieldValue, OptionResult } from './api'
import { mergeOptions } from '../server/fields'
import { consoleLocale, tr, trf } from './locale'

/** A form value as the field controls exchange it. */
export type FormValue = FieldValue | FieldValue[] | null | undefined

/** What the shared select needs to know about a field. */
export type OptionField = { label: string; kind?: string; options?: FieldOption[]; source?: string; allowCustom?: boolean }
export type DisplayOption = FieldOption & { missing?: boolean }
export type OptionGroup = { label?: string; options: DisplayOption[] }

function isScalar(value: unknown): value is FieldScalar {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

/** The scalar values a select or multiselect currently holds. */
export function currentValues(value: unknown): FieldScalar[] {
  if (Array.isArray(value)) return value.filter(isScalar)
  return isScalar(value) && value !== '' ? [value] : []
}

/** Per-field option source results. A field is queried again only when its own source and inputs change. */
export function useOptionSources() {
  const results = reactive<Record<string, OptionResult | undefined>>({})
  const loading = reactive<Record<string, boolean>>({})
  const signatures = new Map<string, string>()
  const controllers = new Map<string, AbortController>()

  /** Queries `source` for `key` unless the same source and values were already queried; `force` queries anyway. */
  function load(key: string, source: string, values: Record<string, unknown>, selected: FieldScalar[],
    options: { refresh?: boolean; force?: boolean } = {}) {
    const signature = JSON.stringify([source, values])
    if (!options.refresh && !options.force && signatures.get(key) === signature) return Promise.resolve()
    signatures.set(key, signature)
    controllers.get(key)?.abort()
    const controller = new AbortController()
    controllers.set(key, controller)
    loading[key] = true
    return queryOptions(source, { values, selected, ...options.refresh ? { refresh: true } : {} }, controller.signal).then(result => {
      if (!controller.signal.aborted) results[key] = result
    }).catch(error => {
      if (!controller.signal.aborted) results[key] = { applicable: true, state: 'failed', options: [], message: errorMessage(error) }
    }).finally(() => {
      if (controllers.get(key) !== controller) return
      controllers.delete(key)
      loading[key] = false
    })
  }

  /** Drops what is known about `key`, e.g. after the field it depends on changed. */
  function forget(key: string) {
    controllers.get(key)?.abort()
    controllers.delete(key)
    signatures.delete(key)
    delete results[key]
    loading[key] = false
  }

  onBeforeUnmount(() => {
    for (const controller of controllers.values()) controller.abort()
    controllers.clear()
  })

  return { results, loading, load, forget }
}

/** Options shown for a field: static options first, then the source's, then current values that are no longer offered. */
export function displayOptions(field: OptionField, result: OptionResult | undefined, value: unknown): DisplayOption[] {
  const listed: DisplayOption[] = mergeOptions(field, result?.options)
  for (const current of currentValues(value)) {
    if (listed.some(option => option.value === current)) continue
    listed.push(field.allowCustom ? { label: String(current), value: current }
      : { label: trf('{value}（当前选项中没有）', { value: String(current) }), value: current, missing: true })
  }
  return listed
}

/** A text of an option in the console language: the script's own translation, otherwise the Chinese text through the console's table. */
export function optionText(option: FieldOption, key: 'label' | 'group' | 'description'): string {
  return option.translations?.[consoleLocale.value]?.[key] ?? tr(option[key] ?? '')
}

/** Options grouped by `group`, groups in the order they first appear; the group's label is in the console language. */
export function optionGroups(options: DisplayOption[]): OptionGroup[] {
  const groups = new Map<string, OptionGroup>()
  for (const option of options) {
    const label = option.group ?? ''
    if (!groups.has(label)) groups.set(label, { label: option.group && optionText(option, 'group'), options: [] })
    groups.get(label)!.options.push(option)
  }
  return [...groups.values()]
}

/** Searchable when there are more than 10 options or custom values are allowed. */
export function searchable(field: OptionField, options: DisplayOption[]) {
  return field.allowCustom === true || options.length > 10
}

/**
 * Hints shown below a sourced field. `stored` is the saved value: only it is kept on save when no longer offered, other
 * values outside the options are refused by the save check (docs/contracts/options.md §2.8).
 */
export function optionHints(field: OptionField, result: OptionResult | undefined, value: unknown, stored?: unknown): string[] {
  if (!field.source || !result) return []
  const hints: string[] = []
  if (result.state === 'stale') {
    const time = result.resolvedAt ? new Date(result.resolvedAt) : undefined
    const read = time && !Number.isNaN(time.getTime()) ? trf('（{time} 读取）', { time: time.toLocaleString('zh-CN', { hour12: false }) }) : ''
    hints.push(trf('选项可能不是最新：{message}', { message: result.message ?? trf('未知原因', {}) }) + read)
  }
  if (result.state === 'failed') hints.push(trf('无法读取选项：{message}', { message: result.message ?? trf('未知错误', {}) }))
  else if (!field.allowCustom) {
    const offered = mergeOptions(field, result.options)
    const saved = currentValues(stored)
    for (const current of currentValues(value)) {
      if (offered.some(option => option.value === current)) continue
      hints.push(trf(saved.includes(current) ? '已保存的「{value}」不在当前选项中，保存时会保留。' : '「{value}」不在当前选项中，请重新选择。',
        { value: String(current) }))
    }
  }
  return hints
}
