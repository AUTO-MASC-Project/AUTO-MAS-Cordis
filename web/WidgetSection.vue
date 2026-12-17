<script setup lang="ts">
import { ArrowDown, ArrowRight, ArrowUp, Download, Files, Refresh, Tickets } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { act, ApiError, errorMessage, query } from './api'
import type { Field, FieldValue, RowAction, TableColumn, Widget } from './api'
import { fieldIssue, fieldKinds, formIssues, visibleFields as shownFields } from '../server/fields'
import { currentValues as selectedScalars, displayOptions, optionHints, useOptionSources } from './field-options'
import FieldOptionSelect from './FieldOptionSelect.vue'
import { desktop } from './desktop'
import { tr } from './locale'
import { metricIcon } from './icons'
import { expandHref, internalHref } from './navigation'
import RowActionButtons from './RowActionButtons.vue'
import PathPicker from './PathPicker.vue'
import LogViewer from './LogViewer.vue'
import PluginFieldEditor from './PluginFieldEditor.vue'
import { isAppearanceSnapshot, isThemeMode, type AppearanceSnapshot, type ThemePreference, type ThemePreview } from './theme'
const SchemaEditor = defineAsyncComponent(() => import('./SchemaEditor.vue'))
const SettingsPluginConfig = defineAsyncComponent(() => import('./SettingsPluginConfig.vue'))

type Row = Record<string, unknown>
type FormValue = FieldValue | FieldValue[] | null | undefined

const props = defineProps<{ widget: Widget; refresh: number; compactTables: boolean; appearancePreference?: ThemePreference }>()
const emit = defineEmits<{
  changed: []
  navigate: [href: string]
  themePreview: [preview?: ThemePreview]
  themeSaved: [snapshot: AppearanceSnapshot]
}>()
const themeKeys = ['themeId', 'mode'] as const
const themeForm = computed(() => props.widget.type === 'form' && props.widget.preview === 'theme' && props.appearancePreference !== undefined)
const previewingTheme = ref(false)

const root = ref<HTMLElement>()
const data = ref<unknown>()
const loading = ref(false)
const error = ref('')
const actionError = ref('')
const actionResult = ref('')
const submitting = ref(false)
const activeRowAction = ref<{ action: string; index: number }>()
const values = reactive<Record<string, FormValue>>(Object.create(null))
// Option source results per field key (docs/contracts/options.md §2.7).
const sources = useOptionSources()
const refreshingOptions = ref(false)
const jsonMode = reactive<Record<string, boolean>>({})
const objectValid = reactive<Record<string, boolean>>({})
// Saved credentials the user asked to drop on the next save. The host never sends their values back.
const clearingSecrets = reactive(new Set<string>())
const fieldErrors = reactive<Record<string, string>>({})
const readingFiles = reactive<Record<string, File>>({})
const canSubmit = computed(() => !Object.keys(readingFiles).length && dependentSourcesReady.value && visibleFields.value.every(field =>
  field.kind !== 'json-object' || !useSchema(field) || objectValid[field.key] !== false))
const schemaDraft = ref(props.widget.initialValue)
const schemaEdited = ref(false)
const schemaValid = ref(true)
const savingDownload = ref(false)
const availableDownloadQuery = ref<string>()
const download = computed(() => {
  if (!props.widget.download) return undefined
  if (props.widget.downloadAvailableQuery && availableDownloadQuery.value !== props.widget.downloadAvailableQuery) return undefined
  try {
    const url = new URL(props.widget.download, window.location.href)
    if (url.origin === window.location.origin && ['http:', 'https:'].includes(url.protocol)) return url.href
  } catch {
    return undefined
  }
})

// Conditions see this form's fields first, then `fixed` and `initial` (docs/contracts/ui.md §2.3).
const formContext = computed(() => ({ ...props.widget.initial, ...props.widget.fixed }))
const currentValues = computed(() => Object.fromEntries((props.widget.fields ?? []).map(field => [field.key, fieldValue(field)])))
const applicableFields = computed(() => shownFields(props.widget.fields ?? [], currentValues.value, formContext.value))
const visibleFields = computed(() => applicableFields.value.filter(field => sources.results[field.key]?.applicable !== false))
type FieldGroup = { id: string; title?: string; description?: string; fields: Field[] }
// Sections follow the first field that names them; `widget.sections` only adds descriptions. Unsectioned fields stay first.
const fieldGroups = computed<FieldGroup[]>(() => {
  const groups = new Map<string, FieldGroup>([['', { id: '', fields: [] }]])
  for (const field of visibleFields.value) {
    const title = field.section?.trim() ?? ''
    if (!groups.has(title)) {
      const declared = props.widget.sections?.find(section => section.title === title)
      groups.set(title, { id: title, title, description: declared?.description, fields: [] })
    }
    groups.get(title)!.fields.push(field)
  }
  return [...groups.values()].filter(group => group.fields.length)
})
// The first declaration of a title wins, so an adapter's own section settings override the host defaults listed after them.
const collapsedSections = reactive<Record<string, boolean>>(Object.fromEntries([...props.widget.sections ?? []].reverse()
  .map(section => [section.title, section.collapsed === true])))
