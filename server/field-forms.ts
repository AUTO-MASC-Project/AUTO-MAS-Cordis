/**
 * Sub forms and lists a form source describes (docs/contracts/ui.md §2.6), for fields of the kinds `form` and `list`.
 * Shared by the server and the browser (`../server/field-forms`), so this module must not import node:*.
 */
import { checkFields, formIssues, visibleFields, type Field, type FieldIssue, type FieldKind } from './fields.ts'

export type FormNotice = { text: string; tone?: 'info' | 'success' | 'warning' | 'error' }
export type FormTask = { id: string; label: string; enabled: boolean; description?: string }
/** A button of a form. It submits the field's inputs, the form's scriptId / accountId, `input` and the values of `fields`. */
export type FormAction = {
  /** The action to run. What it returns as `message` is shown, then the form is read again. */
  id: string
  label: string
  input?: Record<string, unknown>
  /** Drawn beside the button. The button stays disabled until the required ones are filled in. */
  fields?: Field[]
  confirm?: string
  primary?: boolean
  disabled?: boolean
}
export type FormBlock =
  | { type: 'fields'; key: string; title?: string; description?: string; collapsed?: boolean
    fields: Field[]
    /** The current values. The value of the form only holds what differs from them. */
    values?: Record<string, unknown>
    /** Key of the switch that turns the whole block on; its state is shown beside the title. */
    status?: string
    /** For blocks shown above a template: `hint` marks changed fields, `reset` is the button that drops the block's changes. */
    overrides?: { hint: string; reset: string } }
  /** Tasks the user can reorder and switch. */
  | { type: 'tasks'; key: string; title?: string; description?: string; empty?: string; items: FormTask[] }
  | { type: 'notice' } & FormNotice
  | { type: 'actions'; items: FormAction[] }
/**
 * What a `form` field shows. The value of the field is JSON text with one entry per block that was changed:
 * `{ revision?, [block key]: { [field key]: value } | [{ id, enabled }] }`.
 */
export type FieldForm = {
  /** Sent back with the changes. When it differs after reading again, unsaved changes no longer fit and are dropped. */
  revision?: string
  /** Label of a button that reads the form again. */
  reload?: string
  blocks: FormBlock[]
}

/** A field of a list item. Unlike other fields it may combine `inherit` with `default`, which conditions then see. */
export type ListItemField = Field & {
  /** Where the value is stored inside the item's `options`. Defaults to the field's key. */
  path?: string[]
  /** text, multiselect: an empty value can be stored on purpose and differs from keeping the default. */
  allowEmpty?: boolean
}
export type ListItemType = {
  name: string
  label: string
  description?: string
  /** How many items one click on 「添加」 creates. */
  copies?: number
  fields?: ListItemField[]
}
export type ListItem = { name: string; enabled?: boolean; label?: string; options?: Record<string, unknown> }
/** What a `list` field shows. The value of the field is JSON text of a ListItem array. */
export type FieldList = {
  types: ListItemType[]
  notice?: FormNotice
  /** Most items the list may hold. */
  max?: number
  /** Items can be renamed up to this many characters. */
  rename?: number
  /** Items can be switched off one by one. */
  toggle?: boolean
  empty?: string
  /** Buttons shown while the list is empty that fill it with ready-made items. */
  fills?: { label: string; items: ListItem[] }[]
}

type Values = Record<string, unknown>
const nestedKinds: ReadonlySet<FieldKind> = new Set(['text', 'textarea', 'number', 'boolean', 'select', 'multiselect', 'color', 'json'])
/** The entry of a form value that carries the revision, so no block can use it as its key. */
const revisionEntry = 'revision'

export function isRecord(value: unknown): value is Values {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parse(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return undefined }
}

function same(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right)
}

function without(values: Values, key: string): Values {
  return Object.fromEntries(Object.entries(values).filter(([name]) => name !== key))
}

function checkNested(name: string, fields: readonly Field[], list = false) {
  for (const field of fields) {
    const kind = field.kind ?? 'text'
    if (!nestedKinds.has(kind) && !(list && kind === 'password')) throw new Error(`表单源 ${name} 的字段 ${field.key} 不能使用种类 ${kind}`)
    if (field.actions) throw new Error(`表单源 ${name} 的字段 ${field.key} 不能使用 actions`)
  }
  checkFields(fields)
}

