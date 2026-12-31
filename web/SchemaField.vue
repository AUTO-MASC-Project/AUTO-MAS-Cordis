<script setup lang="ts">
import { computed, inject, onUnmounted, ref, useId, watch } from 'vue'
import type { SchemaNode } from '../server/schema'
import PathPicker from './PathPicker.vue'
import { tr } from './locale'
import { splitDescription } from './schema-label'
import { schemaSecrets, useSavedSecret, type SecretPath } from './saved-secret'

defineOptions({ name: 'SchemaField' })
const props = defineProps<{ node: SchemaNode; modelValue: unknown; references: Map<string | number, SchemaNode>; depth: number; label?: string; disabled?: boolean; omit?: string[]; path?: SecretPath
  /** Only the control: the table around it already names the setting. */
  bare?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: unknown] }>()
const validity = inject<(item: symbol, invalid: boolean) => void>('schema-validity')
const validationId = Symbol()
function schema(node: SchemaNode): SchemaNode {
  return node.type === 'ref' && node.ref !== undefined ? props.references.get(node.ref) ?? node : node
}
const node = computed(() => schema(props.node))
const meta = computed(() => ({ ...node.value.meta, ...props.node.meta }))
const values = computed(() => node.value.list ?? [])
const role = computed(() => String(meta.value.role ?? ''))
const disabled = computed(() => props.disabled || meta.value.disabled === true || meta.value.readonly === true)
const structural = computed(() => ['object', 'intersect', 'array', 'tuple', 'dict', 'union'].includes(node.value.type))
const actual = computed(() => props.modelValue ?? meta.value.default)
const entries = computed(() => Object.entries(node.value.dict ?? {}).filter(([key, child]) => !props.omit?.includes(key) && schema(child).meta?.hidden !== true))
const literalUnion = computed(() => values.value.length > 0 && values.value.every(item => schema(item).type === 'const'))
const isSlider = computed(() => role.value === 'slider' && typeof meta.value.min === 'number' && typeof meta.value.max === 'number')
const collapse = ref(meta.value.collapse === true)
const recursive = computed(() => props.node.type === 'ref' && props.depth > 0 && props.modelValue === undefined && structural.value)
const changingBranch = ref<number>()
const newKey = ref('')
const feedback = ref('')
const jsonDraft = ref<string>()
const jsonInvalid = ref(false)
const showPassword = ref(false)
const password = computed(() => role.value === 'secret' || role.value === 'password' || meta.value.writeOnly === true || meta.value.password === true)
/** Only a control without a new value offers the saved one. */
const locate = inject(schemaSecrets, undefined)
const inside = (key: string | number): SecretPath => [...props.path ?? [], key]
const { available: revealable, shown: secret, loading: revealing, toggle: toggleSecret } = useSavedSecret(() =>
  password.value && !text(props.modelValue) ? locate?.(props.path ?? []) : undefined)
const missingRequired = computed(() => meta.value.required === true && meta.value.default === undefined &&
  (actual.value == null || typeof actual.value === 'string' && !actual.value.trim()))
const emptyContainer = computed(() => {
  if (!missingRequired.value || Number(meta.value.min) > 0) return undefined
  if (node.value.type === 'object' || node.value.type === 'dict') return {}
  if (node.value.type === 'array') return []
  if (node.value.type === 'bitset') return 0
})
const requiredError = computed(() => !disabled.value && !password.value && meta.value.hidden !== true &&
  !['const', 'function', 'never'].includes(node.value.type) && props.depth < 40 && missingRequired.value)
const description = computed(() => extract(meta.value.description))
const help = computed(() => extract(meta.value.comment))
const described = computed(() => splitDescription(description.value))
const heading = computed(() => extract(meta.value.title) || described.value.title || props.label || '')
/** What the title does not say yet. */
const hint = computed(() => extract(meta.value.title) ? description.value : described.value.hint)
/** Groups of settings become titled sections, everything else a labelled field. */
const section = computed(() => ['object', 'intersect'].includes(node.value.type) && !!heading.value && !recursive.value)
const wide = computed(() => structural.value && !literalUnion.value || node.value.type === 'any' || ['textarea', 'code', 'markdown'].includes(role.value))
const link = computed(() => safeLink(meta.value.link))
const badges = computed(() => Array.isArray(meta.value.badges) ? meta.value.badges.filter(item => item && typeof item.text === 'string') : [])

