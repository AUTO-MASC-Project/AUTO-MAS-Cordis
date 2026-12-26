/**
 * Declarative fields (docs/contracts/ui.md): the field model, kind rules, visibility conditions and validation.
 * Shared by the server (`./fields.ts`) and the browser (`../server/fields`), so this module must not import node:*.
 */
import { adminLevel, defaultLevel, isLevel, operatorLevel, type AccessLevel } from './access-policy.ts'
import type { SchemaNode } from './schema.ts'

export type FieldScalar = string | number | boolean

/**
 * Field kinds built into the host. Plugins cannot add kinds. `form` and `list` draw what the form source named in `form`
 * describes (docs/contracts/ui.md §2.6); their values are JSON text of an object and of an array.
 */
export type FieldKind =
  | 'text' | 'textarea' | 'password' | 'number' | 'boolean'
  | 'select' | 'multiselect' | 'hostpath' | 'color'
  | 'file' | 'archive' | 'upload' | 'json-object' | 'json'
  | 'form' | 'list'

/** Static options and the options an option source returns share this type (docs/contracts/options.md §2.2). */
export type FieldOption = {
  label: string
  value: FieldScalar
  /** Options of a group are listed together under the group name; groups keep the order they first appear in. */
  group?: string
  /** One line shown below the option, e.g. "二四六日开放". */
  description?: string
  /** Shown but cannot be newly chosen; a stored value may stay (docs/contracts/options.md §2.8). */
  disabled?: boolean
  /** Texts for other console languages by locale, e.g. `en`. `label`, `group` and `description` are always Simplified Chinese. */
  translations?: Record<string, OptionText>
}

export type OptionText = { label?: string; group?: string; description?: string }

/** What the console submits when it queries an option source. */
export type OptionQuery = {
  /** Current values of the field's sourceBy and sourceInputs, plus the form's scriptId / accountId. */
  values?: Record<string, unknown>
  /** The field's current value; only handed to sources with `cache: false`, to explain stored values that are gone. */
  selected?: FieldScalar[]
  /** Manual refresh: skip the cache and the cloud TTL. */
  refresh?: boolean
}

/** The result of every option source. */
export type OptionResult = {
  /** false: the field does not apply to the current inputs and is hidden. */
  applicable: boolean
  /** fresh: just read or cached and still valid; stale: last good result, built-in fallback or partial data; failed: nothing. */
  state: 'fresh' | 'stale' | 'failed'
  options: FieldOption[]
  /** Only from sources with `output: 'schema'`: the json-object sub form. */
  schema?: SchemaNode
  /** Why the result is stale or failed (Chinese). */
  message?: string
  /** When the data was read (ISO). */
  resolvedAt?: string
}

/** What a caller may do with a field, see `fieldAccess`. */
export type FieldAccess = 'hidden' | 'readonly' | 'edit'

export type FieldCondition =
  | { key: string; equals: FieldScalar }
  | { key: string; in: readonly FieldScalar[] }
  | { not: FieldCondition }
  | { and: readonly FieldCondition[] }
  | { or: readonly FieldCondition[] }

export type FieldAction = { id: string; label: string; confirm?: string }

/**
 * The properties that only some kinds have, and the kinds that have them. Both the types below and `checkFields` follow
 * this table, so a property on the wrong kind is a type error in TypeScript and refused at registration otherwise.
 */
const kindProperties = {
  text: ['maxLength', 'pattern', 'patternHint'],
  textarea: ['maxLength', 'pattern', 'patternHint'],
  password: ['maxLength', 'pattern', 'patternHint', 'saved', 'reveal'],
  number: ['min', 'max', 'step'],
  boolean: [],
  select: ['options', 'allowCustom', 'source'],
  multiselect: ['options', 'ordered', 'allowCustom', 'source'],
  hostpath: ['maxLength', 'directory'],
  color: [],
  file: ['accept', 'maxBytes'],
  archive: ['accept', 'maxBytes'],
  upload: ['upload', 'accept', 'maxBytes'],
  'json-object': ['source'],
  json: [],
  form: ['form', 'maxLength'],
  list: ['form', 'maxLength'],
} as const satisfies Record<FieldKind, readonly (keyof KindProperties)[]>