/** Checks what a form source returned and throws on the first mistake of its plugin. */
export function checkFieldForm(name: string, form: FieldForm): FieldForm {
  if (!isRecord(form) || !Array.isArray(form.blocks)) throw new Error(`表单源 ${name} 没有返回表单`)
  const keys = new Set<string>([revisionEntry])
  for (const block of form.blocks) {
    if (block.type === 'actions') {
      for (const action of block.items) if (action.fields) checkNested(name, action.fields)
      continue
    }
    if (block.type === 'notice') continue
    if (typeof block.key !== 'string' || !block.key || keys.has(block.key)) throw new Error(`表单源 ${name} 的分组键名无效或重复：${String(block.key)}`)
    keys.add(block.key)
    if (block.type === 'fields') checkNested(name, block.fields)
    else if (new Set(block.items.map(item => item.id)).size !== block.items.length) throw new Error(`表单源 ${name} 的任务 ID 重复`)
  }
  return form
}

/** Checks what a list source returned and throws on the first mistake of its plugin. */
export function checkFieldList(name: string, list: FieldList): FieldList {
  if (!isRecord(list) || !Array.isArray(list.types)) throw new Error(`表单源 ${name} 没有返回列表`)
  if (new Set(list.types.map(type => type.name)).size !== list.types.length) throw new Error(`表单源 ${name} 的列表项类型重复`)
  for (const type of list.types) {
    const fields = type.fields ?? []
    for (const field of fields) {
      if (field.allowEmpty && !['text', 'multiselect'].includes(field.kind ?? 'text')) throw new Error(`表单源 ${name} 的字段 ${field.key} 不能使用 allowEmpty`)
      if (field.path && (!field.path.length || field.path.some(part => typeof part !== 'string' || !part))) throw new Error(`表单源 ${name} 的字段 ${field.key} 的 path 无效`)
    }
    checkNested(name, fields.map(({ path: _path, allowEmpty: _allowEmpty, default: preset, ...field }) =>
      preset === undefined || field.inherit !== undefined ? field : { ...field, default: preset }), true)
  }
  return list
}

/** The changes a form value holds, without its revision. */
export function formChanges(value: unknown): Values {
  const parsed = parse(value)
  return isRecord(parsed) ? without(parsed, revisionEntry) : {}
}

/** The revision a form value was made for, or undefined when it does not depend on one. */
export function changesRevision(value: unknown): string | undefined {
  const parsed = parse(value)
  return isRecord(parsed) && typeof parsed[revisionEntry] === 'string' ? parsed[revisionEntry] : undefined
}

/** The text a form field stores for `changes`: '' while nothing was ever changed, '{}' once stored changes are all taken back. */
export function formText(changes: Values, revision: string | undefined, stored: unknown): string {
  if (!Object.keys(changes).length) return Object.keys(formChanges(stored)).length ? '{}' : ''
  return JSON.stringify(revision === undefined ? changes : { [revisionEntry]: revision, ...changes })
}

type FieldsBlock = Extract<FormBlock, { type: 'fields' }>
type TasksBlock = Extract<FormBlock, { type: 'tasks' }>

/** The changes of one block of fields. */
export function blockChanges(changes: Values, key: string): Values {
  const entry = changes[key]
  return isRecord(entry) ? entry : {}
}

/** What a block of fields shows: its current values with the changes on top. */
export function blockValues(block: FieldsBlock, changes: Values): Values {
  return { ...block.values, ...blockChanges(changes, block.key) }
}

/** `changes` after one field of a block was set. Undefined, or the current value unless it is stored, takes the change back. */
export function changeField(changes: Values, block: FieldsBlock, key: string, value: unknown, stored: unknown): Values {
  const entry = blockChanges(changes, block.key)
  const kept = Object.hasOwn(blockChanges(formChanges(stored), block.key), key)
  const next = value === undefined || value === null || (!kept && same(value, block.values?.[key])) ? without(entry, key) : { ...entry, [key]: value }
  return Object.keys(next).length ? { ...changes, [block.key]: next } : without(changes, block.key)
}