function extract(value: unknown): string {
  if (typeof value === 'string') return value
  const localized = record(value)
  return String(localized['zh-CN'] ?? localized.zh ?? localized['en-US'] ?? localized.en ?? Object.values(localized)[0] ?? '')
}
function safeLink(value: unknown) {
  try { const href = new URL(String(value)); return ['http:', 'https:'].includes(href.protocol) ? href.href : undefined } catch { return undefined }
}
const hintParts = computed(() => hint.value
  .split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\(https?:\/\/[^)]+\))/g)
  .map(value => {
    const link = /^\[([^\]]+)\]\((.*)\)$/.exec(value)
    const href = safeLink(link?.[2])
    if (link && href) return { kind: 'a', value: link[1], href }
    if (value.startsWith('`') && value.endsWith('`') && value.length > 2) return { kind: 'code', value: value.slice(1, -1) }
    if (value.startsWith('**') && value.endsWith('**') && value.length > 4) return { kind: 'strong', value: value.slice(2, -2) }
    if (value.startsWith('*') && value.endsWith('*') && value.length > 2) return { kind: 'em', value: value.slice(1, -1) }
    return { kind: 'span', value }
  }))
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function update(value: unknown) { if (!disabled.value) emit('update:modelValue', value) }
function objectValue(key: string, value: unknown) {
  const copy = { ...record(actual.value) }
  if (value === undefined) delete copy[key]
  else Object.defineProperty(copy, key, { value, writable: true, configurable: true, enumerable: true })
  update(copy)
}
function columnTitle(column: { key?: string; schema: SchemaNode }) {
  const child = schema(column.schema)
  return extract(child.meta?.title) || splitDescription(extract(child.meta?.description)).title || column.key || '值'
}
function text(value: unknown) { return typeof value === 'string' ? value : value == null ? '' : String(value) }
function initial(item: SchemaNode): unknown {
  const target = schema(item)
  if (target.meta && Object.hasOwn(target.meta, 'default')) return JSON.parse(JSON.stringify(target.meta.default))
  if (target.type === 'const') return target.value
  if (target.type === 'boolean') return false
  if (target.type === 'number' || target.type === 'bitset') return target.meta?.min ?? 0
  if (target.type === 'object' || target.type === 'dict' || target.type === 'intersect') return {}
  if (target.type === 'array' || target.type === 'tuple') return []
  if (target.type === 'union') return target.list?.[0] ? initial(target.list[0]) : undefined
  if (target.type === 'transform' && target.inner) return initial(target.inner)
  return ''
}
function arrayValue(index: number, value: unknown) {
  const copy = Array.isArray(actual.value) ? [...actual.value] : []
  copy[index] = value
  update(copy)
}
function removeItem(index: number) {
  if (Array.isArray(actual.value)) update(actual.value.filter((_, item) => item !== index))
}
function move(index: number, delta: number) {
  if (!Array.isArray(actual.value)) return
  const copy = [...actual.value]
  const target = index + delta
  if (target < 0 || target >= copy.length) return
  ;[copy[target], copy[index]] = [copy[index], copy[target]]
  update(copy)
}
function addItem() {
  if (!node.value.inner) return
  update([...(Array.isArray(actual.value) ? actual.value : []), initial(node.value.inner)])
}
function addKey() {
  const key = newKey.value.trim()
  if (!key || ['__proto__', 'constructor', 'prototype'].includes(key) || Object.hasOwn(record(actual.value), key)) {
    feedback.value = '请输入未使用的键名'
    return
  }
  if (keyOptions.value.length && !keyOptions.value.some(option => option.value === key)) {
    feedback.value = '请选择 Schema 允许的键名'
    return
  }
  const pattern = record(node.value.key && schema(node.value.key).meta?.pattern)
  if (typeof pattern.source === 'string') {
    try {
      if (!new RegExp(pattern.source, text(pattern.flags)).test(key)) { feedback.value = '键名不符合 Schema 的格式'; return }
    } catch { /* server remains the validator */ }
  }
  objectValue(key, node.value.inner ? initial(node.value.inner) : null)
  newKey.value = ''
  feedback.value = ''
}
function matches(item: SchemaNode, value: unknown): number {
  const child = schema(item)
  if (child.type === 'const') return JSON.stringify(child.value) === JSON.stringify(value) ? 3 : -1
  if (child.type === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
    const properties = record(value)
    let score = 1
    for (const [key, rule] of Object.entries(child.dict ?? {})) {
      if (schema(rule).type === 'const') {
        if (matches(rule, properties[key]) < 0) return -1
        score += 4
      } else if (Object.hasOwn(properties, key)) score++
    }
    return score
  }
  if (['array', 'tuple'].includes(child.type)) return Array.isArray(value) ? 2 : -1
  if (child.type === 'dict') return value && typeof value === 'object' && !Array.isArray(value) ? 1 : -1
  if (child.type === 'transform' && child.inner) return matches(child.inner, value)
  return typeof value === child.type ? 2 : child.type === 'any' ? 0 : -1
}
const branch = computed(() => {
  if (typeof changingBranch.value === 'number' && values.value[changingBranch.value]) return changingBranch.value
  let best = -1
  let score = -1
  for (const [index, value] of values.value.entries()) {
    const candidate = matches(value, actual.value)
    if (candidate > score) { score = candidate; best = index }
  }
  return best
})
function branchLabel(item: SchemaNode, index: number) {
  const target = schema(item)
  return extract(target.meta?.title) || extract(target.meta?.description) || (target.type === 'const' ? text(target.value) || '空值' : `${target.type} · ${index + 1}`)
}
function choose(index: number) {
  const item = values.value[index]
  if (!item) return
  changingBranch.value = index
  const candidate = schema(item)
  const value = initial(candidate)
  if (candidate.type === 'object') {
    const output = { ...record(value) }
    for (const [key, field] of Object.entries(candidate.dict ?? {})) if (schema(field).type === 'const') output[key] = schema(field).value
    update(output)
  } else update(value)
}
const radioName = useId()
function intersection(item: SchemaNode, value: unknown) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const output = { ...record(actual.value) }
    for (const key of Object.keys(schema(item).dict ?? {})) if (!Object.hasOwn(value, key)) delete output[key]
    const next = { ...output, ...record(value) }
    const remaining = new Set(intersectionGroups(next).flatMap(group => Object.keys(schema(group.item).dict ?? {})))
    for (const group of groups.value) {
      if (group.omit) for (const key of Object.keys(schema(group.item).dict ?? {})) if (!remaining.has(key)) delete next[key]
    }
    update(next)
  } else update(value)
}
function intersectionGroups(value: unknown): { item: SchemaNode; key: string; omit?: string[] }[] {
  const properties = record(value)
  const declared = new Map<string, SchemaNode>()
  return values.value.flatMap<{ item: SchemaNode; key: string; omit?: string[] }>((item, index) => {
    const current = schema(item)
    if (current.type === 'object') {
      for (const [key, child] of Object.entries(current.dict ?? {})) declared.set(key, schema(child))
    }
    if (current.type !== 'union' || !current.list?.every(child => schema(child).type === 'object')) return [{ item, key: String(index), omit: undefined }]
    const conditions = current.list.map(child => Object.entries(schema(child).dict ?? {}).filter(([key, child]) => declared.has(key) && schema(child).type === 'const'))
    if (!conditions.some(branch => branch.length)) return [{ item, key: String(index), omit: undefined }]
    const matches = (conditions: [string, SchemaNode][]) => conditions.every(([key, child]) => {
      const expected = schema(child)
      const actual = Object.hasOwn(properties, key) ? properties[key] : declared.get(key)?.meta?.default
      return (actual !== undefined && Object.is(expected.value, actual)) || (actual === undefined && !expected.meta?.required)
    })
    const selected = conditions.findIndex(matches)
    if (selected === -1) return []
    const branch = current.list[selected]
    const omit = conditions[selected].map(([key]) => key)
    if (Object.keys(schema(branch).dict ?? {}).every(key => omit.includes(key))) return []
    return [{ item: branch, key: `${index}:${selected}`, omit }]
  })
}
const groups = computed(() => node.value.type === 'intersect' ? intersectionGroups(actual.value) : [])
function editJson(value: string) {
  jsonDraft.value = value
  try {
    const parsed = value.trim() ? JSON.parse(value) : undefined
    feedback.value = ''
    jsonInvalid.value = false
    update(parsed)
  } catch {
    jsonInvalid.value = true
    feedback.value = '请输入有效的 JSON'
  }
}
watch(() => props.modelValue, () => { if (!feedback.value) jsonDraft.value = undefined })
watch(() => jsonInvalid.value || requiredError.value, invalid => validity?.(validationId, invalid), { immediate: true })
onUnmounted(() => validity?.(validationId, false))