type KindProperties = {
  /** number */
  min: number; max: number; step: number
  /** text, textarea, password, hostpath, form, list */
  maxLength: number
  /** text, textarea, password: regular expression source matched against the whole value with the 'u' flag. */
  pattern: string
  /** Shown when the value does not match `pattern`, e.g. "形如 127.0.0.1:16384". */
  patternHint: string
  /** select, multiselect */
  options: FieldOption[]
  /** multiselect: false hides the buttons that reorder the chosen values. */
  ordered: boolean
  /**
   * select / multiselect: searchable, and values outside the options may be entered (e.g. MAA stage codes).
   * New values only get the kind check, not the membership check.
   */
  allowCustom: boolean
  /** select, multiselect, json-object: a registered option source (docs/contracts/options.md). */
  source: string
  /** form, list: name of the form source registered with `ui.formSource`. `sourceBy` / `sourceInputs` hand it values of this form. */
  form: string
  /** hostpath */
  directory: boolean
  /** upload: the route that takes the file. */
  upload: string
  /** upload, file, archive */
  accept: string; maxBytes: number
  /** Filled in by the host, do not declare: set on a password field that already holds a sealed value: the form shows it as saved and offers to clear it. */
  saved: boolean
  /**
   * password: where level 4 and above can read the saved value again (docs/contracts/credentials.md §2.5). The host fills it
   * in for the fields it seals; a plugin that seals a value itself sets it together with `saved`, see `ui.secretSource`.
   */
  reveal: { source: string; input?: Record<string, unknown> }
}

/** What fields of every kind have. */
type FieldBase = {
  key: string
  label: string
  /**
   * Buttons below the field. Each runs the action `id` with the field's sourceBy / sourceInputs values and the form's
   * scriptId / accountId, shows the `message` it returns and reads the field's options again. The value is left alone.
   */
  actions?: FieldAction[]
  /** Keys of the form whose values go to the field's option source, form source or actions. The field is hidden while `sourceBy` is empty. */
  sourceBy?: string; sourceInputs?: string[]
  required?: boolean
  default?: unknown
  /**
   * Override field (docs/contracts/isolation.md §7.2): left empty it keeps the script's own setting. The text is shown
   * while empty, e.g. '沿用 MAA'. Cannot be combined with `default` or `required`. A boolean becomes a three-way choice
   * (this text / 开启 / 关闭) where the first stores nothing; text, number, select and multiselect show it as a placeholder
   * and can be cleared.
   */
  inherit?: string
  hint?: string
  /** Groups the field under a titled section of its form. Fields without a section stay at the top of the form. */
  section?: string
  visibleWhen?: FieldCondition
  /** Can be overridden per day in a plan (docs/contracts/plans.md). Secrets and file payloads cannot. */
  plannable?: boolean
  /**
   * Lowest level that may change the field (docs/contracts/access.md). Falls back to the level of its section, then to 4
   * for adapter fields and to the level of the form's action for page forms.
   */
  level?: AccessLevel
  /** Lowest level that may see the field without changing it. Defaults to `level`: who cannot change it does not see it. */
  readLevel?: AccessLevel
  /** Set by the host when the caller may only look at the field; do not declare. */
  readonly?: boolean
}

type PropertyOf<K extends FieldKind> = typeof kindProperties[K][number]
/** Properties a kind cannot do without. */
type RequiredOf<K extends FieldKind> = K extends 'form' | 'list' ? 'form' : K extends 'upload' ? 'upload' : never

/** A field of one kind. Properties of other kinds are typed as absent, so they can be read but not declared. */
export type FieldOf<K extends FieldKind> = K extends FieldKind ? FieldBase
  /** Shape of the value and the default control. Defaults to 'text'. */
  & (K extends 'text' ? { kind?: K } : { kind: K })
  & { [P in RequiredOf<K>]: KindProperties[P] }
  & { [P in Exclude<PropertyOf<K>, RequiredOf<K>>]?: KindProperties[P] }
  & { [P in Exclude<keyof KindProperties, PropertyOf<K>>]?: undefined }
  : never

/** A declared field, told apart by `kind`. */
export type Field = FieldOf<FieldKind>

type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
/** Everything of a field but its key and label, for helpers such as `(key, label, extra: FieldExtra = {}): Field => ({ key, label, ...extra })`. */
export type FieldExtra = Without<Field, 'key' | 'label'>

