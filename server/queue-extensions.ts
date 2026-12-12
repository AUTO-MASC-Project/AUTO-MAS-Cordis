/** Fields that other plugins add to the queue editor. The host stores the values and never interprets them. */
export type QueueExtensionField = {
  /** Unique across plugins. Prefix it with the plugin name. */
  key: string
  label: string
  kind?: 'text' | 'number' | 'boolean' | 'select'
  options?: Array<{ label: string; value: string }>
  default?: string | number | boolean
  hint?: string
  min?: number
  max?: number
  /** Heading the field is listed under. Fields without one share a general section. */
  group?: string
  /** Show the field only while another extension field holds this value. */
  visibleWhen?: { key: string; equals: string | number | boolean }
}

export type QueueExtensionValues = Record<string, string | number | boolean>

export class QueueExtensions {
  private readonly registered = new Map<string, QueueExtensionField>()

  /** Returns a function that removes the fields again. */
  register(fields: QueueExtensionField[]): () => void {
    for (const field of fields) {
      if (!field.key || this.registered.has(field.key)) throw new Error(`队列扩展字段重复或无效：${field.key}`)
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
      if (value !== undefined) result[field.key] = value
    }
    return result
  }

  /** Validates submitted values. Values of fields whose plugin is not loaded stay as they were. */
  write(input: unknown, existing: QueueExtensionValues | undefined): QueueExtensionValues | undefined {
    const submitted = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined
    const result: QueueExtensionValues = {}
    for (const [key, value] of Object.entries(existing ?? {})) if (!this.registered.has(key)) result[key] = value
    for (const field of this.registered.values()) {
      const value = submitted && field.key in submitted ? submitted[field.key] : existing?.[field.key]
      if (value === undefined || value === null || value === '') continue
      result[field.key] = this.check(field, value)
    }
    return Object.keys(result).length ? result : undefined
  }

  private check(field: QueueExtensionField, value: unknown): string | number | boolean {
    const kind = field.kind ?? 'text'
    if (kind === 'boolean') {
      if (typeof value !== 'boolean') throw new Error(`${field.label}必须是开关`)
      return value
    }
    if (kind === 'number') {
      const number = Number(value)
      if (!Number.isFinite(number) || (field.min !== undefined && number < field.min) || (field.max !== undefined && number > field.max)) {
        throw new Error(`${field.label}必须是${field.min ?? '任意'}到${field.max ?? '任意'}之间的数字`)
      }
      return number
    }
    if (typeof value !== 'string' || value.length > 2000) throw new Error(`${field.label}必须是不超过 2000 字的文本`)
    if (kind === 'select' && !field.options?.some(option => option.value === value)) throw new Error(`${field.label}的选项无效`)
    return value
  }
}