const bits = computed(() => Object.entries(node.value.bits ?? {}))
const selectedBits = computed(() => bits.value.filter(([name, mask]) => Array.isArray(actual.value) ? actual.value.includes(name) : (Number(actual.value) & mask) === mask).map(([name]) => name))
function setBits(names: string[]) {
  if (Array.isArray(actual.value)) update(names)
  else update(bits.value.reduce((result, [name, mask]) => names.includes(name) ? result | mask : result, 0))
}
function bit(name: string, mask: number, checked: boolean) {
  if (Array.isArray(actual.value)) update(checked ? [...actual.value, name] : actual.value.filter(item => item !== name))
  else update(checked ? Number(actual.value) | mask : Number(actual.value) & ~mask)
}
const arrayOptions = computed(() => {
  const inner = node.value.inner && schema(node.value.inner)
  const choices = inner?.type === 'union' ? (inner.list ?? []).map(schema) : []
  return choices.every(child => child.type === 'const') ? choices : []
})
const keyOptions = computed(() => {
  const rule = node.value.key && schema(node.value.key)
  const choices = rule?.type === 'union' ? (rule.list ?? []).map(schema) : rule?.type === 'const' ? [rule] : []
  return choices.every(child => child.type === 'const' && typeof child.value === 'string') ? choices : []
})
const dictTable = computed(() => node.value.type === 'dict')
const tableRows = computed(() => Array.isArray(actual.value) ? actual.value.map((value, index) => [String(index), value] as const) : Object.entries(record(actual.value)))
const tableColumns = computed(() => {
  const inner = node.value.inner && schema(node.value.inner)
  if (!inner) return []
  if (inner.type !== 'object') return [{ key: undefined, schema: inner }]
  return Object.entries(inner.dict ?? {}).filter(([, field]) => !schema(field).meta?.hidden).map(([key, field]) => ({ key, schema: field }))
})
function setCell(rowKey: string, column: string | undefined, value: unknown) {
  if (column !== undefined) {
    const row = { ...record(tableRows.value.find(([key]) => key === rowKey)?.[1]) }
    if (value === undefined) delete row[column]
    else Object.defineProperty(row, column, { value, enumerable: true, configurable: true, writable: true })
    value = row
  }
  if (dictTable.value) objectValue(rowKey, value)
  else arrayValue(Number(rowKey), value)
}
const canAddRow = computed(() => !disabled.value && (typeof meta.value.max !== 'number' || tableRows.value.length < meta.value.max))
function toggleArray(value: unknown, checked: boolean) {
  const list = Array.isArray(actual.value) ? actual.value : []
  update(checked ? [...list, value] : list.filter(item => !Object.is(item, value)))
}
const isPath = computed(() => ['path', 'file', 'directory', 'folder'].includes(role.value))
const extra = computed(() => record(meta.value.extra))
const pathFilters = computed(() => Array.isArray(extra.value.filters) ? extra.value.filters.filter((item): item is string => typeof item === 'string') : [])
const directory = computed(() => ['directory', 'folder'].includes(role.value) || extra.value.directory === true || meta.value.extra === 'directory'
  || (pathFilters.value.length === 1 && pathFilters.value[0] === 'directory'))