/** What the rules below need to know about a form section. */
type SectionLevel = { title: string; level?: AccessLevel }

export type FieldIssue = { key: string; message: string }

type KindRule = {
  /** Takes a whole row in forms. */
  wide?: boolean
  /** Checks a non-empty value. Returns a Chinese message, or undefined when valid. */
  check(value: unknown, field: Field): string | undefined
  /** Turns a valid value into its stored shape. Values are stored as they are without it. */
  normalize?(value: unknown): unknown
}

const defaultMaxBytes = 8 * 1024 * 1024
const formKinds = new Set<FieldKind>(['form', 'list'])
// Secrets and file payloads cannot be scheduled per day (docs/contracts/plans.md §2.3).
const unplannableKinds = new Set<FieldKind>(['password', 'file', 'archive', 'upload'])
const restricted = new Set(Object.values(kindProperties).flat())

function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** A password value the host already sealed (docs/contracts/credentials.md). */
function sealed(value: unknown) {
  return record(value) && Object.hasOwn(value, '$sealed')
}

function isEmpty(value: unknown) {
  return value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length)
}

/** What an empty field stands for: its default, or off for a switch. An override switch left empty has no value of its own. */
export function emptyValue(field: Pick<Field, 'kind' | 'default' | 'inherit'>): unknown {
  return field.default ?? (field.kind === 'boolean' && field.inherit === undefined ? false : undefined)
}

function isScalar(value: unknown): value is FieldScalar {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean'
}

function compile(pattern: string) {
  return new RegExp(`^(?:${pattern})$`, 'u')
}

function mib(bytes: number) {
  return Math.round(bytes / 1024 / 1024 * 100) / 100
}

function textIssue(field: Field, text: string) {
  if (field.maxLength !== undefined && text.length > field.maxLength) return `${field.label}不能超过 ${field.maxLength} 个字符`
  if (field.pattern !== undefined && !compile(field.pattern).test(text)) {
    return field.patternHint ? `${field.label}格式不正确：${field.patternHint}` : `${field.label}格式不正确`
  }
}

function textCheck(value: unknown, field: Field) {
  if (typeof value !== 'string') return `${field.label}需要文本`
  return textIssue(field, value)
}

function optionIssue(field: Field, value: FieldScalar) {
  // Sourced values are checked against the source by UiRegistry.checkSourcedValues; custom values only get the kind check.
  if (field.source || field.allowCustom || !field.options) return
  if (!field.options.some(option => option.value === value)) return `${field.label}的选项无效：${String(value)}`
}

/**
 * The options a field offers: its static options first, always valid, then the source's options whose values are not
 * already listed (docs/contracts/options.md §2.2).
 */
export function mergeOptions(field: Pick<Field, 'options'>, sourced: readonly FieldOption[] = []): FieldOption[] {
  const statics = field.options ?? []
  const known = new Set(statics.map(option => `${typeof option.value}:${String(option.value)}`))
  return [...statics, ...sourced.filter(option => !known.has(`${typeof option.value}:${String(option.value)}`))]
}

/** The scalar values of a select or multiselect value, or undefined when its shape is wrong (left to the kind check). */
export function selectedValues(field: Field, value: unknown): FieldScalar[] | undefined {
  if (isEmpty(value)) return []
  if ((field.kind ?? 'text') === 'multiselect') {
    const list = textList(value)
    return Array.isArray(list) && list.every(isScalar) ? list : undefined
  }
  return isScalar(value) ? [value] : undefined
}

/** Comma or newline separated text, or JSON array text, as a list of strings. Other values are returned unchanged. */
function textList(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const text = value.trim()
  if (text.startsWith('[')) {
    try { return JSON.parse(text) } catch { return value }
  }
  return text.split(/[\n,]+/u).map(item => item.trim()).filter(Boolean)
}

function parseJson(text: string): { value: unknown } | undefined {
  try { return { value: JSON.parse(text) } } catch { return undefined }
}

function serializable(value: unknown) {
  try { return JSON.stringify(value) !== undefined } catch { return false }
}

