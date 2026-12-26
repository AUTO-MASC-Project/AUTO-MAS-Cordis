<script setup lang="ts">
/**
 * The control of one declarative field (docs/contracts/ui.md), shared by WidgetSection.vue and the plan editor.
 * The parent owns the value, the option source result and the error; this component owns file reading and JSON mode.
 */
import { ArrowDown, ArrowUp } from '@element-plus/icons-vue'
import { ElMessageBox, ElRadio, ElRadioGroup } from 'element-plus'
import 'element-plus/es/components/message-box/style/css'
import 'element-plus/es/components/radio/style/css'
import 'element-plus/es/components/radio-group/style/css'
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import type { FieldAction } from '../server/fields'
import { act, errorMessage } from './api'
import type { Field, FieldValue, OptionResult } from './api'
import { displayOptions, optionHints, optionText, type FormValue } from './field-options'
import FieldOptionSelect from './FieldOptionSelect.vue'
import PathPicker from './PathPicker.vue'
import { tr } from './locale'
import { useSavedSecret } from './saved-secret'
const SchemaEditor = defineAsyncComponent(() => import('./SchemaEditor.vue'))
// Their fields are drawn by this component again, so they are loaded on demand.
const DeclaredForm = defineAsyncComponent(() => import('./DeclaredForm.vue'))
const DeclaredList = defineAsyncComponent(() => import('./DeclaredList.vue'))

const props = defineProps<{
  field: Field
  modelValue: FormValue
  /** The saved value, kept on save even when its source no longer offers it. */
  stored?: unknown
  result?: OptionResult
  loading?: boolean
  clearable?: boolean
  scriptId?: string
  accountId?: string
  /** Values of the field's sourceBy / sourceInputs, handed to a form source or the field's actions. */
  inputs?: Record<string, unknown>
  /** Changes when the page was refreshed, so sub forms are read again. */
  refresh?: number
  /** A saved password the user asked to clear on the next save. */
  clearing?: boolean
}>()
const emit = defineEmits<{
  'update:modelValue': [value: FormValue]
  /** A file could not be read or uploaded; undefined clears the message. */
  error: [message: string | undefined]
  /** Reading or uploading a file is in progress. */
  busy: [busy: boolean]
  /** Whether a sub form or list is valid. */
  validity: [valid: boolean]
  clearing: [clearing: boolean]
  /** One of the field's actions ran, so its options may have changed. */
  refreshOptions: []
}>()

const jsonMode = ref(false)
const reading = ref<File>()
const uploadProgress = ref(0)
const uploadedName = ref('')

function isFieldValue(value: unknown): value is FieldValue {
  return ['string', 'number', 'boolean'].includes(typeof value)
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The account may see the value but not change it (docs/contracts/access.md). */
const readonly = computed(() => props.field.readonly === true)
/** Override fields (docs/contracts/isolation.md §7.2) show what an empty value means and can always be emptied. */
const inherit = computed(() => props.field.inherit)
const canClear = computed(() => props.clearable || inherit.value !== undefined)
const text = computed(() => props.modelValue?.toString() ?? '')
const numberValue = computed(() => typeof props.modelValue === 'number' ? props.modelValue : null)
const selectValue = computed(() => props.field.kind === 'multiselect' ? ordered.value : isFieldValue(props.modelValue) ? props.modelValue : undefined)
const ordered = computed(() => Array.isArray(props.modelValue) ? props.modelValue : [])
const options = computed(() => displayOptions(props.field, props.result, props.modelValue))
function orderedLabel(value: unknown) {
  const option = options.value.find(option => option.value === value)
  return option ? optionText(option, 'label') : value
}

const objectValue = computed(() => {
  const source = text.value.trim()
  if (!source) return {}
  try {
    const value: unknown = JSON.parse(source)
    return isRecord(value) ? value : undefined
  } catch { return undefined }
})
const schema = computed(() => props.result?.schema?.type === 'object' ? props.result.schema : undefined)
const hasSchema = computed(() => Object.keys(schema.value?.dict ?? {}).length > 0 && objectValue.value !== undefined)
const useSchema = computed(() => !jsonMode.value && hasSchema.value ? schema.value : undefined)
watch(useSchema, value => { if (!value) emit('validity', true) })

function set(value: FormValue) { if (!readonly.value) emit('update:modelValue', value) }

function move(index: number, direction: number) {
  const selected = [...ordered.value]
  const next = index + direction
  if (next < 0 || next >= selected.length) return
  const [value] = selected.splice(index, 1)
  selected.splice(next, 0, value)
  set(selected)
}

function start(file: File) {
  reading.value = file
  emit('busy', true)
}
function finish(file: File) {
  if (reading.value !== file) return
  reading.value = undefined
  emit('busy', false)
}

// Sends the file to the field's upload action in base64 pieces and keeps the token the action returns as the value.
async function uploadFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  set(undefined)
  uploadedName.value = ''
  emit('error', undefined)
  if (!file || !props.field.upload) {
    if (reading.value) finish(reading.value)
    return
  }
  start(file)
  uploadProgress.value = 0
  try {
    if (props.field.maxBytes && file.size > props.field.maxBytes) throw new Error(`文件大小不能超过 ${Math.floor(props.field.maxBytes / 1024 / 1024)} MiB`)
    const step = 2 * 1024 * 1024
    let uploadId: string | undefined
    for (let offset = 0; offset < file.size || offset === 0; offset += step) {
      const bytes = new Uint8Array(await file.slice(offset, offset + step).arrayBuffer())
      let binary = ''
      for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
      const result = await act(props.field.upload, { uploadId, name: file.name, size: file.size, offset, data: btoa(binary) }) as { uploadId?: unknown } | undefined
      if (reading.value !== file) return
      if (typeof result?.uploadId !== 'string') throw new Error('上传未被接受')
      uploadId = result.uploadId
      uploadProgress.value = Math.min(1, (offset + bytes.length) / Math.max(1, file.size))
    }
    set(uploadId)
    uploadedName.value = file.name
  } catch (cause) {
    if (reading.value !== file) return
    emit('error', errorMessage(cause))
    input.value = ''
  } finally {
    finish(file)
  }
}