/** The tasks of a block in their changed order. Tasks the change does not know stay at the end. */
export function blockTasks(block: TasksBlock, changes: Values): FormTask[] {
  const entry = changes[block.key]
  if (!Array.isArray(entry)) return block.items
  const known = new Map(block.items.map(item => [item.id, item]))
  const listed = entry.flatMap(item => {
    const task = isRecord(item) && typeof item.id === 'string' ? known.get(item.id) : undefined
    if (!task) return []
    known.delete(task.id)
    return [{ ...task, enabled: (item as Values).enabled === true }]
  })
  return [...listed, ...known.values()]
}

/** `changes` after the tasks of a block were reordered or switched. */
export function changeTasks(changes: Values, block: TasksBlock, tasks: readonly FormTask[], stored: unknown): Values {
  const plain = (items: readonly FormTask[]) => items.map(({ id, enabled }) => ({ id, enabled }))
  if (same(plain(tasks), plain(block.items)) && !Object.hasOwn(formChanges(stored), block.key)) return without(changes, block.key)
  return { ...changes, [block.key]: plain(tasks) }
}

/** Issues of the changed fields of a block. Values the script already holds are not judged. */
export function blockIssues(block: FieldsBlock, changes: Values): FieldIssue[] {
  const changed = blockChanges(changes, block.key)
  return formIssues(block.fields, blockValues(block, changes)).filter(issue => Object.hasOwn(changed, issue.key))
}

/** The items a list value holds, or undefined when it is not a list. */
export function listItems(value: unknown): ListItem[] | undefined {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) return []
  const parsed = parse(value)
  if (!Array.isArray(parsed) || parsed.some(item => !isRecord(item) || typeof item.name !== 'string')) return
  return parsed as ListItem[]
}

/** The text a list field stores. */
export function listText(items: readonly ListItem[]): string {
  return items.length ? JSON.stringify(items) : ''
}

const pathOf = (field: ListItemField) => field.path ?? [field.key]

/** The value of one field of an item, or undefined when the item keeps the default. */
export function itemValue(item: ListItem, field: ListItemField): unknown {
  let value: unknown = item.options
  for (const part of pathOf(field)) {
    if (!isRecord(value) || !Object.hasOwn(value, part)) return
    value = value[part]
  }
  return value
}

/** An item with one field set; undefined removes the value and the records it leaves empty. */
export function setItemValue(item: ListItem, field: ListItemField, value: unknown): ListItem {
  const write = (source: unknown, [part, ...rest]: string[]): Values | undefined => {
    const values = isRecord(source) ? source : {}
    const next = rest.length ? write(values[part], rest) : value
    const result = next === undefined ? without(values, part) : { ...values, [part]: next }
    return Object.keys(result).length ? result : undefined
  }
  const { options, ...rest } = item
  const next = write(options, pathOf(field))
  return next ? { ...rest, options: next } : rest
}

/** The fields an item shows. A value stored empty on purpose counts as empty for conditions, not as the default. */
export function itemFields(type: ListItemType, item: ListItem): ListItemField[] {
  const fields = type.fields ?? []
  const values = Object.fromEntries(fields.map(field => [field.key, itemValue(item, field)]))
  const shown = new Set(visibleFields(fields.map(field => field.allowEmpty && values[field.key] !== undefined ? { ...field, default: undefined } : field), values)
    .map(field => field.key))
  return fields.filter(field => shown.has(field.key))
}

/** Names in an item's `options` that none of its visible fields uses, e.g. options a project no longer has. */
export function unusedOptions(type: ListItemType, item: ListItem): string[] {
  const used = new Set(itemFields(type, item).map(field => pathOf(field)[0]))
  return Object.keys(item.options ?? {}).filter(name => !used.has(name))
}

/** Issues of the fields an item shows. */
export function itemIssues(type: ListItemType, item: ListItem): FieldIssue[] {
  const fields = itemFields(type, item)
  return formIssues(fields.map(({ visibleWhen: _visibleWhen, ...field }) => field), Object.fromEntries(fields.map(field => [field.key, itemValue(item, field)])))
}
