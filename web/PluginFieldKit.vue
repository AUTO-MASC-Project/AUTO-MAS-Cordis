<script setup lang="ts">
import { ArrowDown, ArrowRight, ArrowUp, Rank, Refresh } from '@element-plus/icons-vue'
import { ElMessageBox } from 'element-plus'
import 'element-plus/es/components/message-box/style/css'
import { reactive, ref, watch } from 'vue'
import type { FieldOption } from './api'
import { currentValues, useOptionSources, type OptionField } from './field-options'
import FieldOptionSelect from './FieldOptionSelect.vue'
import { tr } from './locale'
import type { KitBlock, KitField, KitSpec, KitTask, KitValue } from './plugin-field-kit'

const props = defineProps<{ spec: KitSpec }>()
type Values = Record<string, KitValue>
// Option source results keyed by `<block index>:<field key>`; a field is queried again only when its source or values change.
const sources = useOptionSources()
const sourceKey = (index: number, field: KitField) => `${index}:${field.key}`
const refreshing = reactive(new Set<number>())

const tasks = reactive(new Map<number, KitTask[]>())
const values = reactive(new Map<number, Values>())
// Keyed by block title, so a redraw keeps what the user collapsed. A title seen for the first time starts as declared.
const collapsed = reactive(new Map<string, boolean>())
const dragging = ref<{ block: number; index: number }>()

watch(() => props.spec, spec => {
  tasks.clear(); values.clear()
  spec.blocks.forEach((block, index) => {
    if (block.type === 'task-list') tasks.set(index, block.items.map(item => ({ ...item })))
    if (block.type === 'fields') {
      values.set(index, { ...block.values })
      if (block.title) {
        if (!collapsed.has(block.title)) collapsed.set(block.title, block.collapsed === true)
      }
      for (const field of block.fields) {
        if (field.source) void sources.load(sourceKey(index, field), field.source, { ...field.sourceValues }, currentValues(block.values[field.key]))
      }
    }
  })
}, { immediate: true })

/** Queries the block's sourced fields again with `refresh: true`, skipping the option cache. */
async function refreshSources(index: number, block: Extract<KitBlock, { type: 'fields' }>) {
  if (refreshing.has(index)) return
  refreshing.add(index)
  try {
    await Promise.all(block.fields.filter(field => field.source).map(field => sources.load(sourceKey(index, field), field.source!,
      { ...field.sourceValues }, currentValues(values.get(index)?.[field.key]), { refresh: true })))
  } finally { refreshing.delete(index) }
}

function optionsOf(field: KitField): FieldOption[] {
  return (field.options ?? []).map(option => typeof option === 'object' ? option : { label: option, value: option })
}

function isSelect(field: KitField) {
  return field.kind === 'select' || field.kind === 'multiselect' || !!field.options || !!field.source
}

function optionField(field: KitField): OptionField {
  return { label: field.label, kind: field.kind === 'multiselect' ? 'multiselect' : 'select', options: optionsOf(field),
    source: field.source, allowCustom: field.allowCustom }
}

/** Fields whose option source says they do not apply are hidden. */
function shownFields(index: number, block: Extract<KitBlock, { type: 'fields' }>) {
  return block.fields.filter(field => !field.source || sources.results[sourceKey(index, field)]?.applicable !== false)
}

function validField(field: KitField, value: unknown) {
  if (field.kind !== 'number') return true
  return typeof value === 'number' && Number.isFinite(value) && (field.min === undefined || value >= field.min) && (field.max === undefined || value <= field.max)
}

function changeTasks(index: number, block: Extract<KitBlock, { type: 'task-list' }>, next: KitTask[]) {
  tasks.set(index, next)
  block.onChange(next.map(item => ({ ...item })))
}

function toggle(index: number, block: Extract<KitBlock, { type: 'task-list' }>, position: number, enabled: boolean) {
  changeTasks(index, block, tasks.get(index)!.map((item, current) => current === position ? { ...item, enabled } : item))
}