async function readFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  set(undefined)
  if (!file) {
    if (reading.value) finish(reading.value)
    return
  }
  start(file)
  try {
    if (file.size > 8 * 1024 * 1024) throw new Error('文件大小不能超过 8 MiB')
    const contents = props.field.kind === 'archive' ? await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result).split(',', 2)[1] ?? '')
      reader.onerror = () => reject(reader.error ?? new Error('无法读取插件归档'))
      reader.readAsDataURL(file)
    }) : JSON.stringify(JSON.parse(await file.text()))
    if (reading.value === file) set(contents)
  } catch (cause) {
    if (reading.value !== file) return
    emit('error', cause instanceof SyntaxError ? '请选择有效的 JSON 文件' : (cause as Error).message)
    input.value = ''
  } finally {
    finish(file)
  }
}

const { available: revealable, shown: secret, loading: revealing, toggle: toggleSecret, hide: hideSecret } = useSavedSecret(() =>
  props.field.kind === 'password' && props.field.saved && !props.clearing ? props.field.reveal : undefined)

const running = ref<string>()
const actionNote = ref<{ text: string; failed: boolean }>()
async function runAction(action: FieldAction) {
  if (running.value) return
  if (action.confirm) {
    try { await ElMessageBox.confirm(tr(action.confirm), tr(action.label), { type: 'warning', confirmButtonText: tr('确定'), cancelButtonText: tr('取消') }) } catch { return }
  }
  running.value = action.id
  actionNote.value = undefined
  try {
    const result = await act(action.id, { ...props.inputs, scriptId: props.scriptId, accountId: props.accountId })
    actionNote.value = { text: isRecord(result) && typeof result.message === 'string' ? result.message : tr('操作已完成'), failed: false }
    emit('refreshOptions')
  } catch (cause) {
    actionNote.value = { text: errorMessage(cause), failed: true }
  } finally {
    running.value = undefined
  }
}

function schemaValidity(valid: boolean) {
  emit('validity', valid)
}
</script>