/** JSON text, or the value itself, of the shape a `form` or `list` field stores. */
function describedIssue(field: Field, value: unknown, valid: (value: unknown) => boolean) {
  const parsed = typeof value === 'string' ? parseJson(value)?.value : value
  if (!valid(parsed) || !serializable(parsed)) return `${field.label}格式不正确`
  return textIssue(field, typeof value === 'string' ? value : JSON.stringify(value))
}

const utf8 = new TextEncoder()

export const fieldKinds: Readonly<Record<FieldKind, KindRule>> = {
  text: { check: textCheck },
  textarea: {
    wide: true,
    check(value, field) {
      if (Array.isArray(value)) {
        if (value.some(item => typeof item !== 'string')) return `${field.label}需要文本`
        return value.map(item => textIssue(field, item as string)).find(Boolean)
      }
      if (record(value)) {
        if (!serializable(value)) return `${field.label}需要文本`
        return textIssue(field, JSON.stringify(value))
      }
      return textCheck(value, field)
    },
    normalize: value => record(value) ? JSON.stringify(value) : value,
  },
  password: { check: (value, field) => sealed(value) ? undefined : textCheck(value, field) },
  number: {
    check(value, field) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return `${field.label}需要数字`
      if (field.min !== undefined && value < field.min) return `${field.label}不能小于 ${field.min}`
      if (field.max !== undefined && value > field.max) return `${field.label}不能大于 ${field.max}`
      if (field.step !== undefined && field.step > 0) {
        const steps = (value - (field.min ?? 0)) / field.step
        if (Math.abs(steps - Math.round(steps)) > 1e-9) {
          return field.min === undefined ? `${field.label}必须是 ${field.step} 的整数倍` : `${field.label}必须从 ${field.min} 起按 ${field.step} 递增`
        }
      }
    },
  },
  boolean: { check: (value, field) => typeof value === 'boolean' ? undefined : `${field.label}需要开关状态` },
  select: {
    check(value, field) {
      if (!isScalar(value)) return `${field.label}需要单个选项`
      return optionIssue(field, value)
    },
  },
  multiselect: {
    wide: true,
    check(value, field) {
      const list = textList(value)
      if (!Array.isArray(list) || list.some(item => typeof item !== 'string')) return `${field.label}需要文本列表`
      return (list as string[]).map(item => optionIssue(field, item)).find(Boolean)
    },
    normalize: textList,
  },
  hostpath: {
    check(value, field) {
      if (typeof value !== 'string') return `${field.label}需要文本`
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f]/u.test(value)) return `${field.label}包含无效字符`
      if (field.maxLength !== undefined && value.length > field.maxLength) return `${field.label}不能超过 ${field.maxLength} 个字符`
    },
  },
  color: {
    check: (value, field) => typeof value === 'string' && /^#[0-9a-f]{6}$/iu.test(value) ? undefined : `${field.label}需要 #RRGGBB 格式的颜色`,
  },
  file: {
    check(value, field) {
      if (typeof value !== 'string') return `${field.label}需要文本`
      const limit = field.maxBytes ?? defaultMaxBytes
      if (utf8.encode(value).length > limit) return `${field.label}不能超过 ${mib(limit)} MiB`
      if (!parseJson(value)) return `${field.label}不是有效的 JSON`
    },
  },
  archive: {
    check(value, field) {
      if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value) || value.length % 4 === 1) return `${field.label}格式不正确`
      const limit = field.maxBytes ?? defaultMaxBytes
      const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
      if (Math.floor(value.length * 3 / 4) - padding > limit) return `${field.label}不能超过 ${mib(limit)} MiB`
    },
  },
  upload: {
    check: (value, field) => typeof value === 'string' && /^[\w-]{1,128}$/u.test(value) ? undefined : `${field.label}格式不正确`,
  },
  'json-object': {
    wide: true,
    check(value, field) {
      if (record(value)) return serializable(value) ? undefined : `${field.label}需要 JSON 对象`
      if (typeof value !== 'string') return `${field.label}需要 JSON 对象`
      const parsed = parseJson(value)
      if (!parsed) return `${field.label}不是有效的 JSON`
      if (!record(parsed.value)) return `${field.label}需要 JSON 对象`
    },
    normalize: value => record(value) ? JSON.stringify(value, null, 2) : value,
  },
  json: {
    wide: true,
    check(value, field) {
      if (typeof value === 'string') return parseJson(value) ? undefined : `${field.label}不是有效的 JSON`
      return serializable(value) ? undefined : `${field.label}不是有效的 JSON`
    },
    normalize: value => typeof value === 'string' ? value : JSON.stringify(value),
  },
  // What the text means is up to the form source, so its `parse` checks the parts.
  form: { wide: true, check: (value, field) => describedIssue(field, value, record), normalize: value => typeof value === 'string' ? value : JSON.stringify(value) },
  list: { wide: true, check: (value, field) => describedIssue(field, value, Array.isArray), normalize: value => typeof value === 'string' ? value : JSON.stringify(value) },
}