function move(index: number, block: Extract<KitBlock, { type: 'task-list' }>, from: number, to: number) {
  const list = [...tasks.get(index)!]
  if (to < 0 || to >= list.length || from === to) return
  const [item] = list.splice(from, 1)
  list.splice(to, 0, item)
  changeTasks(index, block, list)
}

function drop(index: number, block: Extract<KitBlock, { type: 'task-list' }>, to: number) {
  if (dragging.value?.block === index) move(index, block, dragging.value.index, to)
  dragging.value = undefined
}

type KitAction = Extract<KitBlock, { type: 'actions' }>['items'][number]

async function runAction(action: KitAction) {
  if (action.confirm) {
    try { await ElMessageBox.confirm(tr(action.confirm), tr(action.label), { type: 'warning', confirmButtonText: tr('确定'), cancelButtonText: tr('取消') }) } catch { return }
  }
  action.onClick()
}

function setValue(index: number, block: Extract<KitBlock, { type: 'fields' }>, field: KitField, value: unknown) {
  const next = { ...values.get(index), [field.key]: value as Values[string] }
  values.set(index, next)
  block.onChange({ ...next }, block.fields.every(item => validField(item, next[item.key])))
}
</script>

<template>
  <div class="kit">
    <template v-for="(block, index) in spec.blocks" :key="index">
      <section v-if="block.type === 'task-list'" class="kit-tasks" :aria-label="block.title ?? '任务列表'">
        <header v-if="block.title || block.description" class="kit-heading">
          <strong v-if="block.title">{{ tr(block.title) }}</strong>
          <small v-if="block.description">{{ tr(block.description) }}</small>
        </header>
        <ol class="kit-task-list">
          <li v-for="(task, position) in tasks.get(index)" :key="task.id" class="kit-task" :class="{ disabled: !task.enabled, dragging: dragging?.block === index && dragging.index === position }"
            draggable="true" @dragstart="dragging = { block: index, index: position }" @dragend="dragging = undefined"
            @dragover.prevent @drop.prevent="drop(index, block, position)">
            <Rank class="kit-handle" aria-hidden="true" />
            <span class="kit-order">{{ position + 1 }}</span>
            <span class="kit-task-label">{{ task.label }}<small v-if="task.description">{{ task.description }}</small></span>
            <el-switch :model-value="task.enabled" :aria-label="`启用 ${task.label}`" @update:model-value="toggle(index, block, position, $event === true)" />
            <span class="kit-task-actions">
              <el-button :icon="ArrowUp" text size="small" :disabled="position === 0" :aria-label="`上移 ${task.label}`" @click="move(index, block, position, position - 1)" />
              <el-button :icon="ArrowDown" text size="small" :disabled="position === tasks.get(index)!.length - 1" :aria-label="`下移 ${task.label}`" @click="move(index, block, position, position + 1)" />
            </span>
          </li>
        </ol>
      </section>

      <section v-else-if="block.type === 'fields'" class="form-section kit-fields">
        <button v-if="block.title" type="button" class="form-section-header" :aria-expanded="!collapsed.get(block.title)" @click="collapsed.set(block.title, !collapsed.get(block.title))">
          <ArrowRight class="form-section-chevron" aria-hidden="true" />
          <span class="form-section-title"><strong>{{ tr(block.title) }}</strong><small v-if="block.description">{{ tr(block.description) }}</small></span>
        </button>
        <div v-show="!block.title || !collapsed.get(block.title)" class="form-fields kit-field-grid">
          <label v-for="field in shownFields(index, block)" :key="field.key" class="kit-field" :class="{ 'kit-field-switch': field.kind === 'boolean' }">
            <span class="kit-field-label">{{ tr(field.label) }}</span>
            <el-switch v-if="field.kind === 'boolean'" :model-value="values.get(index)?.[field.key] === true" :disabled="block.disabled" @update:model-value="setValue(index, block, field, $event === true)" />
            <FieldOptionSelect v-else-if="isSelect(field)" :field="optionField(field)" :model-value="values.get(index)?.[field.key]"
              :stored="block.values[field.key]" :result="field.source ? sources.results[sourceKey(index, field)] : undefined"
              :loading="Boolean(field.source && sources.loading[sourceKey(index, field)])" :clearable="field.clearable === true"
              :disabled="block.disabled" @update:model-value="setValue(index, block, field, $event)" />
            <el-input-number v-else-if="field.kind === 'number'" :model-value="values.get(index)?.[field.key] as number | undefined" :min="field.min" :max="field.max"
              controls-position="right" :disabled="block.disabled" @update:model-value="setValue(index, block, field, $event ?? undefined)" />
            <el-input v-else :model-value="String(values.get(index)?.[field.key] ?? '')" :placeholder="field.placeholder" :maxlength="field.maxLength"
              :disabled="block.disabled" @update:model-value="setValue(index, block, field, $event)" />
            <small v-if="field.hint" class="field-hint">{{ tr(field.hint) }}</small>
          </label>
          <div v-if="block.fields.some(field => field.source)" class="kit-option-refresh">
            <el-button :icon="Refresh" size="small" text :loading="refreshing.has(index)" @click="refreshSources(index, block)">
              {{ tr(refreshing.has(index) ? '正在刷新选项…' : '刷新选项') }}</el-button>
          </div>
        </div>
      </section>

      <el-alert v-else-if="block.type === 'notice'" class="kit-notice" :title="block.text" :type="block.tone ?? 'info'" :closable="false" show-icon />

      <div v-else-if="block.type === 'actions'" class="kit-actions">
        <el-button v-for="action in block.items" :key="action.label" :type="action.primary ? 'primary' : undefined" :disabled="action.disabled"
          :loading="action.loading" @click="runAction(action)">{{ tr(action.label) }}</el-button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.kit { display: flex; flex-direction: column; gap: 12px; width: 100%; min-width: 0; }
