<script setup lang="ts">
/** The control of `list` fields: items the user adds, copies, sorts and configures, described by a form source (docs/contracts/ui.md §2.6). */
import { ArrowRight, CopyDocument, Delete, Plus, Refresh } from '@element-plus/icons-vue'
import { computed, reactive, ref, watch } from 'vue'
import {
  itemFields, itemIssues, itemValue, listItems, listText, setItemValue, unusedOptions,
  type FieldList, type ListItem, type ListItemField, type ListItemType,
} from '../server/field-forms'
import DeclaredFields from './DeclaredFields.vue'
import { useFormSource, type DeclaredProps } from './form-source'
import { tr, trf } from './locale'
import OrderedRows from './OrderedRows.vue'

type Entry = { key: string; item: ListItem }
const props = defineProps<DeclaredProps>()
const emit = defineEmits<{ 'update:modelValue': [value: string]; validity: [valid: boolean] }>()
const { data: list, loading, error, waiting, values: inputs, load } = useFormSource<FieldList>(props)

const entries = ref<Entry[]>([])
const broken = ref(false)
const expanded = reactive(new Set<string>())
const adding = ref('')
// Stored passwords by entry and field: they are never shown, only kept, replaced or removed.
const savedSecrets = new Map<string, unknown>()
const typedSecrets = reactive(new Set<string>())
const secretKey = (entry: Entry, field: ListItemField) => `${entry.key}/${field.key}`
let count = 0
let emitted: string | undefined
const entryOf = (item: ListItem): Entry => ({ key: String(++count), item })

watch(() => props.modelValue, value => {
  if (value === emitted) return
  emitted = value
  const items = listItems(value)
  broken.value = items === undefined
  savedSecrets.clear()
  typedSecrets.clear()
  expanded.clear()
  entries.value = (items ?? []).map(entryOf)
}, { immediate: true })

function commit(next: Entry[]) {
  if (props.readonly) return
  entries.value = next
  broken.value = false
  emitted = listText(next.map(entry => entry.item))
  emit('update:modelValue', emitted)
}
function update(entry: Entry, item: ListItem) {
  commit(entries.value.map(current => current.key === entry.key ? { ...current, item } : current))
}

const types = computed(() => new Map(list.value?.types.map(type => [type.name, type])))
const max = computed(() => list.value?.max ?? Infinity)
const full = computed(() => entries.value.length >= max.value)
const rows = computed(() => entries.value.map(entry => {
  const type: ListItemType | undefined = types.value.get(entry.item.name)
  const name = type ? tr(type.label) : trf('{name}（当前选择不可用）', { name: entry.item.name })
  return { ...entry, type, name, label: entry.item.label || name, off: list.value?.toggle === true && entry.item.enabled === false }
}))
type Row = typeof rows.value[number]

function add() {
  const type = types.value.get(adding.value)
  if (!type) return
  const copies = Math.min(type.copies ?? 1, max.value - entries.value.length)
  const added = Array.from({ length: copies }, () => entryOf({ name: type.name, ...list.value?.toggle ? { enabled: true } : {} }))
  if (added[0]) expanded.add(added[0].key)
  adding.value = ''
  commit([...entries.value, ...added])
}
function copy(index: number) {
  const source = entries.value[index]
  const entry = entryOf(JSON.parse(JSON.stringify(source.item)))
  for (const field of types.value.get(source.item.name)?.fields ?? []) {
    const from = secretKey(source, field)
    if (typedSecrets.has(from)) typedSecrets.add(secretKey(entry, field))
    if (savedSecrets.has(from)) savedSecrets.set(secretKey(entry, field), savedSecrets.get(from))
  }
  const next = [...entries.value]
  next.splice(index + 1, 0, entry)
  commit(next)
}
function move(from: number, to: number) {
  const next = [...entries.value]
  next.splice(to, 0, ...next.splice(from, 1))
  commit(next)
}
function toggleOpen(key: string) { if (!expanded.delete(key)) expanded.add(key) }