function ruleFor(field: Field): KindRule | undefined {
  return Object.hasOwn(fieldKinds, field.kind ?? 'text') ? fieldKinds[field.kind ?? 'text'] : undefined
}

export function evaluateCondition(condition: FieldCondition, lookup: (key: string) => unknown): boolean {
  if ('and' in condition) return condition.and.every(item => evaluateCondition(item, lookup))
  if ('or' in condition) return condition.or.some(item => evaluateCondition(item, lookup))
  if ('not' in condition) return !evaluateCondition(condition.not, lookup)
  const value = lookup(condition.key)
  if ('in' in condition) {
    return Array.isArray(value) ? value.some(item => condition.in.includes(item as FieldScalar)) : condition.in.includes(value as FieldScalar)
  }
  return Array.isArray(value) ? value.includes(condition.equals) : value === condition.equals
}

/**
 * What a caller of `level` may do with a field. `fallback` applies when neither the field nor its section names a level.
 * Host paths decide what runs on the host, so a section or fallback never opens them below level 4.
 */
export function fieldAccess(field: Pick<Field, 'level' | 'readLevel' | 'section' | 'kind'>, level: AccessLevel,
  sections: readonly SectionLevel[] = [], fallback: AccessLevel = defaultLevel): FieldAccess {
  const declared = field.level ?? sections.find(section => section.title === field.section)?.level ?? fallback
  const edit = field.kind === 'hostpath' && declared < defaultLevel ? defaultLevel : declared
  if (level >= edit) return 'edit'
  return level >= (field.readLevel ?? edit) ? 'readonly' : 'hidden'
}

/** Adapter fields with their level written out, so that a form never falls back to the level of its action. */
export function levelled(fields: readonly Field[], sections: readonly SectionLevel[] = []): Field[] {
  return fields.map(field => {
    const declared = field.level ?? sections.find(section => section.title === field.section)?.level ?? defaultLevel
    const level = field.kind === 'hostpath' && declared < defaultLevel ? defaultLevel : declared
    return { ...field, level, readLevel: field.readLevel ?? level }
  })
}

/** Replaces what a condition says about hidden fields with its outcome, so the browser never learns those fields. */
function settle(condition: FieldCondition, hidden: ReadonlySet<string>, lookup: (key: string) => unknown): FieldCondition {
  if ('and' in condition) return { and: condition.and.map(item => settle(item, hidden, lookup)) }
  if ('or' in condition) return { or: condition.or.map(item => settle(item, hidden, lookup)) }
  if ('not' in condition) return { not: settle(condition.not, hidden, lookup) }
  if (!hidden.has(condition.key)) return condition
  return evaluateCondition(condition, lookup) ? { and: [] } : { or: [] }
}

/**
 * The fields of a form as a caller of `level` gets them: hidden fields are left out and fields the caller may only look at
 * are marked `readonly`. Conditions and `sourceBy` that depend on hidden fields are answered here from `values`.
 */