.kit-heading { display: flex; flex-direction: column; gap: 2px; margin-bottom: 8px; }
.kit-heading strong { font-size: 14px; }
.kit-heading small { color: var(--muted); font-size: 12px; }
.kit-task-list { margin: 0; padding: 0; list-style: none; border: 1px solid var(--mas-border); border-radius: 10px; overflow: hidden; }
.kit-task { display: flex; align-items: center; gap: 10px; min-height: 46px; padding: 6px 10px; background: var(--mas-surface); transition: background .15s ease, opacity .15s ease; }
.kit-task + .kit-task { border-top: 1px solid var(--mas-border); }
.kit-task:hover { background: var(--mas-hover); }
.kit-task.dragging { opacity: .45; }
.kit-task.disabled .kit-task-label { color: var(--muted); }
.kit-handle { flex: none; width: 15px; height: 15px; color: var(--muted); cursor: grab; }
.kit-order { flex: none; display: grid; place-items: center; width: 22px; height: 22px; border-radius: 6px; background: var(--mas-selected); color: var(--mas-primary); font-size: 12px; font-weight: 600; }
.kit-task-label { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.kit-task-label small { display: block; color: var(--muted); font-size: 12px; }
.kit-task-actions { display: flex; flex: none; }
.kit-task-actions .el-button + .el-button { margin-left: 0; }
.kit-fields { margin: 0; }
.kit-field-grid { gap: 12px 18px; padding: 12px 16px 14px; }
.kit-field { display: flex; min-width: 0; flex-direction: column; gap: 6px; }
.kit-field-switch { flex-direction: row; align-items: center; justify-content: flex-start; flex-wrap: wrap; gap: 6px 12px; align-self: center; }
.kit-fields { container-type: inline-size; }
@container (max-width: 640px) {
  .kit-field-grid { grid-template-columns: minmax(0, 1fr); }
}
.kit-field-label { color: var(--mas-secondary-text); font-size: 13px; font-weight: 600; }
.kit-field .el-select, .kit-field .el-input-number { width: 100%; }
.kit-option-refresh { grid-column: 1 / -1; display: flex; justify-content: flex-end; }
.kit-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.kit-actions .el-button + .el-button { margin-left: 0; }
</style>