function sectionOpen(group: FieldGroup) {
  return !group.title || !collapsedSections[group.id] || group.fields.some(field => fieldErrors[field.key])
}
function sectionFilled(group: FieldGroup) {
  return group.fields.filter(field => {
    const value = fieldValue(field)
    return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== '' && value !== false
  }).length
}
const fieldSources = computed(() => applicableFields.value.filter(field => field.source))
const dependentSourcesReady = computed(() => fieldSources.value.every(field =>
  !field.sourceBy || sources.results[field.key] !== undefined || Boolean(fieldValue(field))))
const choices = computed(() => (props.widget.items ?? []).flatMap(item => {
  const href = internalHref(item.href)
  return href ? [{ ...item, href }] : []
}))
const metrics = computed(() => {
  if (Array.isArray(data.value)) {
    return data.value.flatMap((value, index) => isRecord(value) ? [{
      label: value.label ?? value.key ?? index + 1,
      value: value.value,
      detail: value.detail,
    }] : [])
  }
  if (!isRecord(data.value)) return []
  return Object.entries(data.value).map(([label, value]) => ({ label, value, detail: undefined }))
})

const rows = computed(() => toList(data.value).filter(isRecord))
const columns = computed<TableColumn[]>(() => props.widget.columns ?? Object.keys(rows.value[0] ?? {}).map(key => ({ key, label: key })))
const compactTitle = computed(() => columns.value.find(column => !column.toggle))
const compactColumns = computed(() => columns.value.filter(column => column !== compactTitle.value))
const rowActionCount = computed(() => rows.value.reduce((maximum, row) => Math.max(maximum, actionsFor(row).length), 0))
const logs = computed(() => {
  if (typeof data.value === 'string') return data.value.split(/\r?\n/).filter(Boolean)
  return toList(data.value).map(line => {
    if (!isRecord(line) || line.message === undefined) return display(line)
    return [line.timestamp ?? line.time, line.level, line.message]
      .filter(value => value !== undefined).map(display).join('  ')
  })
})

let controller: AbortController | undefined
let refreshQueued = false
let disposed = false
let queryInput: Row | undefined

function isRecord(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFieldValue(value: unknown): value is FieldValue {
  return ['string', 'number', 'boolean'].includes(typeof value)
}

function toList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (isRecord(value)) {
    const items = value.rows ?? value.items ?? value.records ?? value.logs
    if (Array.isArray(items)) return items
  }
  return []
}

function display(value: unknown): string {
  if (value === undefined || value === null || value === '') return '—'
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (Array.isArray(value)) return value.map(display).join('、') || '—'
  if (isRecord(value)) return JSON.stringify(value)
  return String(value)
}

function statusColor(key: string, value: unknown) {
  if (!/status|state|enabled|loaded|running/i.test(key) || value == null || value === '') return undefined
  if (value === true || /^(active|enabled|success|completed|succeeded|online|loaded|已启用|成功|已完成|在线)$/i.test(String(value))) return 'success'
  if (/^(failed|error|failure|失败|错误)$/i.test(String(value))) return 'danger'
  if (/^(running|in.progress|scheduled|paused|运行中|已计划|已暂停)$/i.test(String(value))) return 'warning'
  if (/^(queued|pending|等待中|排队中)$/i.test(String(value))) return 'primary'
  return 'info'
}

function isToggle(column: TableColumn, row: Row) {
  return Boolean(column.toggle) && typeof row.id === 'string' && typeof row[column.key] === 'boolean'
}

function actionsFor(row: Row) {
  return (props.widget.rowActions ?? []).filter(action => !action.id || !columns.value.some(column =>
    column.toggle === action.id && isToggle(column, row)))
}

function switchLabel(column: TableColumn, row: Row) {
  const name = row.name ?? (compactTitle.value ? row[compactTitle.value.key] : undefined)
  return typeof name === 'string' && name ? `${tr(column.label)} ${name}` : tr(column.label)
}

function fieldValue(field: Field): FormValue {
  if (field.key in values) return values[field.key]
  if (themeForm.value && (field.key === 'themeId' || field.key === 'mode')) return props.appearancePreference?.[field.key]
  const value = isRecord(data.value) ? data.value[field.key] : undefined
  if (isFieldValue(value) || (Array.isArray(value) && value.every(isFieldValue))) return value
  return (Object.hasOwn(props.widget.initial ?? {}, field.key) ? props.widget.initial?.[field.key] : undefined)
    ?? field.default as FormValue ?? (field.kind === 'boolean' ? false : undefined)
}

/** The saved value of a field (what the form was opened with), which the save check keeps even when no longer offered. */
function storedValue(field: Field): unknown {
  const value = isRecord(data.value) ? data.value[field.key] : undefined
  return value ?? (Object.hasOwn(props.widget.initial ?? {}, field.key) ? props.widget.initial?.[field.key] : undefined)
}