export function fieldsForLevel(fields: readonly Field[], level: AccessLevel, options: {
  values?: Readonly<Record<string, unknown>>; sections?: readonly SectionLevel[]; fallback?: AccessLevel; readonly?: boolean
} = {}): Field[] {
  const { values = {}, sections, fallback } = options
  const access = new Map(fields.map(field => [field.key, fieldAccess(field, level, sections, fallback)]))
  const hidden = new Set(fields.filter(field => access.get(field.key) === 'hidden').map(field => field.key))
  const shown = new Set(hidden.size ? visibleFields(fields, values, values) : [])
  const byKey = new Map(fields.map(field => [field.key, field]))
  const lookup = (key: string) => {
    const field = byKey.get(key)
    if (!field || !shown.has(field)) return field ? undefined : values[key]
    return isEmpty(values[key]) ? emptyValue(field) : values[key]
  }
  return fields.flatMap(field => {
    if (hidden.has(field.key)) return []
    const result = { ...field }
    if (access.get(field.key) === 'readonly' || options.readonly) result.readonly = true
    if (!hidden.size) return [result]
    if (field.visibleWhen) result.visibleWhen = settle(field.visibleWhen, hidden, lookup)
    if (field.sourceBy && hidden.has(field.sourceBy)) {
      if (isEmpty(lookup(field.sourceBy))) return []
      delete result.sourceBy
    }
    if (field.sourceInputs?.some(key => hidden.has(key))) result.sourceInputs = field.sourceInputs.filter(key => !hidden.has(key))
    return [result]
  })
}

/** Whether a submitted value and a stored one are the same setting; empty values and the default are equal to nothing stored. */
function sameValue(field: Field, submitted: unknown, stored: unknown) {
  const plain = (value: unknown) => {
    const effective = isEmpty(value) ? field.default : value
    // An override switch left empty keeps the script's setting, so only there is false different from nothing stored.
    return isEmpty(effective) || field.kind === 'boolean' && field.inherit === undefined && effective === false ? null
      : JSON.stringify(ruleFor(field)?.normalize?.(effective) ?? effective)
  }
  return plain(submitted) === plain(stored)
}

/**
 * Merges what a caller of `level` submitted with what is stored: fields the caller may not change keep their stored value.
 * Submitting another value for one of them throws FieldError, so a crafted request never half succeeds.
 */
export function mergeFields(fields: readonly Field[], submitted: Readonly<Record<string, unknown>>,
  stored: Readonly<Record<string, unknown>>, level: AccessLevel, sections?: readonly SectionLevel[], fallback?: AccessLevel): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...submitted }
  for (const field of fields) {
    if (fieldAccess(field, level, sections, fallback) === 'edit') continue
    if (Object.hasOwn(submitted, field.key) && submitted[field.key] !== undefined && !sameValue(field, submitted[field.key], stored[field.key])) {
      throw new FieldError(field.key, `没有权限修改${field.label}`)
    }
    if (Object.hasOwn(stored, field.key)) merged[field.key] = stored[field.key]
    else delete merged[field.key]
  }
  return merged
}

/** Fields that are currently visible, in declaration order (docs/contracts/ui.md §2.3). */
export function visibleFields(fields: readonly Field[], values: Readonly<Record<string, unknown>>,
  context: Readonly<Record<string, unknown>> = {}): Field[] {
  const byKey = new Map(fields.map(field => [field.key, field]))
  const state = new Map<string, boolean | 'pending'>()
  const effective = (key: string): unknown => {
    const field = byKey.get(key)
    if (!field) return context[key]
    if (!visible(field)) return undefined
    const value = values[key]
    return isEmpty(value) ? emptyValue(field) : value
  }
  // A field taking part in a cycle of conditions stays hidden.
  const visible = (field: Field): boolean => {
    const known = state.get(field.key)
    if (known === 'pending') return false
    if (known !== undefined) return known
    state.set(field.key, 'pending')
    const result = !(field.sourceBy && isEmpty(effective(field.sourceBy)))
      && (!field.visibleWhen || evaluateCondition(field.visibleWhen, effective))
    state.set(field.key, result)
    return result
  }
  return fields.filter(visible)
}

/** Kind and constraint check of a single non-empty value. Empty values are left to `required`. */
export function fieldIssue(field: Field, value: unknown): string | undefined {
  if (isEmpty(value)) return
  const rule = ruleFor(field)
  if (!rule) return `${field.label}的种类无效`
  return rule.check(value, field)
}

/** Issues of a whole form: visible fields only, required first, then kind and constraints. */
export function formIssues(fields: readonly Field[], values: Readonly<Record<string, unknown>>,
  context?: Readonly<Record<string, unknown>>, options?: { kept?: (field: Field) => boolean }): FieldIssue[] {
  return visibleFields(fields, values, context).flatMap(field => {
    const value = values[field.key]
    if (isEmpty(value)) {
      return field.required && isEmpty(field.default) && !options?.kept?.(field) ? [{ key: field.key, message: `请填写${field.label}` }] : []
    }
    const message = fieldIssue(field, value)
    return message ? [{ key: field.key, message }] : []
  })
}