<template>
  <DeclaredForm v-if="field.kind === 'form'" :field="field" :model-value="text" :stored="stored" :inputs="inputs" :script-id="scriptId" :account-id="accountId"
    :readonly="readonly" :refresh="refresh" @update:model-value="set($event)" @validity="emit('validity', $event)" />
  <DeclaredList v-else-if="field.kind === 'list'" :field="field" :model-value="text" :stored="stored" :inputs="inputs" :script-id="scriptId" :account-id="accountId"
    :readonly="readonly" :refresh="refresh" @update:model-value="set($event)" @validity="emit('validity', $event)" />
  <template v-else-if="field.kind === 'select' || field.kind === 'multiselect'">
    <FieldOptionSelect :field="field" :model-value="selectValue" :stored="stored" :result="result" :clearable="canClear" :placeholder="inherit" :disabled="readonly"
      :loading="Boolean(field.source && loading)" @update:model-value="set($event)" />
    <ol v-if="field.kind === 'multiselect' && field.ordered !== false && ordered.length" class="ordered-selection">
      <li v-for="(value, index) in ordered" :key="`${typeof value}:${value}`">
        <span>{{ orderedLabel(value) }}</span>
        <el-button :icon="ArrowUp" size="small" :disabled="readonly || index === 0" :aria-label="`上移第 ${index + 1} 项`" @click="move(index, -1)" />
        <el-button :icon="ArrowDown" size="small" :disabled="readonly || index === ordered.length - 1" :aria-label="`下移第 ${index + 1} 项`" @click="move(index, 1)" />
      </li>
    </ol>
  </template>
  <template v-else-if="field.kind === 'json-object'">
    <SchemaEditor v-if="useSchema" :schema="useSchema" :model-value="objectValue" :disabled="readonly"
      @update:model-value="set(JSON.stringify($event, null, 2))" @validity="schemaValidity" />
    <el-input v-else type="textarea" :rows="4" :model-value="text" :disabled="readonly" @update:model-value="set($event)" />
    <el-button v-if="hasSchema" size="small" @click="jsonMode = !jsonMode">{{ jsonMode ? '显示选项表单' : '编辑 JSON' }}</el-button>
    <p v-for="hint in optionHints(field, result, undefined)" :key="hint" class="field-hint field-option-hint" role="status">{{ hint }}</p>
  </template>
  <el-input-number v-else-if="field.kind === 'number'" :model-value="numberValue" :min="field.min" :max="field.max" :step="field.step" :disabled="readonly"
    :placeholder="inherit" :value-on-clear="null" controls-position="right" @update:model-value="set($event ?? undefined)" />
  <el-input v-else-if="field.kind === 'json'" type="textarea" :rows="4" :model-value="text" :disabled="readonly" @update:model-value="set($event)" />
  <el-radio-group v-else-if="field.kind === 'boolean' && inherit !== undefined" :model-value="typeof modelValue === 'boolean' ? modelValue : ''"
    :disabled="readonly" :aria-label="field.label" @update:model-value="set($event === '' ? undefined : $event === true)">
    <el-radio value="">{{ tr(inherit) }}</el-radio>
    <el-radio :value="true">{{ tr('开启') }}</el-radio>
    <el-radio :value="false">{{ tr('关闭') }}</el-radio>
  </el-radio-group>
  <el-switch v-else-if="field.kind === 'boolean'" :model-value="modelValue === true" :disabled="readonly" @update:model-value="set($event)" />
  <input v-else-if="field.kind === 'file' || field.kind === 'archive'" type="file" class="file-input" :aria-label="field.label" :disabled="readonly"
    :accept="field.kind === 'archive' ? '.tgz,application/gzip' : '.json,application/json'" @change="readFile" />
  <div v-else-if="field.kind === 'upload'" class="upload-field">
    <input type="file" class="file-input" :aria-label="field.label" :accept="field.accept" :disabled="readonly" @change="uploadFile" />
    <span v-if="reading" class="upload-state" role="status">{{ tr('正在上传') }} {{ Math.round(uploadProgress * 100) }}%</span>
    <span v-else-if="uploadedName" class="upload-state">{{ tr('已上传') }} {{ uploadedName }}</span>
  </div>
  <div v-else-if="field.kind === 'color'" class="color-field">
    <input type="color" :aria-label="field.label" :value="text || '#4f5bd5'" :disabled="readonly" @input="set(($event.target as HTMLInputElement).value)" />
    <el-input :model-value="text" placeholder="#RRGGBB" clearable :disabled="readonly" @update:model-value="set($event)" />
  </div>
  <PathPicker v-else-if="field.kind === 'hostpath'" :model-value="text" :label="field.label" :directory="field.directory" :disabled="readonly" @update:model-value="set($event)" />
  <el-input v-else-if="field.kind === 'password' && readonly && !field.saved" model-value="" disabled :placeholder="tr('未填写')" />
  <div v-else-if="field.kind === 'password' && field.saved" class="secret-field">
    <el-input v-if="secret !== undefined" :model-value="secret" readonly :aria-label="field.label" autocomplete="off" />
    <el-input v-else-if="readonly" model-value="" disabled :placeholder="tr('已保存')" />
    <el-input v-else :model-value="text" type="password" show-password :disabled="clearing"
      :placeholder="clearing ? tr('保存后清除') : tr('已保存，留空保持不变')" @update:model-value="set($event)" />
    <el-button v-if="revealable" link type="primary" :loading="revealing" @click="toggleSecret">{{ tr(secret === undefined ? '查看' : '隐藏') }}</el-button>
    <template v-if="!readonly">
      <el-button v-if="clearing" link type="primary" @click="emit('clearing', false)">{{ tr('撤销') }}</el-button>
      <el-button v-else link type="danger" @click="hideSecret(); set(''); emit('clearing', true)">{{ tr('清除') }}</el-button>
    </template>
  </div>
  <el-input v-else :model-value="text" :type="field.kind === 'password' ? 'password' : field.kind === 'textarea' ? 'textarea' : 'text'"
    :show-password="field.kind === 'password'" :rows="field.kind === 'textarea' ? 4 : undefined" :maxlength="field.maxLength"
    :placeholder="inherit" :clearable="inherit !== undefined && field.kind !== 'textarea'" :disabled="readonly" @update:model-value="set($event)" />
  <div v-if="field.actions?.length && !readonly" class="field-actions">
    <el-button v-for="action in field.actions" :key="action.id" size="small" :loading="running === action.id" :disabled="running !== undefined"
      @click="runAction(action)">{{ tr(action.label) }}</el-button>
    <span v-if="actionNote" class="field-hint" :class="{ 'field-option-hint': actionNote.failed }" role="status">{{ actionNote.text }}</span>
  </div>
</template>
