import { checkFields, parseFields, type Field } from './fields.ts'

/**
 * Fields that other plugins add to the queue editor. The host validates and stores the values but never interprets them.
 * Keys are unique across plugins, so prefix them with the plugin name. `section` is the heading the field is listed under.
 */
export type QueueExtensionField = Field & { kind?: 'text' | 'number' | 'boolean' | 'select' }

export type QueueExtensionValues = Record<string, string | number | boolean>

const kinds = new Set(['text', 'number', 'boolean', 'select'])

export class QueueExtensions {
  private readonly registered = new Map<string, QueueExtensionField>()

  /** Returns a function that removes the fields again. */
  register(fields: QueueExtensionField[]): () => void {
    checkFields(fields)
    for (const field of fields) {
      if (!kinds.has(field.kind ?? 'text')) throw new Error(`队列扩展字段 ${field.key} 只能使用 text、number、boolean 或 select`)
      if (this.registered.has(field.key)) throw new Error(`队列扩展字段重复：${field.key}`)
    }
    for (const field of fields) this.registered.set(field.key, field)
    return () => { for (const field of fields) if (this.registered.get(field.key) === field) this.registered.delete(field.key) }
  }

  fields(): QueueExtensionField[] { return [...this.registered.values()] }

  /** Values for the editor: stored ones where valid, otherwise the field default. */
  read(stored: QueueExtensionValues | undefined): QueueExtensionValues {
    const result: QueueExtensionValues = {}
    for (const field of this.registered.values()) {
      const value = stored?.[field.key] ?? field.default
      if (value !== undefined) result[field.key] = value as string | number | boolean
    }
    return result
  }

  /** Validates submitted values (docs/contracts/ui.md §2.4). Values of fields whose plugin is not loaded stay as they were. */
  write(input: unknown, existing: QueueExtensionValues | undefined): QueueExtensionValues | undefined {
    const submitted = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {}
    const result: QueueExtensionValues = {}
    for (const [key, value] of Object.entries(existing ?? {})) if (!this.registered.has(key)) result[key] = value
    const values: Record<string, unknown> = {}
    for (const key of this.registered.keys()) {
      values[key] = Object.hasOwn(submitted, key) ? submitted[key] : existing?.[key]
    }
    Object.assign(result, parseFields(this.fields(), values))
    return Object.keys(result).length ? result : undefined
  }
}