/** Thrown when a form value is invalid. `field` is the key of the field the message belongs to. */
export class FieldError extends Error {
  readonly field: string

  constructor(field: string, message: string) {
    super(message)
    this.name = 'FieldError'
    this.field = field
  }
}

/** Thrown when what a form edits changed after the form was opened. The console then loads the current values. */
export class StaleFormError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StaleFormError'
  }
}

/**
 * Validates and normalises the values of one form and returns what should be stored.
 * Sealed passwords stay as they are; visible fields fall back to their default when empty and go through the kind
 * rules and the `parse` of the field's form source; hidden fields keep only their default, except a sealed password, which is
 * kept. The first problem throws FieldError.
 */
export function parseFields(fields: readonly Field[], input: Readonly<Record<string, unknown>>, options?: {
  context?: Readonly<Record<string, unknown>>
  hooks?: (field: Field) => { parse?(value: unknown, field: Field): unknown } | undefined
}): Record<string, unknown> {
  const shown = new Set(visibleFields(fields, input, options?.context ?? input))
  const output: Record<string, unknown> = Object.create(null)
  for (const field of fields) {
    if (!shown.has(field)) {
      // A saved secret survives being hidden, so toggling another field does not make the user re-enter it.
      if (field.kind === 'password' && sealed(input[field.key])) output[field.key] = input[field.key]
      else if (field.default !== undefined) output[field.key] = field.default
      continue
    }
    let value = input[field.key]
    if (field.kind === 'password' && sealed(value)) {
      output[field.key] = value
      continue
    }
    if (isEmpty(value)) value = field.default
    if (isEmpty(value)) {
      if (field.required) throw new FieldError(field.key, `请填写${field.label}`)
      continue
    }
    const issue = fieldIssue(field, value)
    if (issue) throw new FieldError(field.key, issue)
    const rule = ruleFor(field)!
    let stored = rule.normalize ? rule.normalize(value) : value
    const parse = options?.hooks?.(field)?.parse
    if (parse) {
      try { stored = parse(stored, field) }
      catch (error) { throw new FieldError(field.key, error instanceof Error ? error.message : String(error)) }
    }
    output[field.key] = stored
  }
  return output
}

/**
 * Checks a form its plugin saves itself. The first problem throws FieldError. Returns the input with the filled in visible
 * fields normalised; empty, hidden and undeclared keys stay as submitted, so no default is stored by surprise.
 * `partial` leaves out the check of required fields, for callers who cannot see every field.
 */
export function checkForm(fields: readonly Field[], input: Readonly<Record<string, unknown>>, options?: {
  hooks?: (field: Field) => { parse?(value: unknown, field: Field): unknown } | undefined
  kept?: (field: Field) => boolean
  partial?: boolean
}): Record<string, unknown> {
  const output: Record<string, unknown> = { ...input }
  for (const field of visibleFields(fields, input, input)) {
    if (field.readonly) continue
    if (isEmpty(input[field.key])) {
      if (field.required && isEmpty(field.default) && !options?.partial && !options?.kept?.(field)) throw new FieldError(field.key, `请填写${field.label}`)
      continue
    }
    const { visibleWhen: _visibleWhen, sourceBy: _sourceBy, ...alone } = field
    Object.assign(output, parseFields([alone as Field], { [field.key]: input[field.key] }, { hooks: options?.hooks && (() => options.hooks!(field)) }))
  }
  return output
}

function conditionKeys(condition: FieldCondition, keys: string[] = []): string[] {
  if ('and' in condition) for (const item of condition.and) conditionKeys(item, keys)
  else if ('or' in condition) for (const item of condition.or) conditionKeys(item, keys)
  else if ('not' in condition) conditionKeys(condition.not, keys)
  else keys.push(condition.key)
  return keys
}