function setField(field: Field, value: FormValue) {
  if (value !== fieldValue(field)) {
    for (const dependent of props.widget.fields ?? []) {
      if (dependent.sourceBy !== field.key) continue
      values[dependent.key] = ''
      sources.forget(dependent.key)
      delete objectValid[dependent.key]
      delete fieldErrors[dependent.key]
    }
  }
  values[field.key] = value
  delete fieldErrors[field.key]
  const issue = fieldIssue(field, value)
  if (issue) fieldErrors[field.key] = issue
  actionError.value = ''
  if (previewingTheme.value && (field.key === 'themeId' || field.key === 'mode')) previewThemeDraft()
}

function sourceValue(key: string) {
  const parent = props.widget.fields?.find(field => field.key === key)
  const value = Object.hasOwn(props.widget.fixed ?? {}, key) ? props.widget.fixed?.[key] : parent && fieldValue(parent)
  if (isFieldValue(value) && value !== '') return value
}

function sourceText(key: string) {
  const value = sourceValue(key)
  return typeof value === 'string' ? value : undefined
}

function sourceInputKeys(field: Field) {
  return [...(field.sourceBy ? [field.sourceBy] : []), ...field.sourceInputs ?? []]
}

function editorInputs(field: Field) {
  return Object.fromEntries(sourceInputKeys(field).flatMap(key => {
    const value = sourceValue(key)
    return value !== undefined && (typeof value !== 'string' || value.trim()) ? [[key, value] as const] : []
  }))
}

function previewThemeDraft() {
  if (!themeForm.value) return
  const read = (key: typeof themeKeys[number]) => {
    const field = props.widget.fields?.find(field => field.key === key)
    return field ? fieldValue(field) : undefined
  }
  const id = read('themeId')
  const mode = read('mode')
  const preview: ThemePreview = {}
  if (typeof id === 'string' && id) preview.themeId = id
  if (isThemeMode(mode)) preview.mode = mode
  previewingTheme.value = true
  emit('themePreview', preview)
}

function cancelThemePreview() {
  for (const key of themeKeys) {
    delete values[key]
    delete fieldErrors[key]
  }
  actionError.value = ''
  previewingTheme.value = false
  emit('themePreview', undefined)
}

function inputText(field: Field) {
  return fieldValue(field)?.toString() ?? ''
}

function inputNumber(field: Field) {
  const value = fieldValue(field)
  return typeof value === 'number' ? value : null
}

function selectValue(field: Field) {
  if (field.kind === 'multiselect') return orderedSelection(field)
  const value = fieldValue(field)
  return isFieldValue(value) ? value : undefined
}

function orderedSelection(field: Field) {
  const value = fieldValue(field)
  return Array.isArray(value) ? value : []
}

function optionsFor(field: Field) {
  return displayOptions(field, sources.results[field.key], fieldValue(field))
}

/** What a sourced field submits to its option source: its inputs and the form's script and account. */
function optionValues(field: Field) {
  const scriptId = sourceText('scriptId')
  const accountId = sourceText('accountId') ?? (props.widget.action === 'accounts.create' ? sourceText('id') : undefined)
  return { ...editorInputs(field), ...scriptId ? { scriptId } : {}, ...accountId ? { accountId } : {} }
}

/** Queries the sources of the applicable fields whose inputs changed; `force` and `refresh` query all of them. */
function loadSources(options: { force?: boolean; refresh?: boolean } = {}) {
  if (disposed) return Promise.resolve()
  return Promise.all(fieldSources.value.map(field =>
    sources.load(field.key, field.source!, optionValues(field), selectedScalars(fieldValue(field)), options))).then(() => {})
}

async function refreshOptions() {
  if (refreshingOptions.value) return
  refreshingOptions.value = true
  try { await loadSources({ refresh: true }) } finally { refreshingOptions.value = false }
}

function objectValue(field: Field) {
  const source = inputText(field).trim()
  if (!source) return {}
  try {
    const value: unknown = JSON.parse(source)
    return isRecord(value) ? value : undefined
  } catch { return undefined }
}

function fieldSchema(field: Field) {
  const schema = sources.results[field.key]?.schema
  return schema?.type === 'object' ? schema : undefined
}

function hasSchema(field: Field) {
  return Object.keys(fieldSchema(field)?.dict ?? {}).length > 0 && objectValue(field) !== undefined
}

function useSchema(field: Field) {
  return !jsonMode[field.key] && hasSchema(field) ? fieldSchema(field) : undefined
}

function moveSelection(field: Field, index: number, direction: number) {
  const selected = [...orderedSelection(field)]
  const next = index + direction
  if (next < 0 || next >= selected.length) return
  const [value] = selected.splice(index, 1)
  selected.splice(next, 0, value)
  setField(field, selected)
}