const hidesSecret = (row: Row, field: ListItemField) => field.kind === 'password' && !typedSecrets.has(secretKey(row, field))
/** A stored password is only marked as saved; what the user types here is shown to them. */
function shownFields(row: Row): ListItemField[] {
  return row.type ? itemFields(row.type, row.item).map(field => {
    if (field.kind !== 'password') return field
    const stored = savedSecrets.get(secretKey(row, field)) ?? (hidesSecret(row, field) ? itemValue(row.item, field) : undefined)
    if (stored === undefined) return field
    return { ...field, saved: true, ...field.reveal && { reveal: { source: field.reveal.source, input: { ...field.reveal.input, value: stored } } } }
  }) : []
}
function shownValues(row: Row) {
  return Object.fromEntries((row.type?.fields ?? []).map(field => [field.key, hidesSecret(row, field) ? undefined : itemValue(row.item, field)]))
}
function setValue(row: Row, field: ListItemField, value: unknown) {
  if (field.kind === 'password') {
    const key = secretKey(row, field)
    const current = itemValue(row.item, field)
    if (hidesSecret(row, field) && current !== undefined) savedSecrets.set(key, current)
    if (value === '' || value === undefined) {
      typedSecrets.delete(key)
      return update(row, setItemValue(row.item, field, savedSecrets.get(key)))
    }
    typedSecrets.add(key)
  }
  update(row, setItemValue(row.item, field, value === null || (value === '' && !field.allowEmpty) ? undefined : value))
}
function dropSecret(row: Row, field: ListItemField) {
  savedSecrets.delete(secretKey(row, field))
  typedSecrets.delete(secretKey(row, field))
  const current = entries.value.find(entry => entry.key === row.key)
  if (current) update(current, setItemValue(current.item, field, undefined))
}
function rename(row: Row, label: string) {
  const { label: _label, ...rest } = row.item
  update(row, label.trim() ? { ...rest, label } : rest)
}
function dropOption(row: Row, name: string) {
  const { options, ...rest } = row.item
  const kept = Object.fromEntries(Object.entries(options ?? {}).filter(([key]) => key !== name))
  update(row, Object.keys(kept).length ? { ...rest, options: kept } : rest)
}

const issuesOf = (row: Row) => row.type ? Object.fromEntries(itemIssues(row.type, row.item).map(issue => [issue.key, issue.message])) : {}
/** Saved items are not judged again: a project update must not stop the rest of the form from being saved. */
const savedItems = computed(() => new Set((listItems(props.stored) ?? []).map(item => JSON.stringify(item))))
const valid = computed(() => !broken.value && rows.value.every(row => savedItems.value.has(JSON.stringify(row.item)) || !Object.keys(issuesOf(row)).length))
watch(valid, value => emit('validity', value), { immediate: true })
</script>

