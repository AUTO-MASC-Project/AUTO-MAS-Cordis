/**
 * Blocks a plugin field editor can ask the console to draw through `context.render(spec)`.
 * The console renders them with its own components, so plugin editors match the rest of the console without bundling a UI library.
 */
import type { FieldOption, FieldScalar } from './api'

export type KitTask = { id: string; label: string; enabled: boolean; description?: string }
export type KitOption = string | FieldOption
/**
 * A field the console draws. select / multiselect may name a registered option `source`, queried with `sourceValues`
 * as OptionQuery.values (docs/contracts/options.md §2.7); `allowCustom` lets the user enter values outside the options.
 * `clearable` selects can be emptied (a single select then reports ''). A block with sourced fields gets 「刷新选项」.
 */
export type KitField = {
  key: string; label: string; kind: 'text' | 'number' | 'boolean' | 'select' | 'multiselect'
  options?: KitOption[]; min?: number; max?: number; maxLength?: number; hint?: string; placeholder?: string
  source?: string; sourceValues?: Record<string, unknown>; allowCustom?: boolean; clearable?: boolean
}
export type KitValue = FieldScalar | FieldScalar[] | undefined
export type KitBlock =
  | { type: 'task-list'; title?: string; description?: string; items: KitTask[]; onChange(items: KitTask[]): void }
  | { type: 'fields'; title?: string; description?: string; collapsed?: boolean; disabled?: boolean; fields: KitField[]
    values: Record<string, KitValue>; onChange(values: Record<string, unknown>, valid: boolean): void }
  | { type: 'notice'; text: string; tone?: 'info' | 'warning' | 'error' | 'success' }
  /** An action with `confirm` asks the user first; `onClick` is not called when they cancel. */
  | { type: 'actions'; items: { label: string; onClick(): void; disabled?: boolean; loading?: boolean; primary?: boolean; confirm?: string }[] }
export type KitSpec = { blocks: KitBlock[] }

export function isKitSpec(value: unknown): value is KitSpec {
  return !!value && typeof value === 'object' && Array.isArray((value as KitSpec).blocks)
}
