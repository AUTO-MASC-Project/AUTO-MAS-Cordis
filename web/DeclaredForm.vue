<script setup lang="ts">
/** The control of `form` fields: draws the blocks a form source describes and keeps only what was changed (docs/contracts/ui.md §2.6). */
import { ArrowRight, Refresh } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import 'element-plus/es/components/message-box/style/css'
import { computed, reactive, ref, watch } from 'vue'
import { visibleFields, type Field } from '../server/fields'
import {
  blockChanges, blockIssues, blockTasks, blockValues, changeField, changesRevision, changeTasks, formChanges, formText, isRecord,
  type FieldForm, type FormAction, type FormBlock, type FormTask,
} from '../server/field-forms'
import { act, errorMessage } from './api'
import DeclaredFields from './DeclaredFields.vue'
import { useFormSource, type DeclaredProps } from './form-source'
import { tr } from './locale'
import OrderedRows from './OrderedRows.vue'

type FieldsBlock = Extract<FormBlock, { type: 'fields' }>
type TasksBlock = Extract<FormBlock, { type: 'tasks' }>
const props = defineProps<DeclaredProps>()
const emit = defineEmits<{ 'update:modelValue': [value: string]; validity: [valid: boolean] }>()

const { data: form, loading, error, waiting, values: inputs, load } = useFormSource<FieldForm>(props, (next, manual) => {
  // Changes made for other contents would be refused on save.
  const revision = changesRevision(props.modelValue)
  if (props.readonly || revision === undefined || revision === next.revision) return
  emit('update:modelValue', '')
  if (manual) ElMessage.info(tr('内容已变更，未保存的修改已丢弃。'))
})
const changes = computed(() => formChanges(props.modelValue))
const collapsed = reactive<Record<string, boolean>>({})
const open = (block: FieldsBlock) => !block.title || !(collapsed[block.key] ?? block.collapsed === true)

function commit(next: Record<string, unknown>) {
  if (!props.readonly) emit('update:modelValue', formText(next, form.value?.revision, props.stored))
}
const shown = (block: FieldsBlock) => visibleFields(block.fields, blockValues(block, changes.value))
const changed = (block: FieldsBlock) => block.fields.filter(field => Object.hasOwn(blockChanges(changes.value, block.key), field.key))
const issues = (block: FieldsBlock) => Object.fromEntries(blockIssues(block, changes.value).map(issue => [issue.key, issue.message]))
const marks = (block: FieldsBlock) => block.overrides ? Object.fromEntries(changed(block).map(field => [field.key, block.overrides!.hint])) : {}
function summary(block: FieldsBlock) {
  const parts: string[] = []
  if (block.status) parts.push(tr(blockValues(block, changes.value)[block.status] === true ? '已启用' : '未启用'))
  if (block.overrides && changed(block).length) parts.push(`${tr('已覆盖：')}${changed(block).map(field => tr(field.label)).join('、')}`)
  if (block.description) parts.push(tr(block.description))
  return parts.join(' · ')
}
function setField(block: FieldsBlock, field: Field, value: unknown) {
  commit(changeField(changes.value, block, field.key, value, props.stored))
}
function drop(block: FieldsBlock) {
  const { [block.key]: _dropped, ...rest } = changes.value
  commit(rest)
}
function moveTask(block: TasksBlock, from: number, to: number) {
  const tasks = [...blockTasks(block, changes.value)]
  tasks.splice(to, 0, ...tasks.splice(from, 1))
  commit(changeTasks(changes.value, block, tasks, props.stored))
}
function toggleTask(block: TasksBlock, id: string, enabled: boolean) {
  commit(changeTasks(changes.value, block, blockTasks(block, changes.value).map(task => task.id === id ? { ...task, enabled } : task), props.stored))
}
const taskRows = (tasks: FormTask[]) => tasks.map(task => ({ ...task, key: task.id, off: !task.enabled }))

const valid = computed(() => !form.value?.blocks.some(block => block.type === 'fields' && blockIssues(block, changes.value).length))
watch(valid, value => emit('validity', value), { immediate: true })

const actionValues = reactive<Record<string, Record<string, unknown>>>({})
const running = ref<string>()
const actionKey = (block: number, index: number) => `${block}:${index}`
function setActionValue(key: string, field: Field, value: unknown) { actionValues[key] = { ...actionValues[key], [field.key]: value } }
function incomplete(action: FormAction, key: string) {
  return action.fields?.some(field => {
    const value = actionValues[key]?.[field.key]
    return field.required && (value === undefined || value === null || value === '')
  }) === true
}
async function run(action: FormAction, key: string) {
  if (running.value) return
  if (action.confirm) {
    try { await ElMessageBox.confirm(tr(action.confirm), tr(action.label), { type: 'warning', confirmButtonText: tr('确定'), cancelButtonText: tr('取消') }) } catch { return }
  }
  running.value = key
  try {
    const result = await act(action.id, { ...inputs.value, ...action.input, ...actionValues[key] })
    ElMessage.success(isRecord(result) && typeof result.message === 'string' ? result.message : tr('操作已完成'))
    delete actionValues[key]
    await load()
  } catch (cause) {
    ElMessage.error(errorMessage(cause))
  } finally {
    running.value = undefined
  }
}
</script>