const uploadProgress = reactive<Record<string, number>>({})
const uploadedNames = reactive<Record<string, string>>({})

// Sends the file to the field's upload action in base64 pieces and keeps the token the action returns as the value.
async function uploadFile(field: Field, event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  setField(field, undefined)
  delete readingFiles[field.key]
  delete uploadedNames[field.key]
  delete fieldErrors[field.key]
  if (!file || !field.upload) return
  readingFiles[field.key] = file
  uploadProgress[field.key] = 0
  try {
    if (field.maxBytes && file.size > field.maxBytes) throw new Error(`文件大小不能超过 ${Math.floor(field.maxBytes / 1024 / 1024)} MiB`)
    const step = 2 * 1024 * 1024
    let uploadId: string | undefined
    for (let offset = 0; offset < file.size || offset === 0; offset += step) {
      const bytes = new Uint8Array(await file.slice(offset, offset + step).arrayBuffer())
      let binary = ''
      for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
      const result = await act(field.upload, { uploadId, name: file.name, size: file.size, offset, data: btoa(binary) }) as { uploadId?: unknown } | undefined
      if (readingFiles[field.key] !== file) return
      if (typeof result?.uploadId !== 'string') throw new Error('上传未被接受')
      uploadId = result.uploadId
      uploadProgress[field.key] = Math.min(1, (offset + bytes.length) / Math.max(1, file.size))
    }
    setField(field, uploadId)
    uploadedNames[field.key] = file.name
  } catch (cause) {
    if (readingFiles[field.key] !== file) return
    fieldErrors[field.key] = errorMessage(cause)
    input.value = ''
  } finally {
    if (readingFiles[field.key] === file) delete readingFiles[field.key]
  }
}

async function readFile(field: Field, event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  setField(field, undefined)
  delete readingFiles[field.key]
  if (!file) return
  readingFiles[field.key] = file
  try {
    if (file.size > 8 * 1024 * 1024) throw new Error('文件大小不能超过 8 MiB')
    const contents = field.kind === 'archive' ? await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result).split(',', 2)[1] ?? '')
      reader.onerror = () => reject(reader.error ?? new Error('无法读取插件归档'))
      reader.readAsDataURL(file)
    }) : JSON.stringify(JSON.parse(await file.text()))
    if (readingFiles[field.key] === file) setField(field, contents)
  } catch (cause) {
    if (readingFiles[field.key] !== file) return
    fieldErrors[field.key] = cause instanceof SyntaxError ? '请选择有效的 JSON 文件' : (cause as Error).message
    input.value = ''
  } finally {
    if (readingFiles[field.key] === file) delete readingFiles[field.key]
  }
}

async function saveDownload() {
  if (!desktop?.saveFile || !download.value || props.widget.binaryDownload || savingDownload.value) return
  savingDownload.value = true
  actionError.value = ''
  try {
    const response = await fetch(download.value, { redirect: 'error' })
    if (!response.ok) {
      const result = await response.json().catch(() => null)
      throw new Error(typeof result?.error === 'string' ? result.error : `下载失败（HTTP ${response.status}）`)
    }
    const disposition = response.headers.get('Content-Disposition')
    const suggestedName = disposition?.match(/filename="?([^";]+)"?/i)?.[1] ?? 'cordis-mas.json'
    const contents = await response.text()
    await desktop.saveFile({ title: props.widget.title, suggestedName, contents })
  } catch (cause) {
    actionError.value = cause instanceof Error ? cause.message : '无法保存下载文件'
  } finally {
    savingDownload.value = false
  }
}

async function refreshData() {
  if (disposed) return
  if (controller) {
    refreshQueued = true
    return
  }
  const availability = props.widget.downloadAvailableQuery
  if (!props.widget.query && !availability) return

  error.value = ''
  loading.value = true
  const request = new AbortController()
  controller = request

  const queries = []
  if (props.widget.query) {
    const input = { ...queryInput, ...props.widget.queryInput }
    queries.push(query(props.widget.query, input, request.signal).then(result => {
      if (!request.signal.aborted) {
        data.value = result
        if (props.widget.type === 'schema-form' && !schemaEdited.value) schemaDraft.value = result
      }
    }))
  }
  if (availability) {
    queries.push(query(availability, undefined, request.signal).then(result => {
      if (!request.signal.aborted) availableDownloadQuery.value = result === true ? availability : undefined
    }).catch(error => {
      if (!request.signal.aborted) availableDownloadQuery.value = undefined
      throw error
    }))
  }
  const results = await Promise.allSettled(queries)
  if (request.signal.aborted) return
  const failure = results.find(result => result.status === 'rejected')
  if (failure) error.value = errorMessage(failure.reason)
  controller = undefined
  loading.value = false
  if (refreshQueued) {
    refreshQueued = false
    void refreshData()
  }
}