const dateInput = computed(() => {
  if (node.value.type === 'date' || role.value === 'datetime') return 'datetime-local'
  return ['date', 'time'].includes(role.value) ? role.value : undefined
})
const dateValue = computed(() => {
  const value = text(actual.value)
  if (dateInput.value === 'datetime-local' && /Z$|[+-]\d{2}:\d{2}$/.test(value)) {
    const date = new Date(value)
    if (Number.isFinite(date.getTime())) return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 23)
  }
  return value
})
function updateDate(value: string) {
  if (!value) update(undefined)
  else update(node.value.type === 'date' ? new Date(value).toISOString() : value)
}
</script>

<template>
  <section v-if="meta.hidden !== true && depth < 40" class="s-node" :class="{ 's-section': section, 's-wide': wide }">
    <div v-if="!bare && (heading || badges.length || meta.collapse || section && (hint || link))" class="s-label">
      <div>
        <strong v-if="heading">{{ heading }}<span v-if="meta.required" class="s-required"> *</span></strong>
        <span v-for="(badge, index) in badges" :key="index" class="s-badge" :data-tone="badge.type">{{ badge.text }}</span>
        <p v-if="section && hint">{{ hintParts.map(part => part.value).join('') }}</p>
        <a v-if="section && link" :href="link" target="_blank" rel="noreferrer">说明 ↗</a>
      </div>
      <el-button v-if="meta.collapse" size="small" :aria-expanded="!collapse" @click="collapse = !collapse">{{ collapse ? '展开' : '收起' }}</el-button>
    </div>
    <div v-show="!collapse" class="s-control">
      <el-button v-if="recursive" size="small" :disabled="disabled" @click="update(initial(node))">添加{{ label || '配置' }}</el-button>
      <div v-else-if="node.type === 'object'" class="s-object">
        <SchemaField v-for="[key, child] in entries" :key="key" :node="child" :model-value="record(actual)[key]" :label="key" :path="inside(key)"
          :references="references" :depth="depth + 1" :disabled="disabled" @update:model-value="objectValue(key, $event)" />
        <span v-if="!entries.length" class="s-hint">无可编辑字段</span>
      </div>
      <div v-else-if="node.type === 'intersect'" class="s-intersect">
        <SchemaField v-for="group in groups" :key="group.key" :node="group.item" :model-value="actual" :omit="group.omit" :path="path"
          :references="references" :depth="depth + 1" :disabled="disabled" @update:model-value="intersection(group.item, $event)" />
      </div>
      <template v-else-if="role === 'table' && ['array', 'dict'].includes(node.type) && tableColumns.length">
        <div v-if="tableRows.length" class="s-table-scroll">
          <table class="s-table">
            <thead><tr>
              <th v-if="dictTable" scope="col">键名</th>
              <th v-for="column in tableColumns" :key="column.key ?? ''" scope="col">{{ columnTitle(column) }}</th>
              <th scope="col">操作</th>
            </tr></thead>
            <tbody><tr v-for="[rowKey, value] in tableRows" :key="rowKey">
              <th v-if="dictTable" scope="row">{{ rowKey }}</th>
              <td v-for="column in tableColumns" :key="column.key ?? ''">
                <SchemaField bare :node="column.schema" :model-value="column.key === undefined ? value : record(value)[column.key]"
                  :path="[...inside(dictTable ? rowKey : Number(rowKey)), ...column.key === undefined ? [] : [column.key]]"
                  :references="references" :depth="depth + 1" :disabled="disabled" @update:model-value="setCell(rowKey, column.key, $event)" />
              </td>
              <td>
                <div class="s-operations">
                  <el-button v-if="!dictTable" size="small" :aria-label="`上移第 ${Number(rowKey) + 1} 行`" :disabled="disabled || rowKey === '0'" @click="move(Number(rowKey), -1)">↑</el-button>
                  <el-button v-if="!dictTable" size="small" :aria-label="`下移第 ${Number(rowKey) + 1} 行`" :disabled="disabled || Number(rowKey) === tableRows.length - 1" @click="move(Number(rowKey), 1)">↓</el-button>
                  <el-button size="small" type="danger" plain :disabled="disabled" @click="dictTable ? objectValue(rowKey, undefined) : removeItem(Number(rowKey))">删除</el-button>
                </div>
              </td>
            </tr></tbody>
          </table>
        </div>
        <div v-if="dictTable && canAddRow" class="s-add">
          <select v-if="keyOptions.length" v-model="newKey" aria-label="键名">
            <option value="">选择键名</option>
            <option v-for="(item, index) in keyOptions" :key="index" :value="item.value" :disabled="Object.hasOwn(record(actual), text(item.value))">{{ branchLabel(item, index) }}</option>
          </select>
          <input v-else v-model="newKey" aria-label="键名" placeholder="新键名" @keydown.enter.prevent="addKey" />
          <el-button size="small" @click="addKey">添加项</el-button>
        </div>
        <el-button v-else-if="!dictTable" size="small" :disabled="!canAddRow" @click="addItem">添加行</el-button>
      </template>
      <div v-else-if="node.type === 'array' && arrayOptions.length && ['checkbox', 'select'].includes(role)" class="s-stack">
        <el-select v-if="role === 'select'" multiple :model-value="Array.isArray(actual) ? actual : []" :aria-label="heading" :disabled="disabled" @update:model-value="update">
          <el-option v-for="(item, index) in arrayOptions" :key="index" :label="branchLabel(item, index)" :value="item.value" />
        </el-select>
        <template v-else>
          <label v-for="(item, index) in arrayOptions" :key="index" class="s-radio">
            <input type="checkbox" :checked="Array.isArray(actual) && actual.includes(item.value)" :disabled="disabled" @change="toggleArray(item.value, ($event.target as HTMLInputElement).checked)" />
            {{ branchLabel(item, index) }}
          </label>
        </template>
      </div>
      <template v-else-if="node.type === 'array' && node.inner">
        <div v-if="Array.isArray(actual) && actual.length" class="s-stack">
          <div v-for="(item, index) in actual" :key="index" class="s-repeat">
            <SchemaField :node="node.inner" :model-value="item" :references="references" :depth="depth + 1" :disabled="disabled" :path="inside(index)" @update:model-value="arrayValue(index, $event)" />
            <div class="s-operations">
              <el-button size="small" :aria-label="`上移第 ${index + 1} 行`" :disabled="disabled || !index" @click="move(index, -1)">↑</el-button>
              <el-button size="small" :aria-label="`下移第 ${index + 1} 行`" :disabled="disabled || index === actual.length - 1" @click="move(index, 1)">↓</el-button>
              <el-button size="small" type="danger" plain :aria-label="`删除第 ${index + 1} 行`" :disabled="disabled" @click="removeItem(index)">删除</el-button>
            </div>
          </div>
        </div>
        <el-button size="small" :disabled="disabled || (typeof meta.max === 'number' && (Array.isArray(actual) ? actual.length : 0) >= meta.max)" @click="addItem">添加行</el-button>
      </template>
      <div v-else-if="node.type === 'tuple'" class="s-tuple">
        <SchemaField v-for="(item, index) in values" :key="index" :node="item" :model-value="Array.isArray(actual) ? actual[index] : undefined"
          :label="`第 ${index + 1} 项`" :path="inside(index)" :references="references" :depth="depth + 1" :disabled="disabled" @update:model-value="arrayValue(index, $event)" />
      </div>
      <template v-else-if="node.type === 'dict' && node.inner">
        <div class="s-stack">
          <div v-for="(item, key) in record(actual)" :key="key" class="s-repeat">
            <SchemaField :node="node.inner" :model-value="item" :label="key" :path="inside(key)" :references="references" :depth="depth + 1" :disabled="disabled" @update:model-value="objectValue(key, $event)" />
            <el-button size="small" type="danger" plain :disabled="disabled" :aria-label="`删除 ${key}`" @click="objectValue(key, undefined)">删除</el-button>
          </div>
          <div v-if="canAddRow" class="s-add">
            <select v-if="keyOptions.length" v-model="newKey" aria-label="键名">
              <option value="">选择键名</option>
              <option v-for="(item, index) in keyOptions" :key="index" :value="item.value" :disabled="Object.hasOwn(record(actual), text(item.value))">{{ branchLabel(item, index) }}</option>
            </select>
            <input v-else v-model="newKey" aria-label="键名" placeholder="新键名" @keydown.enter.prevent="addKey" />
            <el-button size="small" @click="addKey">添加项</el-button>
          </div>
        </div>
      </template>
      <template v-else-if="node.type === 'union'">
        <div v-if="literalUnion && role === 'radio'" class="s-stack">
          <label v-for="(item, index) in values" :key="index" class="s-radio"><input :name="radioName" type="radio" :checked="branch === index" :disabled="disabled" @change="choose(index)" />{{ branchLabel(item, index) }}</label>
        </div>
        <select v-else :value="branch" :aria-label="heading || '选择类型'" :disabled="disabled" @change="choose(Number(($event.target as HTMLSelectElement).value))">
          <option v-if="branch === -1" :value="-1" disabled>请选择</option>
          <option v-for="(item, index) in values" :key="index" :value="index">{{ branchLabel(item, index) }}</option>
        </select>
        <SchemaField v-if="!literalUnion && values[branch] && schema(values[branch]).type !== 'const'" :key="branch" :node="values[branch]" :model-value="actual" :path="path"
          :references="references" :depth="depth + 1" :disabled="disabled" @update:model-value="update" />
      </template>
      <SchemaField v-else-if="node.type === 'transform' && node.inner" :node="node.inner" :model-value="actual" :references="references" :depth="depth + 1" :disabled="disabled" :path="path" @update:model-value="update" />
      <PathPicker v-else-if="node.type === 'string' && isPath" :model-value="text(actual)" :directory="directory" :label="heading" :disabled="disabled"
        :allow-directory="pathFilters.includes('directory')" :filters="pathFilters" :allow-create="extra.allowCreate === true" @update:model-value="update" />
      <el-select v-else-if="node.type === 'boolean' && meta.required" :model-value="actual" :aria-label="heading" :disabled="disabled" placeholder="请选择" @update:model-value="update">
        <el-option label="是" :value="true" />
        <el-option label="否" :value="false" />
      </el-select>
      <el-switch v-else-if="node.type === 'boolean'" :model-value="actual === true" :aria-label="heading" :disabled="disabled" @update:model-value="update" />
      <template v-else-if="node.type === 'number'">
        <div v-if="isSlider" class="s-range">
          <input type="range" :aria-label="heading" :value="actual as number" :min="meta.min as number" :max="meta.max as number" :step="meta.step as number || 'any'" :disabled="disabled"
            @input="update(($event.target as HTMLInputElement).valueAsNumber)" />
          <output>{{ actual }}</output>
        </div>
        <el-input-number v-else :model-value="typeof actual === 'number' ? actual : undefined" :aria-label="heading" :min="typeof meta.min === 'number' ? meta.min : undefined"
          :max="typeof meta.max === 'number' ? meta.max : undefined" :step="typeof meta.step === 'number' ? meta.step : 1" :disabled="disabled" @update:model-value="update" />
      </template>
      <div v-else-if="node.type === 'bitset'" class="s-stack">
        <el-select v-if="role === 'select'" multiple :model-value="selectedBits" :aria-label="heading" :disabled="disabled" @update:model-value="setBits">
          <el-option v-for="[name] in bits" :key="name" :label="name" :value="name" />
        </el-select>
        <template v-else>
          <label v-for="[name, mask] in bits" :key="name" class="s-radio"><input type="checkbox" :disabled="disabled"
            :checked="selectedBits.includes(name)" @change="bit(name, mask, ($event.target as HTMLInputElement).checked)" />{{ name }}</label>
        </template>
      </div>
      <input v-else-if="dateInput" :type="dateInput" :aria-label="heading" :disabled="disabled" :value="dateValue" @input="updateDate(($event.target as HTMLInputElement).value)" />
      <template v-else-if="node.type === 'string' || ['date', 'regexp', 'regExp', 'binary', 'arrayBuffer'].includes(node.type)">
        <el-input v-if="['textarea', 'code', 'markdown'].includes(role)" type="textarea" :aria-label="heading" :disabled="disabled" :model-value="text(actual)"
          :autosize="Array.isArray(extra.rows) ? { minRows: Number(extra.rows[0]) || 2, maxRows: Number(extra.rows[1]) || 8 } : { minRows: 2, maxRows: 8 }" @update:model-value="update" />
        <div v-else-if="password || role === 'link'" class="s-input-with-action">
          <input v-if="secret !== undefined" type="text" readonly autocomplete="off" :aria-label="heading" :value="secret" />
          <input v-else :type="password && !showPassword ? 'password' : 'text'" :aria-label="heading" :disabled="disabled" :autocomplete="password ? 'new-password' : undefined"
            :placeholder="password ? '留空保留已有值' : typeof meta.default === 'string' ? meta.default : undefined" :value="password ? text(modelValue) : text(actual)" @input="update(($event.target as HTMLInputElement).value)" />
          <el-button v-if="revealable" size="small" :loading="revealing" @click="toggleSecret">{{ tr(secret === undefined ? '查看' : '隐藏') }}</el-button>
          <el-button v-else-if="password" size="small" :disabled="disabled" @click="showPassword = !showPassword">{{ showPassword ? '隐藏' : '显示' }}</el-button>
          <el-button tag="a" size="small" v-else-if="safeLink(actual)" :href="safeLink(actual)" target="_blank" rel="noreferrer">打开链接 ↗</el-button>
        </div>
        <input v-else :type="role === 'color' ? 'color' : 'text'" :aria-label="heading" :disabled="disabled"
          :placeholder="typeof meta.default === 'string' ? meta.default : undefined" :value="text(actual)" @input="update(($event.target as HTMLInputElement).value)" />
      </template>
      <code v-else-if="node.type === 'const'">{{ JSON.stringify(node.value) }}</code>
      <span v-else-if="['never', 'function'].includes(node.type) || node.type === 'ref'" class="s-hint">{{ node.type === 'function' ? '由插件代码提供' : '此项没有可编辑值' }}</span>
      <textarea v-else :aria-label="heading || 'JSON 配置'" :disabled="disabled" :value="jsonDraft ?? (actual === undefined ? '' : JSON.stringify(actual, null, 2))" @input="editJson(($event.target as HTMLTextAreaElement).value)" />
      <el-button v-if="!disabled && emptyContainer !== undefined" size="small" @click="update(emptyContainer)">
        {{ node.type === 'array' ? '使用空列表' : node.type === 'bitset' ? '不选任何项' : '使用空对象' }}
      </el-button>
      <span v-if="feedback" class="s-error" role="alert">{{ feedback }}</span>
      <span v-else-if="requiredError" class="s-error">此项为必填</span>
      <span v-else-if="help" class="s-hint">{{ help }}</span>
      <p v-if="!bare && !section && (hint || link)" class="s-hint">
        <template v-for="(part, index) in hintParts" :key="index">
          <a v-if="part.kind === 'a'" :href="part.href" target="_blank" rel="noreferrer">{{ part.value }}</a>
          <component :is="part.kind" v-else>{{ part.value }}</component>
        </template>
        <a v-if="link" :href="link" target="_blank" rel="noreferrer">说明 ↗</a>
      </p>
    </div>
  </section>