<template>
  <div class="declared-form" :aria-busy="loading">
    <p v-if="waiting" class="declared-empty">{{ tr('请先选择要编辑的内容。') }}</p>
    <div v-else-if="error" class="declared-error">
      <el-alert :title="error" type="error" :closable="false" show-icon />
      <el-button size="small" :icon="Refresh" @click="load()">{{ tr('重试') }}</el-button>
    </div>
    <p v-else-if="!form" class="declared-empty" role="status">{{ tr('正在读取…') }}</p>
    <template v-else>
      <template v-for="(block, index) in form.blocks" :key="'key' in block ? block.key : index">
        <el-alert v-if="block.type === 'notice'" :title="tr(block.text)" :type="block.tone ?? 'info'" :closable="false" show-icon />
        <template v-else-if="block.type === 'actions'">
          <div v-if="!readonly" class="declared-actions">
            <div v-for="(action, position) in block.items" :key="position" class="declared-action">
              <DeclaredFields v-if="action.fields?.length" :fields="action.fields" :values="actionValues[actionKey(index, position)] ?? {}" :inputs="inputs"
                :readonly="action.disabled === true" @change="(field, value) => setActionValue(actionKey(index, position), field, value)" />
              <el-button :type="action.primary ? 'primary' : undefined" :loading="running === actionKey(index, position)"
                :disabled="action.disabled || running !== undefined || incomplete(action, actionKey(index, position))"
                @click="run(action, actionKey(index, position))">{{ tr(action.label) }}</el-button>
            </div>
          </div>
        </template>
        <section v-else-if="block.type === 'tasks'" :aria-label="tr(block.title ?? '任务列表')">
          <header v-if="block.title || block.description" class="declared-heading">
            <strong v-if="block.title">{{ tr(block.title) }}</strong><small v-if="block.description">{{ tr(block.description) }}</small>
          </header>
          <OrderedRows v-if="block.items.length" :rows="taskRows(blockTasks(block, changes))" :readonly="readonly" @move="(from, to) => moveTask(block, from, to)">
            <template #default="{ row }">{{ row.label }}<small v-if="row.description" class="declared-detail">{{ row.description }}</small></template>
            <template #controls="{ row }">
              <el-switch :model-value="row.enabled" :disabled="readonly" :aria-label="`启用 ${row.label}`" @update:model-value="toggleTask(block, row.id, $event === true)" />
            </template>
          </OrderedRows>
          <p v-else class="declared-empty">{{ tr(block.empty ?? '没有任务') }}</p>
        </section>
        <section v-else class="form-section declared-section">
          <button v-if="block.title" type="button" class="form-section-header" :aria-expanded="open(block)" @click="collapsed[block.key] = open(block)">
            <ArrowRight class="form-section-chevron" aria-hidden="true" />
            <span class="form-section-title"><strong>{{ tr(block.title) }}</strong><small v-if="summary(block)">{{ summary(block) }}</small></span>
          </button>
          <div v-if="open(block)" class="declared-body">
            <DeclaredFields :fields="shown(block)" :values="blockValues(block, changes)" :stored="block.values" :inputs="inputs" :readonly="readonly"
              :issues="issues(block)" :marks="marks(block)" @change="(field, value) => setField(block, field, value)" />
            <el-button v-if="block.overrides && changed(block).length && !readonly" size="small" @click="drop(block)">{{ tr(block.overrides.reset) }}</el-button>
          </div>
        </section>
      </template>
      <div v-if="form.reload"><el-button size="small" :icon="Refresh" :loading="loading" @click="load(true)">{{ tr(form.reload) }}</el-button></div>
    </template>
  </div>
</template>

<style scoped>
.declared-form { display: flex; flex-direction: column; gap: 12px; width: 100%; min-width: 0; line-height: 1.5; }
.declared-empty { margin: 0; color: var(--muted); font-size: 13px; }
.declared-error { display: flex; align-items: center; gap: 9px; }
.declared-heading { display: flex; flex-direction: column; gap: 2px; margin-bottom: 8px; }
.declared-heading strong { font-size: 14px; }
.declared-heading small, .declared-detail { color: var(--muted); font-size: 12px; }
.declared-detail { display: block; }
.declared-section { margin: 0; }
.declared-body { display: flex; flex-direction: column; align-items: flex-start; gap: 12px; padding: 12px 16px 14px; }
.declared-actions, .declared-action { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px; }
.declared-action .declared-fields { width: 260px; max-width: 100%; }
</style>
