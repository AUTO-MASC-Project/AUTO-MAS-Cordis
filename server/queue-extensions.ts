import type { MasDatabase } from './database.ts'
import { checkFields, parseFields, type Field } from './fields.ts'
import { Schema } from './schema.ts'

/**
 * Fields that other plugins add to the queue editor. The host validates and stores the values but never interprets them.
 * Each plugin keeps its values in its own namespace, `queue.extensions[plugin][key]`, so keys only need to be unique
 * within one plugin. `section` is the heading the field is listed under.
 */
export type QueueExtensionField = Field & { kind?: 'text' | 'number' | 'boolean' | 'select' }

/** The values of one plugin, by field key. */
export type QueueExtensionValues = Record<string, string | number | boolean>

/** All stored extension values of a queue, by plugin. */
export type QueueExtensionsByPlugin = Record<string, QueueExtensionValues>

/** A field as the queue editor receives it: with the plugin whose namespace holds its value. */
export type QueueEditorField = QueueExtensionField & { plugin: string }

const kinds = new Set(['text', 'number', 'boolean', 'select'])
const pluginName = /^[\w.:-]{1,128}$/u
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export class QueueExtensions {
  private readonly registered = new Map<string, QueueExtensionField[]>()
  private readonly database?: MasDatabase

  /** With `database`, every queue write checks the values of registered plugins, not only the queue editor. */
  constructor(database?: MasDatabase) {
    this.database = database
  }

  /** Adds `plugin`'s fields; their values live in `queue.extensions[plugin]`. Returns a function that removes the fields again. */
  register(plugin: string, fields: QueueExtensionField[]): () => void {
    if (typeof plugin !== 'string' || !pluginName.test(plugin)) throw new Error('队列扩展的插件名称无效')
    if (this.registered.has(plugin)) throw new Error(`队列扩展已注册：${plugin}`)
    checkFields(fields)
    for (const field of fields) {
      if (!kinds.has(field.kind ?? 'text')) throw new Error(`队列扩展字段 ${field.key} 只能使用 text、number、boolean 或 select`)
    }
    const own = [...fields]
    // Values written by any path, a workflow for example, are checked like the editor checks them.
    const schema = Schema.transform(Schema.any(), (value: unknown) => {
      if (!isRecord(value)) throw new Error('扩展设置必须是对象')
      return parseFields(own, value)
    })
    const unextend = this.database ? extendQueues(this.database, plugin, schema) : () => {}
    this.registered.set(plugin, own)
    return () => {
      if (this.registered.get(plugin) !== own) return
      this.registered.delete(plugin)
      unextend()
    }
  }

  fields(): QueueEditorField[] {
    return [...this.registered].flatMap(([plugin, fields]) => fields.map(field => ({ ...field, plugin })))
  }

  /** Values for the editor, by plugin: stored ones where valid, otherwise the field default. Every registered plugin has an entry. */
  read(stored: QueueExtensionsByPlugin | undefined): QueueExtensionsByPlugin {
    const result: QueueExtensionsByPlugin = {}
    for (const [plugin, fields] of this.registered) {
      const own = isRecord(stored?.[plugin]) ? stored[plugin] : {}
      const values: QueueExtensionValues = {}
      for (const field of fields) {
        const value = own[field.key] ?? field.default
        if (value !== undefined) values[field.key] = value as string | number | boolean
      }
      result[plugin] = values
    }
    return result
  }

  /**
   * Validates submitted values, given by plugin (docs/contracts/ui.md §2.4). A plugin left out of the submission keeps its stored values.
   * Values of plugins that are not loaded stay as they were.
   */
  write(input: unknown, existing: QueueExtensionsByPlugin | undefined): QueueExtensionsByPlugin | undefined {
    const submitted = isRecord(input) ? input : {}
    const result: QueueExtensionsByPlugin = {}
    for (const [plugin, value] of Object.entries(existing ?? {})) if (!this.registered.has(plugin)) result[plugin] = value
    for (const [plugin, fields] of this.registered) {
      const given = isRecord(submitted[plugin]) ? submitted[plugin] : {}
      const stored = isRecord(existing?.[plugin]) ? existing[plugin] : {}
      const values: Record<string, unknown> = {}
      for (const field of fields) values[field.key] = Object.hasOwn(given, field.key) ? given[field.key] : stored[field.key]
      const parsed = parseFields(fields, values) as QueueExtensionValues
      if (Object.keys(parsed).length) result[plugin] = { ...parsed }
    }
    return Object.keys(result).length ? result : undefined
  }
}

/** Queue extension namespaces are named at run time, so they are not declared in `MasExtensions`. */
function extendQueues(database: MasDatabase, plugin: string, schema: Schema): () => void {
  const extend = database.extend as (collection: string, plugin: string, schema: Schema) => () => void
  return extend.call(database, 'queues', plugin, schema)
}