</template>

<style scoped>
.s-node { min-width: 0; display: grid; align-content: start; gap: 7px; }
.s-object { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; gap: 18px; min-width: 0; }
.s-object > .s-wide, .s-object > .s-section { grid-column: 1 / -1; }
.s-section { container-type: inline-size; gap: 0; border: 1px solid var(--schema-border); border-radius: 10px; background: var(--mas-subtle); }
.s-section > .s-label { padding: 12px 16px; border-block-end: 1px solid var(--schema-border); }
.s-section > .s-control { padding: 14px 16px 16px; }
@container (max-width: 640px) { .s-object { grid-template-columns: minmax(0, 1fr); } }
.s-label { display: flex; align-items: start; justify-content: space-between; gap: 12px; overflow-wrap: anywhere; }
.s-label strong { color: var(--mas-secondary-text); font-size: 14px; font-weight: 600; }
.s-section > .s-label strong { color: var(--mas-text); }
.s-label p { color: var(--schema-muted); margin: 2px 0 0; font-size: 12px; line-height: 1.5; }
.s-label a { color: var(--schema-accent); font-size: .82rem; }
.s-required,.s-error { color: var(--mas-danger); }
.s-badge { border-radius: 4px; background: var(--mas-hover); color: var(--mas-primary); margin-inline-start: 8px; padding: 2px 6px; font-size: .75rem; }
.s-badge[data-tone='warning'] { background: var(--mas-warning-bg); color: var(--mas-warning); }
.s-control { display: grid; gap: 8px; min-width: 0; align-items: start; }
.s-control > input:not([type='radio']):not([type='checkbox']),.s-control > textarea,.s-control > select,.s-add > input,.s-add > select,.s-input-with-action > input { width: 100%; max-width: 100%; min-width: 0; min-height: 36px; padding: 7px 10px; border: 1px solid var(--schema-border); border-radius: 7px; background: var(--mas-surface); color: inherit; font: inherit; font-size: 14px; }
.s-control > input[type='color'],.s-control > input[type='date'],.s-control > input[type='time'],.s-control > input[type='datetime-local'] { width: auto; justify-self: start; }
.s-input-with-action { display: flex; align-items: center; gap: 6px; }
.s-control > textarea { min-height: 82px; resize: vertical; }
.s-control > .el-input-number { width: 100%; max-width: 220px; }
.s-control > .el-switch,.s-control > .el-button { justify-self: start; }
.s-stack { display: grid; gap: 10px; }
.s-intersect { display: grid; gap: 18px; min-width: 0; }
.s-repeat { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; align-items: start; padding: 7px; border-radius: 8px; background: var(--mas-subtle); }
.s-operations,.s-add,.s-range { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.s-operations .el-button,.s-add .el-button { margin: 0; }
.s-add > input,.s-add > select { flex: 1 1 10rem; width: auto; min-width: 0; }
.s-table-scroll { max-width: 100%; overflow-x: auto; }
.s-table { width: 100%; border-collapse: collapse; font-size: .9rem; }
.s-table th,.s-table td { padding: 8px; border-block-end: 1px solid var(--schema-border); text-align: start; vertical-align: top; }
.s-table thead th { background: var(--mas-subtle); }
.s-table td { min-width: 8rem; }
.s-tuple { display: flex; flex-wrap: wrap; gap: 10px; }
.s-tuple > .s-node { flex: 1 1 8rem; }
.s-range input { flex: 0 1 22rem; min-width: 0; accent-color: var(--schema-accent); }
.s-radio { display: flex; align-items: center; gap: 8px; font-size: .9rem; }
.s-radio input { accent-color: var(--schema-accent); }
.s-hint,.s-error { margin: 0; color: var(--schema-muted); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.s-hint a { color: var(--schema-accent); }
.s-error { color: var(--mas-danger); }
@media (max-width: 600px) { .s-repeat { grid-template-columns: minmax(0, 1fr); } }
</style>