async function invokeAction(id: string, input: Row, showResult?: boolean, successHref?: string) {
  actionError.value = ''
  actionResult.value = ''
  try {
    const result = await act(id, input)
    if (disposed) return false
    if (themeForm.value && id === props.widget.action) {
      previewingTheme.value = false
      for (const key of themeKeys) {
        if (values[key] === input[key]) delete values[key]
      }
      if (isAppearanceSnapshot(result)) emit('themeSaved', result)
      else emit('themePreview', undefined)
    }
    if (showResult && result !== undefined) actionResult.value = typeof result === 'string' ? result : JSON.stringify(result, null, 2)
    const message = isRecord(result) && typeof result.message === 'string' ? result.message : '操作已完成'
    ElMessage.success(message)
    const href = successHref && expandHref(successHref, { ...input, ...(isRecord(result) ? result : undefined) })
    if (href) emit('navigate', href)
    else emit('changed')
    return true
  } catch (cause) {
    if (cause instanceof ApiError && cause.field && visibleFields.value.some(field => field.key === cause.field)) {
      fieldErrors[cause.field] = cause.message
      void revealFieldErrors()
    } else actionError.value = errorMessage(cause)
    return false
  }
}

/** Announces field errors through the alert banner and brings the first marked field into view. */
async function revealFieldErrors() {
  actionError.value = '请检查标红的字段'
  await nextTick()
  const item = root.value?.querySelector<HTMLElement>('.el-form-item.is-error')
  if (!item) return
  item.scrollIntoView({ block: 'center', behavior: 'smooth' })
  item.querySelector<HTMLElement>('input:not([type=hidden]), textarea, button, [tabindex]')?.focus({ preventScroll: true })
}

async function submitForm() {
  if (submitting.value || !canSubmit.value) return
  const shown = new Set(visibleFields.value.map(field => field.key))
  const issues = formIssues(props.widget.fields ?? [], currentValues.value, formContext.value,
    { kept: field => Boolean(field.saved) && !clearingSecrets.has(field.key) })
  for (const issue of issues) if (shown.has(issue.key) && !fieldErrors[issue.key]) fieldErrors[issue.key] = issue.message
  const input = Object.fromEntries(visibleFields.value.flatMap(field => {
    const value = fieldValue(field)
    return value == null ? [] : [[field.key, value]]
  }))
  const cleared = visibleFields.value.filter(field => field.saved && clearingSecrets.has(field.key)).map(field => field.key)
  if (cleared.length) input.$clearSecrets = cleared
  if (visibleFields.value.some(field => fieldErrors[field.key])) {
    void revealFieldErrors()
    return
  }

  if (!props.widget.action) {
    queryInput = input
    await refreshData()
    return
  }

  submitting.value = true
  try {
    if (await invokeAction(props.widget.action, { ...input, ...props.widget.fixed }, props.widget.result, props.widget.successHref)) {
      for (const field of props.widget.fields ?? []) {
        if (field.kind === 'password' && Object.hasOwn(values, field.key)) setField(field, '')
      }
      clearingSecrets.clear()
    }
  } finally {
    submitting.value = false
  }
}

async function submitSchema() {
  if (!props.widget.action || submitting.value || !schemaValid.value) return
  submitting.value = true
  try {
    const saved = await invokeAction(props.widget.action, { config: schemaDraft.value ?? null, ...props.widget.fixed }, props.widget.result, props.widget.successHref)
    if (saved) schemaEdited.value = false
  } finally {
    submitting.value = false
  }
}

async function runRowAction(action: RowAction, row: Row, index: number) {
  if (activeRowAction.value || !action.id) return
  if (action.confirm) {
    try { await ElMessageBox.confirm(action.confirm, action.label, { type: 'warning' }) } catch { return }
  }
  activeRowAction.value = { action: action.id, index }
  try {
    await invokeAction(action.id, row, action.result)
  } finally {
    activeRowAction.value = undefined
  }
}

async function toggleRow(column: TableColumn, row: Row, index: number, value: FieldValue) {
  if (activeRowAction.value || !column.toggle || !isToggle(column, row) || typeof value !== 'boolean' || row[column.key] === value) return
  activeRowAction.value = { action: column.toggle, index }
  try {
    if (await invokeAction(column.toggle, { id: row.id, value })) {
      const current = rows.value.find(item => item.id === row.id)
      if (current) current[column.key] = value
    }
  } finally {
    activeRowAction.value = undefined
  }
}

function busyAction(index: number) {
  const active = activeRowAction.value
  return active?.index === index ? active.action : undefined
}

// Compared as text so that edits to fields no source depends on do not query again; each field compares its own inputs.
const sourceKey = computed(() => JSON.stringify(fieldSources.value.map(field => [field.key, field.source, optionValues(field)])))
watch([() => props.refresh, () => props.widget.query, () => props.widget.downloadAvailableQuery], refreshData)
watch(sourceKey, () => loadSources())
watch(() => props.refresh, () => loadSources({ force: true }))
onMounted(() => {
  void refreshData()
  void loadSources()
})
onUnmounted(() => {
  disposed = true
  controller?.abort()
  if (previewingTheme.value) emit('themePreview', undefined)
})
</script>

