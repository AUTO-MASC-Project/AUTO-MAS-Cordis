<script setup lang="ts">
import { ElAlert, ElInput, ElInputNumber, ElOption, ElSelect, ElSwitch } from 'element-plus'
import { computed, ref, watch } from 'vue'
import { errorMessage, query, type FieldValue, type Option } from '../api'

type TaskField = { key: string; label: string; kind: 'boolean' | 'number' | 'text' | 'select'; value: FieldValue; min?: number; max?: number; options?: Option[] }
type Task = { key: string; label: string; fields: TaskField[]; note?: string }
type TaskSettings = { tasks: Task[]; legacy?: boolean; stageServer?: string }
type Settings = Record<string, Record<string, FieldValue>>

const props = defineProps<{ scriptId: string; accountId?: string; businessOnly?: boolean; modelValue?: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const settings = ref<TaskSettings>()
const loading = ref(false)
const error = ref('')
const draft = computed(() => readSettings(props.modelValue))
const tasks = computed(() => (settings.value?.tasks ?? []).map(task => {
  const enable = task.fields.find(field => field.key === 'enable' && field.kind === 'boolean')
  return { ...task, enabled: enable ? fieldValue(task, enable) === true : undefined }
}))
let saved: Settings = {}
const stageOptions = ref<Option[]>([])
const stageLoading = ref(false)
const stageHint = ref('')
const stageServer = computed(() => {
  if (!settings.value?.tasks.some(task => task.key === 'Fight' && task.fields.some(field => field.key === 'stage'))) return
  return String(draft.value?.StartUp?.client_type ?? settings.value.stageServer ?? 'Official')
})
watch(stageServer, async (server, _, onCleanup) => {
  stageOptions.value = []
  stageHint.value = ''
  stageLoading.value = !!server
  if (!server) return
  const request = new AbortController()
  onCleanup(() => request.abort())
  try {
    const data = await query('maa.stage.options', { server }, request.signal) as { options: Option[]; stale: boolean }
    if (request.signal.aborted) return
    stageOptions.value = data.options
    if (data.stale) stageHint.value = '活动关卡暂时无法更新，仍可选择常驻关卡或输入关卡码。'
  } catch {
    if (!request.signal.aborted) stageHint.value = '无法读取关卡列表，可输入自定义关卡码。'
  } finally {
    if (!request.signal.aborted) stageLoading.value = false
  }
})

function fieldMaximum(field: TaskField) {
  if (field.key !== 'series' || !stageServer.value) return field.max
  return Math.min(field.max ?? 10, ['Official', 'Bilibili'].includes(stageServer.value) ? 10 : 6)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isScalar(value: unknown): value is FieldValue {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}

function readSettings(value?: string): Settings | null {
  if (!value?.trim()) return {}
  try {
    const data: unknown = JSON.parse(value)
    if (isRecord(data) && Object.values(data).every(task => isRecord(task) && Object.values(task).every(isScalar))) {
      return data as Settings
    }
  } catch {
    return null
  }
  return null
}

watch(() => [props.scriptId, props.accountId, props.businessOnly] as const, async ([scriptId, accountId, businessOnly], _, onCleanup) => {
  const request = new AbortController()
  onCleanup(() => request.abort())
  settings.value = undefined
  error.value = ''
  loading.value = true
  saved = draft.value ?? {}
  try {
    const result = await query('maa.task.settings', { scriptId, accountId, businessOnly: businessOnly === true }, request.signal)
    if (request.signal.aborted) return
    if (!isRecord(result) || !Array.isArray(result.tasks)) {
      error.value = '无法读取 MAA 任务设置。'
      return
    }
    settings.value = result as TaskSettings
  } catch (cause) {
    if (!request.signal.aborted) error.value = errorMessage(cause)
  } finally {
    if (!request.signal.aborted) loading.value = false
  }
}, { immediate: true })

function fieldValue(task: Task, field: TaskField) {
  const values = draft.value?.[task.key]
  return values && Object.hasOwn(values, field.key) ? values[field.key] : field.value
}

function updateField(task: Task, field: TaskField, value: unknown) {
  if (!draft.value || !isScalar(value) || value === fieldValue(task, field)) return
  const values = { ...draft.value[task.key], [field.key]: value }
  if (value === field.value && !Object.hasOwn(saved[task.key] ?? {}, field.key)) delete values[field.key]

  const next = { ...draft.value, [task.key]: values }
  if (!Object.keys(values).length) delete next[task.key]
  emit('update:modelValue', Object.keys(next).length ? JSON.stringify(next) : '')
}
</script>

<template>
  <section class="maa-settings" role="region" aria-label="MAA 任务设置" :aria-busy="loading">
    <p class="maa-settings-hint">改动只应用到此账号的运行。</p>
    <p v-if="settings?.legacy" class="maa-settings-hint">此账号沿用旧版设置。编辑并保存后将使用可视化任务设置。</p>
    <ElAlert v-if="error || draft === null" type="error" :title="error || '无法编辑已保存的 MAA 任务设置。'" :closable="false" show-icon />
    <p v-else-if="loading" class="maa-settings-hint" role="status">正在读取任务设置…</p>
    <div v-if="tasks.length" class="maa-task-list">
      <details v-for="task in tasks" :key="task.key" class="maa-task" open>
        <summary>
          <span>{{ task.label }}</span>
          <span v-if="task.enabled !== undefined" class="maa-task-state">{{ task.enabled ? '已启用' : '未启用' }}</span>
        </summary>
        <p v-if="task.note" class="maa-settings-hint">{{ task.note }}</p>
        <div v-if="task.fields.length" class="maa-task-fields">
          <div v-for="field in task.fields" :key="field.key" class="maa-task-field">
            <span>{{ field.label }}</span>
            <ElSwitch v-if="field.kind === 'boolean'" :aria-label="field.label" :model-value="fieldValue(task, field) === true"
              :disabled="draft === null" @update:model-value="updateField(task, field, $event)" />
            <ElInputNumber v-else-if="field.kind === 'number'" :aria-label="field.label" :model-value="Number(fieldValue(task, field))"
              :min="field.min" :max="fieldMaximum(field)" :disabled="draft === null" controls-position="right" @update:model-value="updateField(task, field, $event)" />
            <ElSelect v-else-if="field.kind === 'select'" :aria-label="field.label" :model-value="fieldValue(task, field)"
              :disabled="draft === null" @update:model-value="updateField(task, field, $event)">
              <ElOption v-for="option in field.options" :key="`${typeof option.value}:${option.value}`" :label="option.label" :value="option.value" />
            </ElSelect>
            <template v-else-if="task.key === 'Fight' && field.key === 'stage'">
              <ElSelect :aria-label="field.label" :model-value="String(fieldValue(task, field))" filterable allow-create
                default-first-option clearable value-on-clear="" :disabled="draft === null" :loading="stageLoading"
                placeholder="选择或输入关卡码" @update:model-value="updateField(task, field, $event)">
                <ElOption v-for="option in stageOptions" :key="option.value" :label="option.label" :value="option.value" />
              </ElSelect>
              <small v-if="stageHint" class="maa-settings-hint">{{ stageHint }}</small>
            </template>
            <ElInput v-else :aria-label="field.label" :model-value="String(fieldValue(task, field))"
              :disabled="draft === null" @update:model-value="updateField(task, field, $event)" />
          </div>
        </div>
      </details>
    </div>
  </section>
</template>

<style scoped>
.maa-settings { display: grid; gap: 8px; width: 100%; }
.maa-settings-hint { color: var(--mas-muted); font-size: 12px; margin: 0; }
.maa-task-list { border: 1px solid var(--mas-border); border-radius: 8px; }
.maa-task { padding: 8px 12px; }
.maa-task + .maa-task { border-top: 1px solid var(--mas-border); }
.maa-task summary { color: var(--mas-text); cursor: pointer; font-weight: 600; }
.maa-task-state { margin-inline-start: 8px; color: var(--mas-muted); font-size: 12px; font-weight: 400; }
.maa-task > p { margin-top: 8px; }
.maa-task-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(210px, 100%), 1fr)); gap: 10px 16px; margin-top: 8px; }
.maa-task-field { display: grid; align-content: start; justify-items: start; gap: 5px; min-width: 0; }
.maa-task-field :deep(.el-input-number) { max-width: 100%; }
</style>
