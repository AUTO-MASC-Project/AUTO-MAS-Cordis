<script setup lang="ts">
/** The fields inside a declared form or list item. The parent owns the values and decides which fields are shown. */
import { Refresh } from '@element-plus/icons-vue'
import { ElCheckbox } from 'element-plus'
import 'element-plus/es/components/checkbox/style/css'
import { computed, onMounted, ref, watch } from 'vue'
import { fieldKinds } from '../server/fields'
import type { ListItemField } from '../server/field-forms'
import type { Field } from './api'
import { currentValues, useOptionSources, type FormValue } from './field-options'
import FieldInput from './FieldInput.vue'
import { tr } from './locale'

const props = defineProps<{
  fields: ListItemField[]
  values: Record<string, unknown>
  /** Values kept on save even when their source no longer offers them. */
  stored?: Record<string, unknown>
  /** What the surrounding form submits to option sources: its inputs, scriptId and accountId. */
  inputs: Record<string, unknown>
  readonly: boolean
  /** Issues per field key. */
  issues?: Record<string, string>
  /** Notes per field key, e.g. that a value overrides the template. */
  marks?: Record<string, string>
}>()
const emit = defineEmits<{ change: [field: ListItemField, value: unknown]; clearing: [field: ListItemField] }>()
const sources = useOptionSources()
const refreshing = ref(false)

const shown = computed(() => props.fields.filter(field => sources.results[field.key]?.applicable !== false))
const sourced = computed(() => props.fields.filter(field => field.source))
const inherited = (field: ListItemField) => field.allowEmpty === true && props.values[field.key] === undefined
/** Several controls share a label only as a group; a single control is labelled directly. */
const grouped = (field: ListItemField) => field.allowEmpty === true || field.kind === 'multiselect' || field.kind === 'password'
  || (field.kind === 'boolean' && field.inherit !== undefined)

function control(field: ListItemField): Field {
  const { path: _path, allowEmpty: _allowEmpty, ...rest } = field
  return { ...rest, readonly: props.readonly || rest.readonly || (rest.kind === 'multiselect' && inherited(field)) }
}
function value(field: ListItemField): FormValue {
  return (props.values[field.key] ?? (field.kind === 'multiselect' && inherited(field) ? field.default : undefined)) as FormValue
}
function sourceValues(field: ListItemField) {
  const { scriptId, accountId } = props.inputs
  const own = (key: string) => props.values[key] ?? props.fields.find(item => item.key === key)?.default ?? props.inputs[key]
  return { scriptId, accountId, ...Object.fromEntries([...field.sourceBy ? [field.sourceBy] : [], ...field.sourceInputs ?? []].map(key => [key, own(key)])) }
}
function load(options: { refresh?: boolean } = {}) {
  return Promise.all(sourced.value.map(field => sources.load(field.key, field.source!, sourceValues(field), currentValues(props.values[field.key]), options)))
}
async function refreshOptions() {
  refreshing.value = true
  try { await load({ refresh: true }) } finally { refreshing.value = false }
}
watch(() => JSON.stringify(sourced.value.map(field => [field.key, field.source, sourceValues(field)])), () => load())
onMounted(() => load())
</script>

<template>
  <div class="declared-fields">
    <component :is="grouped(field) ? 'div' : 'label'" v-for="field in shown" :key="field.key" class="declared-field" :role="grouped(field) ? 'group' : undefined"
      :aria-label="grouped(field) ? tr(field.label) : undefined"
      :class="{ 'declared-switch': field.kind === 'boolean' && field.inherit === undefined, 'declared-wide': fieldKinds[field.kind ?? 'text']?.wide }">
      <span class="declared-label">{{ tr(field.label) }}
        <el-checkbox v-if="field.allowEmpty" size="small" :model-value="inherited(field)" :disabled="readonly"
          @update:model-value="emit('change', field, $event ? undefined : field.default ?? (field.kind === 'multiselect' ? [] : ''))">{{ tr('沿用默认') }}</el-checkbox>
      </span>
      <FieldInput :field="control(field)" :model-value="value(field)" :stored="stored?.[field.key]" :result="sources.results[field.key]"
        :loading="Boolean(sources.loading[field.key])" :clearable="!field.required" :script-id="inputs.scriptId as string | undefined"
        :account-id="inputs.accountId as string | undefined" @update:model-value="emit('change', field, $event)"
        @clearing="cleared => { if (cleared) emit('clearing', field) }" />
      <small v-if="issues?.[field.key]" class="declared-issue" role="alert">{{ issues[field.key] }}</small>
      <small v-if="marks?.[field.key]" class="declared-mark">{{ tr(marks[field.key]) }}</small>
      <small v-if="field.hint" class="field-hint">{{ tr(field.hint) }}</small>
    </component>
    <div v-if="sourced.length" class="declared-refresh">
      <el-button :icon="Refresh" size="small" text :loading="refreshing" @click="refreshOptions">{{ tr(refreshing ? '正在刷新选项…' : '刷新选项') }}</el-button>
    </div>
  </div>
</template>

<style scoped>
.declared-fields { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 240px), 1fr)); align-items: start; gap: 12px 18px; width: 100%; line-height: 1.5; }
.declared-field { display: flex; min-width: 0; flex-direction: column; gap: 6px; }
.declared-switch { flex-flow: row wrap; align-items: center; gap: 6px 12px; align-self: center; }
.declared-wide, .declared-refresh { grid-column: 1 / -1; }
.declared-label { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0 10px; color: var(--mas-secondary-text); font-size: 13px; font-weight: 600; }
.declared-label .el-checkbox { height: 20px; }
.declared-field :deep(.el-select), .declared-field :deep(.el-input-number) { width: 100%; }
.declared-field .field-hint { flex-basis: auto; margin-top: 0; }
.declared-issue { color: var(--el-color-danger); font-size: 12px; }
.declared-mark { color: var(--mas-primary); font-size: 12px; }
.declared-refresh { display: flex; justify-content: flex-end; }
</style>