<template>
  <div class="declared-list" :aria-busy="loading">
    <p v-if="waiting" class="list-empty">{{ tr('请先选择要编辑的内容。') }}</p>
    <div v-else-if="error" class="list-error">
      <el-alert :title="error" type="error" :closable="false" show-icon />
      <el-button size="small" :icon="Refresh" @click="load()">{{ tr('重试') }}</el-button>
    </div>
    <p v-else-if="!list" class="list-empty" role="status">{{ tr('正在读取…') }}</p>
    <template v-else>
      <el-alert v-if="list.notice" :title="tr(list.notice.text)" :type="list.notice.tone ?? 'info'" :closable="false" show-icon />
      <div v-if="broken" class="list-error">
        <el-alert :title="tr('已保存的内容格式不正确，无法显示。')" type="error" :closable="false" show-icon />
        <el-button v-if="!readonly" size="small" @click="commit([])">{{ tr('清空') }}</el-button>
      </div>
      <template v-else-if="list.types.length">
        <OrderedRows v-if="rows.length" :rows="rows" :readonly="readonly" @move="move">
          <template #default="{ row }">
            <button type="button" class="list-open" :aria-expanded="expanded.has(row.key)" @click="toggleOpen(row.key)">
              <ArrowRight class="list-chevron" aria-hidden="true" />
              <span>{{ row.label }}<small v-if="row.item.label" class="list-detail">{{ row.name }}</small>
                <small v-if="Object.keys(issuesOf(row)).length" class="list-issue">{{ Object.values(issuesOf(row))[0] }}</small></span>
            </button>
          </template>
          <template #controls="{ row, index }">
            <el-switch v-if="list.toggle" :model-value="row.item.enabled !== false" :disabled="readonly" :aria-label="`启用 ${row.label}`"
              @update:model-value="update(row, { ...row.item, enabled: $event === true })" />
            <el-button :icon="CopyDocument" text size="small" :disabled="readonly || full" :aria-label="`复制 ${row.label}`" @click="copy(index)" />
            <el-button :icon="Delete" text size="small" :disabled="readonly" :aria-label="`删除 ${row.label}`" @click="commit(entries.filter(entry => entry.key !== row.key))" />
          </template>
          <template #below="{ row }">
            <div v-if="expanded.has(row.key)" class="list-body">
              <p v-if="row.type?.description" class="list-empty">{{ tr(row.type.description) }}</p>
              <label v-if="list.rename" class="list-rename"><span>{{ tr('显示名称') }}</span>
                <el-input :model-value="row.item.label ?? ''" :maxlength="list.rename" :placeholder="row.name" :disabled="readonly" @update:model-value="rename(row, $event)" /></label>
              <DeclaredFields v-if="row.type?.fields?.length" :fields="shownFields(row)" :values="shownValues(row)" :inputs="inputs" :readonly="readonly"
                :issues="issuesOf(row)" @change="(field, value) => setValue(row, field, value)" @clearing="dropSecret(row, $event)" />
              <p v-else-if="row.type" class="list-empty">{{ tr('没有可设置的选项') }}</p>
              <template v-if="row.type && !readonly">
                <el-button v-for="name in unusedOptions(row.type, row.item)" :key="name" size="small" type="danger" plain @click="dropOption(row, name)">
                  {{ trf('删除当前不可用选项：{name}', { name }) }}</el-button>
              </template>
            </div>
          </template>
        </OrderedRows>
        <p v-else class="list-empty">{{ tr(list.empty ?? '列表为空') }}</p>
        <div v-if="!readonly" class="list-add">
          <el-select v-model="adding" :placeholder="tr('选择要添加的项目')" :aria-label="tr('选择要添加的项目')" filterable :disabled="full">
            <el-option v-for="type in list.types" :key="type.name" :label="tr(type.label)" :value="type.name" />
          </el-select>
          <el-button :icon="Plus" :disabled="!adding || full" @click="add">{{ tr('添加') }}</el-button>
          <template v-if="!rows.length">
            <el-button v-for="fill in list.fills" :key="fill.label" @click="commit(fill.items.slice(0, max).map(entryOf))">{{ tr(fill.label) }}</el-button>
          </template>
        </div>
        <p v-if="full" class="list-empty">{{ trf('最多 {max} 项', { max: String(max) }) }}</p>
      </template>
    </template>
  </div>
</template>

<style scoped>
.declared-list { display: flex; flex-direction: column; gap: 10px; width: 100%; min-width: 0; line-height: 1.5; }
.list-empty { margin: 0; color: var(--muted); font-size: 13px; }
.list-error { display: flex; align-items: center; gap: 9px; }
.list-open { display: flex; align-items: center; gap: 8px; width: 100%; padding: 4px 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.list-open:focus-visible { outline: 2px solid var(--mas-primary); outline-offset: 2px; border-radius: 4px; }
.list-chevron { flex: none; width: 13px; height: 13px; color: var(--mas-primary); transition: transform .15s ease; }
.list-open[aria-expanded='true'] .list-chevron { transform: rotate(90deg); }
.list-detail { margin-left: 8px; color: var(--muted); font-size: 12px; }
.list-issue { display: block; color: var(--el-color-danger); font-size: 12px; }
.list-body { display: flex; flex-direction: column; align-items: flex-start; gap: 12px; padding: 12px 16px 14px; border-top: 1px dashed var(--mas-border); background: var(--mas-subtle); }
.list-rename { display: flex; flex-direction: column; gap: 6px; width: 320px; max-width: 100%; color: var(--mas-secondary-text); font-size: 13px; font-weight: 600; }
.list-add { display: flex; flex-wrap: wrap; gap: 8px; }
.list-add .el-select { flex: 0 1 300px; }
.list-add .el-button + .el-button { margin-left: 0; }
</style>