/** Checks field declarations when they are registered and throws on the first mistake. */
export function checkFields(fields: readonly Field[]): void {
  const keys = new Set<string>()
  for (const field of fields) {
    const name = field?.key
    if (typeof name !== 'string' || !name) throw new Error('字段缺少键名')
    if (keys.has(name)) throw new Error(`字段 ${name} 重复`)
    keys.add(name)
    const kind = field.kind ?? 'text'
    if (!Object.hasOwn(fieldKinds, kind)) throw new Error(`字段 ${name} 的种类无效：${String(kind)}`)
    const misplaced = (constraint: string) => { throw new Error(`字段 ${name} 的种类 ${kind} 不能使用 ${constraint}`) }
    const own: readonly string[] = kindProperties[kind]
    for (const property of restricted) if (field[property] !== undefined && !own.includes(property)) misplaced(property)
    if (field.source !== undefined && (typeof field.source !== 'string' || !field.source)) throw new Error(`字段 ${name} 的选项源名无效`)
    if (formKinds.has(kind) && (typeof field.form !== 'string' || !field.form)) throw new Error(`字段 ${name} 的种类是 ${kind}，但没有声明 form`)
    if (field.actions !== undefined && (!Array.isArray(field.actions) || field.actions.some(action => typeof action?.id !== 'string' || !action.id
      || typeof action.label !== 'string' || !action.label))) throw new Error(`字段 ${name} 的 actions 无效`)
    // Without a source, sourceBy / sourceInputs hand inputs to a form source or the field's actions.
    if (field.source === undefined && field.form === undefined && field.actions === undefined && (field.sourceBy !== undefined || field.sourceInputs !== undefined)) {
      throw new Error(`字段 ${name} 没有选项源，只有声明了 form 或 actions 时才能使用 sourceBy / sourceInputs`)
    }
    if (kind === 'upload' && !field.upload) throw new Error(`字段 ${name} 是上传字段，但没有声明 upload 动作`)
    if (field.inherit !== undefined) {
      if (typeof field.inherit !== 'string' || !field.inherit.trim()) throw new Error(`字段 ${name} 的 inherit 必须是非空文本`)
      if (field.default !== undefined || field.required !== undefined) throw new Error(`字段 ${name} 是覆盖字段，不能设置 default / required`)
    }
    if (field.plannable !== undefined && typeof field.plannable !== 'boolean') throw new Error(`字段 ${name} 的 plannable 必须是布尔值`)
    if (field.plannable && unplannableKinds.has(kind)) misplaced('plannable')
    for (const property of ['level', 'readLevel'] as const) {
      if (field[property] !== undefined && !isLevel(field[property])) throw new Error(`字段 ${name} 的 ${property} 必须是 1 到 5`)
    }
    if (field.readLevel !== undefined && field.readLevel > (field.level ?? defaultLevel)) throw new Error(`字段 ${name} 的 readLevel 不能高于 level`)
    // Host paths decide what runs on the host, so no declaration can hand them to an operator or an account owner.
    if (kind === 'hostpath' && (field.level ?? defaultLevel) < adminLevel) throw new Error(`字段 ${name} 是宿主路径，level 不能低于 ${adminLevel}`)
    if (kind === 'hostpath' && (field.readLevel ?? adminLevel) < operatorLevel) throw new Error(`字段 ${name} 是宿主路径，readLevel 不能低于 ${operatorLevel}`)
    for (const constraint of ['min', 'max', 'step', 'maxLength', 'maxBytes'] as const) {
      const value = field[constraint]
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(`字段 ${name} 的 ${constraint} 必须是数字`)
    }
    if (field.min !== undefined && field.max !== undefined && field.min > field.max) throw new Error(`字段 ${name} 的 min 大于 max`)
    if (field.step !== undefined && field.step <= 0) throw new Error(`字段 ${name} 的 step 必须大于 0`)
    if (field.pattern !== undefined) {
      try { compile(field.pattern) } catch { throw new Error(`字段 ${name} 的 pattern 不是有效的正则表达式`) }
    }
  }
  const references = new Map(fields.map(field => [field.key, field.visibleWhen ? conditionKeys(field.visibleWhen).filter(key => keys.has(key)) : []]))
  const done = new Set<string>()
  const visiting = new Set<string>()
  const walk = (key: string) => {
    if (done.has(key)) return
    if (visiting.has(key)) throw new Error(`字段 ${key} 的显示条件形成循环`)
    visiting.add(key)
    for (const next of references.get(key) ?? []) walk(next)
    visiting.delete(key)
    done.add(key)
  }
  for (const key of keys) walk(key)
}