<template>
  <section ref="root" class="widget" :class="`widget-${widget.type}`" :data-mas-surface="widget.type === 'metrics' ? undefined : 'panel'"
    :aria-label="tr(widget.title)" :aria-busy="loading">
    <header class="widget-heading">
      <h2><Tickets v-if="widget.type === 'logs'" aria-hidden="true" />{{ tr(widget.title) }}</h2>
      <span v-if="widget.type === 'table' && data !== undefined && !error" class="widget-count">{{ rows.length }} 条记录</span>
    </header>

    <div v-if="error" class="widget-alert">
      <el-alert :title="error" type="error" :closable="false" show-icon />
      <el-button :icon="Refresh" @click="refreshData">{{ tr('重试') }}</el-button>
    </div>
    <el-alert v-if="actionError" class="widget-action-error" :title="actionError" type="error" :closable="false" show-icon />

    <SettingsPluginConfig v-if="widget.type === 'plugin-config' && typeof widget.fixed?.id === 'string'" :key="widget.fixed.id"
      :id="widget.fixed.id" :refresh="refresh" @changed="emit('changed')" />
    <form v-else-if="widget.type === 'schema-form' && widget.schema" @submit.prevent="submitSchema">
      <SchemaEditor :schema="widget.schema" :model-value="schemaDraft" @validity="schemaValid = $event" @update:model-value="schemaDraft = $event; schemaEdited = true" />
      <div v-if="widget.action" class="form-actions">
        <el-button type="primary" native-type="submit" :loading="submitting" :disabled="!schemaValid">{{ tr(widget.submitLabel ?? '保存配置') }}</el-button>
      </div>
    </form>
    <el-form v-else-if="widget.type === 'form' || (widget.query && widget.fields?.length)" label-position="top" class="schema-form"
      :class="{ 'query-form': widget.type !== 'form' }" @submit.prevent="submitForm">
      <div v-for="group in fieldGroups" :key="group.id" :class="group.title ? 'form-section' : 'form-section-plain'" :data-mas-surface="group.title ? 'card' : undefined">
        <button v-if="group.title" type="button" class="form-section-header" :aria-expanded="sectionOpen(group)"
          @click="collapsedSections[group.id] = sectionOpen(group)">
          <ArrowRight class="form-section-chevron" aria-hidden="true" />
          <span class="form-section-title"><strong>{{ tr(group.title) }}</strong><small v-if="group.description">{{ tr(group.description) }}</small></span>
          <span v-if="!sectionOpen(group)" class="form-section-summary">{{ sectionFilled(group) }} / {{ group.fields.length }} 项已填写</span>
        </button>
      <div v-show="sectionOpen(group)" class="form-fields">
        <el-form-item v-for="field in group.fields" :key="field.key" :label="tr(field.label)" :required="field.required" :error="fieldErrors[field.key]"
          :class="{ 'form-field-wide': field.editorModule || fieldKinds[field.kind ?? 'text']?.wide }">
          <PluginFieldEditor v-if="field.editorModule" :key="field.editorModule" :entry="field.editorModule"
            :script-id="sourceText('scriptId') ?? (widget.action === 'scripts.create' ? sourceText('id') : undefined)"
            :account-id="sourceText('accountId') ?? (widget.action === 'accounts.create' ? sourceText('id') : undefined)"
            :business-only="widget.action === 'hosted-access.save-account'" :model-value="inputText(field)" :inputs="editorInputs(field)"
            @change="setField(field, $event)" />
          <template v-else-if="field.kind === 'select' || field.kind === 'multiselect'">
            <FieldOptionSelect :field="field" :model-value="selectValue(field)" :stored="storedValue(field)" :result="sources.results[field.key]" :clearable="!field.required"
              :loading="Boolean(field.source && sources.loading[field.key])" @update:model-value="setField(field, $event)" />
            <ol v-if="field.kind === 'multiselect' && field.ordered !== false && orderedSelection(field).length" class="ordered-selection">
              <li v-for="(value, index) in orderedSelection(field)" :key="`${typeof value}:${value}`">
                <span>{{ optionsFor(field).find(option => option.value === value)?.label ?? value }}</span>
                <el-button :icon="ArrowUp" size="small" :disabled="index === 0" :aria-label="`上移第 ${index + 1} 项`" @click="moveSelection(field, index, -1)" />
                <el-button :icon="ArrowDown" size="small" :disabled="index === orderedSelection(field).length - 1" :aria-label="`下移第 ${index + 1} 项`" @click="moveSelection(field, index, 1)" />
              </li>
            </ol>
          </template>
          <template v-else-if="field.kind === 'json-object'">
            <SchemaEditor v-if="useSchema(field)" :schema="useSchema(field)!" :model-value="objectValue(field)"
              @update:model-value="setField(field, JSON.stringify($event, null, 2))" @validity="objectValid[field.key] = $event" />
            <el-input v-else type="textarea" :rows="4" :model-value="inputText(field)" @update:model-value="setField(field, $event)" />
            <el-button v-if="hasSchema(field)" size="small" @click="jsonMode[field.key] = !jsonMode[field.key]">{{ jsonMode[field.key] ? '显示选项表单' : '编辑 JSON' }}</el-button>
            <p v-for="hint in optionHints(field, sources.results[field.key], undefined)" :key="hint" class="field-hint field-option-hint" role="status">{{ hint }}</p>
          </template>
          <el-input-number v-else-if="field.kind === 'number'" :model-value="inputNumber(field)" :min="field.min" :max="field.max" :step="field.step"
            controls-position="right" @update:model-value="setField(field, $event)" />
          <el-input v-else-if="field.kind === 'json'" type="textarea" :rows="4" :model-value="inputText(field)" @update:model-value="setField(field, $event)" />
          <el-switch v-else-if="field.kind === 'boolean'" :model-value="fieldValue(field) === true" @update:model-value="setField(field, $event)" />
          <input v-else-if="field.kind === 'file' || field.kind === 'archive'" type="file" class="file-input" :aria-label="field.label"
            :accept="field.kind === 'archive' ? '.tgz,application/gzip' : '.json,application/json'" @change="readFile(field, $event)" />
          <div v-else-if="field.kind === 'upload'" class="upload-field">
            <input type="file" class="file-input" :aria-label="field.label" :accept="field.accept" @change="uploadFile(field, $event)" />
            <span v-if="readingFiles[field.key]" class="upload-state" role="status">{{ tr('正在上传') }} {{ Math.round((uploadProgress[field.key] ?? 0) * 100) }}%</span>
            <span v-else-if="uploadedNames[field.key]" class="upload-state">{{ tr('已上传') }} {{ uploadedNames[field.key] }}</span>
          </div>
          <div v-else-if="field.kind === 'color'" class="color-field">
            <input type="color" :aria-label="field.label" :value="inputText(field) || '#4f5bd5'" @input="setField(field, ($event.target as HTMLInputElement).value)" />
            <el-input :model-value="inputText(field)" placeholder="#RRGGBB" clearable @update:model-value="setField(field, $event)" />
          </div>
          <PathPicker v-else-if="field.kind === 'hostpath'" :model-value="inputText(field)" :label="field.label" :directory="field.directory" @update:model-value="setField(field, $event)" />
          <div v-else-if="field.kind === 'password' && field.saved" class="secret-field">
            <el-input :model-value="inputText(field)" type="password" show-password :disabled="clearingSecrets.has(field.key)"
              :placeholder="clearingSecrets.has(field.key) ? tr('保存后清除') : tr('已保存，留空保持不变')" @update:model-value="setField(field, $event)" />
            <el-button v-if="clearingSecrets.has(field.key)" link type="primary" @click="clearingSecrets.delete(field.key)">{{ tr('撤销') }}</el-button>
            <el-button v-else link type="danger" @click="setField(field, ''); clearingSecrets.add(field.key)">{{ tr('清除') }}</el-button>
          </div>
          <el-input v-else :model-value="inputText(field)" :type="field.kind === 'password' ? 'password' : field.kind === 'textarea' ? 'textarea' : 'text'"
            :show-password="field.kind === 'password'" :rows="field.kind === 'textarea' ? 4 : undefined" :maxlength="field.maxLength"
            @update:model-value="setField(field, $event)" />
          <p v-if="field.hint" class="field-hint">{{ tr(field.hint) }}</p>
        </el-form-item>
      </div>
      </div>
      <div v-if="widget.action || widget.query || fieldSources.length" class="form-actions">
        <el-button v-if="widget.action || widget.query" type="primary" native-type="submit" :loading="submitting" :disabled="!canSubmit">{{ tr(widget.submitLabel ?? (widget.action ? '提交' : '查询')) }}</el-button>
        <el-button v-if="fieldSources.length" native-type="button" :icon="Refresh" :loading="refreshingOptions" @click="refreshOptions">{{ tr(refreshingOptions ? '正在刷新选项…' : '刷新选项') }}</el-button>
        <template v-if="themeForm">
          <el-button native-type="button" :aria-pressed="previewingTheme" :disabled="submitting" @click="previewThemeDraft">{{ tr('预览') }}</el-button>
          <el-button v-if="previewingTheme" native-type="button" :disabled="submitting" @click="cancelThemePreview">{{ tr('取消预览') }}</el-button>
        </template>
      </div>
    </el-form>
    <pre v-if="actionResult" class="action-result" aria-live="polite"><code>{{ actionResult }}</code></pre>

    <div v-if="widget.query && loading && data === undefined && widget.type !== 'form'" class="widget-loading" role="status">
      <span class="loading-spinner" />正在加载…
    </div>

    <template v-else-if="widget.type === 'metrics'">
      <div v-if="metrics.length" class="metric-grid">
        <div v-for="(metric, index) in metrics" :key="index" class="metric-card" :class="`metric-tone-${index % 4}`" data-mas-surface="card">
          <div class="metric-label"><span class="metric-icon"><component :is="metricIcon(index)" aria-hidden="true" /></span>{{ tr(display(metric.label)) }}</div>
          <strong class="metric-value">{{ widget.query === 'settings.runtime' ? tr(display(metric.value)) : display(metric.value) }}</strong>
          <p v-if="metric.detail !== undefined" class="metric-detail">{{ widget.query === 'settings.runtime' ? tr(display(metric.detail)) : display(metric.detail) }}</p>
        </div>
      </div>
      <p v-else-if="!error" class="widget-empty compact">暂无状态数据</p>
    </template>

    <template v-else-if="widget.type === 'table'">
      <template v-if="rows.length">
        <el-table v-if="!compactTables" :data="rows" class="data-table" scrollbar-always-on :scrollbar-tabindex="0">
          <el-table-column v-for="column in columns" :key="column.key" :prop="column.key" :label="tr(column.label)" min-width="125">
            <template #default="{ row, $index }">
              <el-switch v-if="isToggle(column, row)" :model-value="row[column.key] === true" :aria-label="switchLabel(column, row)"
                :loading="busyAction($index) === column.toggle" :disabled="Boolean(activeRowAction)"
                @update:model-value="toggleRow(column, row, $index, $event)" />
              <el-tag v-else-if="statusColor(column.key, row[column.key])" round :type="statusColor(column.key, row[column.key])">{{ display(row[column.key]) }}</el-tag>
              <span v-else>{{ display(row[column.key]) }}</span>
            </template>
          </el-table-column>
          <el-table-column v-if="rowActionCount" label="操作" :min-width="Math.max(108, rowActionCount * 76)">
            <template #default="{ row, $index }">
              <RowActionButtons :actions="actionsFor(row)" :row="row" :disabled="Boolean(activeRowAction)"
                :busy="busyAction($index)" @execute="runRowAction($event, row, $index)" />
            </template>
          </el-table-column>
        </el-table>
        <ul v-else class="mobile-record-list">
          <li v-for="(row, index) in rows" :key="String(row.id ?? index)" class="mobile-record">
            <h3 v-if="compactTitle">{{ display(row[compactTitle.key]) }}</h3>
            <dl v-if="compactColumns.length">
              <div v-for="column in compactColumns" :key="column.key">
                <dt>{{ tr(column.label) }}</dt>
                <dd>
                  <el-switch v-if="isToggle(column, row)" :model-value="row[column.key] === true" :aria-label="switchLabel(column, row)"
                    :loading="busyAction(index) === column.toggle" :disabled="Boolean(activeRowAction)"
                    @update:model-value="toggleRow(column, row, index, $event)" />
                  <el-tag v-else-if="statusColor(column.key, row[column.key])" round :type="statusColor(column.key, row[column.key])">{{ display(row[column.key]) }}</el-tag>
                  <span v-else>{{ display(row[column.key]) }}</span>
                </dd>
              </div>
            </dl>
            <RowActionButtons v-if="rowActionCount" :actions="actionsFor(row)" :row="row" :disabled="Boolean(activeRowAction)"
              :busy="busyAction(index)" @execute="runRowAction($event, row, index)" />
          </li>
        </ul>
      </template>
      <div v-else-if="!error" class="widget-empty">
        <span class="empty-icon"><Files aria-hidden="true" /></span>
        <strong>暂无记录</strong>
      </div>
    </template>

    <template v-else-if="widget.type === 'logs'">
      <LogViewer v-if="logs.length" class="log-view" :lines="logs" :label="widget.title" />
      <p v-else-if="!error" class="widget-empty compact">暂无日志</p>
    </template>

    <template v-else-if="widget.type === 'choices'">
      <div v-if="choices.length" class="choice-grid">
        <a v-for="item in choices" :key="item.href" class="choice-card" data-mas-surface="card" :href="item.href">
          <div class="choice-title"><h3>{{ tr(item.label) }}</h3><ArrowRight aria-hidden="true" /></div>
          <p v-if="item.description">{{ item.description }}</p>
          <span v-if="item.tag" class="choice-tag">{{ item.tag }}</span>
        </a>
      </div>
      <p v-else class="widget-empty compact">暂无可选项目</p>
    </template>

    <div v-else-if="widget.type === 'text'" class="widget-text">
      <p v-if="widget.text || data !== undefined">{{ widget.text ?? display(data) }}</p>
      <el-button v-if="download && desktop?.saveFile && !widget.binaryDownload" class="download-action" :icon="Download" :loading="savingDownload" @click="saveDownload">下载</el-button>
      <el-button v-else-if="download" tag="a" class="download-action" :icon="Download" :href="download" download>下载</el-button>
    </div>
  </section>
</template>
