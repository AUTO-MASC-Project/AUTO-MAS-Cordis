<script setup lang="ts">
import { ArrowRight, Collection, Download, Files, Rank, Refresh, Search, Tickets } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox, ElPagination } from 'element-plus'
import 'element-plus/es/components/message-box/style/css'
import 'element-plus/es/components/pagination/style/css'
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { act, ApiError, errorMessage, query } from './api'
import FieldInput from './FieldInput.vue'
import type { Field, FieldValue, RowAction, TableColumn, Widget } from './api'
import { emptyValue, evaluateCondition, fieldIssue, fieldKinds, formIssues, visibleFields as shownFields } from '../server/fields'
import { currentValues as selectedScalars, useOptionSources, type FormValue } from './field-options'
import { desktop } from './desktop'
import { tr } from './locale'
import { expandHref, internalHref } from './navigation'
import RowActionButtons from './RowActionButtons.vue'
import LogViewer from './LogViewer.vue'
import ThemeIcon from './ThemeIcon.vue'
import { formatRunDate, runStatuses, type RunStatus } from './plugin-pages/historyPresentation'
import { isAppearanceSnapshot, isThemeMode, type AppearanceSnapshot, type ThemePreference, type ThemePreview } from './theme'
const SchemaEditor = defineAsyncComponent(() => import('./SchemaEditor.vue'))
const SettingsPluginConfig = defineAsyncComponent(() => import('./SettingsPluginConfig.vue'))

type Row = Record<string, unknown>

const props = defineProps<{ widget: Widget; refresh: number; compactTables: boolean; appearancePreference?: ThemePreference; inDialog?: boolean }>()
const emit = defineEmits<{
  changed: []
  authChanged: []
  navigate: [href: string]
  themePreview: [preview?: ThemePreview]
  themeSaved: [snapshot: AppearanceSnapshot]
  submitted: []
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
const objectValid = reactive<Record<string, boolean>>({})
// Saved credentials the user asked to drop on the next save. The host never sends their values back.
const clearingSecrets = reactive(new Set<string>())
const fieldErrors = reactive<Record<string, string>>({})
const readingFiles = reactive<Record<string, true>>({})
// Only shown fields count: a field hidden while it reads a file can no longer report that it finished.
const canSubmit = computed(() => !visibleFields.value.some(field => readingFiles[field.key]) && dependentSourcesReady.value && editableFields.value.every(field =>
  !['json-object', 'form', 'list'].includes(field.kind ?? 'text') || objectValid[field.key] !== false))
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
/** Read-only fields are shown and never sent: the host keeps their saved values. */
const editableFields = computed(() => props.widget.readonly ? [] : visibleFields.value.filter(field => !field.readonly))
watch(visibleFields, fields => {
  const shown = new Set(fields.map(field => field.key))
  for (const key of Object.keys(readingFiles)) if (!shown.has(key)) delete readingFiles[key]
})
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
    return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== '' && (value !== false || field.inherit !== undefined)
  }).length
}
/** A form whose fields are all read-only has nothing to submit. */
const submittable = computed(() => Boolean(props.widget.action || props.widget.query) && !props.widget.readonly &&
  (!props.widget.action || !visibleFields.value.length || editableFields.value.length > 0))
const fieldSources = computed(() => applicableFields.value.filter(field => field.source))
const dependentSourcesReady = computed(() => fieldSources.value.every(field =>
  field.readonly || !field.sourceBy || sources.results[field.key] !== undefined || Boolean(fieldValue(field))))
const choices = computed(() => (props.widget.items ?? []).flatMap(item => {
  const href = internalHref(item.href)
  return href ? [{ ...item, href }] : []
}))
const choiceSearch = ref('')
const choiceGroups = computed(() => {
  const query = choiceSearch.value.trim().toLowerCase()
  const groups = new Map<string, typeof choices.value>()
  for (const item of choices.value) {
    if (query && ![item.label, item.description, item.tag, item.group].some(text => text && tr(text).toLowerCase().includes(query))) continue
    groups.set(item.group ?? '', [...groups.get(item.group ?? '') ?? [], item])
  }
  return [...groups].map(([title, items]) => ({ title, items }))
})
// A long form gets a directory of its sections and keeps its buttons in view.
const sectionIndex = computed(() => {
  const titled = fieldGroups.value.filter(group => group.title)
  return !props.inDialog && titled.length >= 4 ? titled : []
})
async function showSection(group: FieldGroup) {
  collapsedSections[group.id] = false
  await nextTick()
  const sections = [...root.value?.querySelectorAll<HTMLElement>('[data-section]') ?? []]
  sections.find(element => element.dataset.section === group.id)?.scrollIntoView({ block: 'start', behavior: 'smooth' })
}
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
const rowActionCount = computed(() => rows.value.reduce((maximum, row) => Math.max(maximum, actionsFor(row).length), 0))
// A column nothing fills is noise; toggles always show.
const filledColumns = computed(() => !rows.value.length ? columns.value : columns.value.filter(column => column.toggle
  || rows.value.some(row => display(row[column.key]) !== '—')))
const compactTitle = computed(() => filledColumns.value.find(column => !column.toggle))
const compactColumns = computed(() => filledColumns.value.filter(column => column !== compactTitle.value))
const pageSize = 20
const search = ref('')
const pageNumber = ref(1)
const matchingRows = computed(() => {
  const query = search.value.trim().toLowerCase()
  return query ? rows.value.filter(row => filledColumns.value.some(column => cellText(column.key, row[column.key]).toLowerCase().includes(query))) : rows.value
})
const pageCount = computed(() => Math.max(1, Math.ceil(matchingRows.value.length / pageSize)))
const pageRows = computed(() => matchingRows.value.slice((pageNumber.value - 1) * pageSize, pageNumber.value * pageSize))
watch(search, () => { pageNumber.value = 1 })
watch(pageCount, count => { if (pageNumber.value > count) pageNumber.value = count })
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
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) return formatRunDate(value)
  return String(value)
}

/** A group without descriptions is a row of chips, or of links when its items have nothing but a label. */
function choiceLayout(items: { description?: string; tag?: string; icon?: string }[]) {
  if (items.some(item => item.description)) return ''
  return items.some(item => item.tag || item.icon) ? 'choice-chips' : 'choice-links'
}

/** 表格单元格：状态列里的运行状态值换成界面文案。 */
function cellText(key: string, value: unknown) {
  return key === 'status' && typeof value === 'string' && Object.hasOwn(runStatuses, value)
    ? tr(runStatuses[value as RunStatus].label) : display(value)
}

function statusColor(key: string, value: unknown) {
  if (!/status|state|enabled|loaded|running/i.test(key) || value == null || value === '') return undefined
  if (value === true || /^(active|enabled|success|completed|succeeded|online|loaded|已启用|成功|已完成|在线|通过)$/i.test(String(value))) return 'success'
  if (/^(failed|error|failure|失败|错误)$/i.test(String(value))) return 'danger'
  if (/^(running|in.progress|scheduled|paused|运行中|已计划|已暂停|部分失败|待处理)$/i.test(String(value))) return 'warning'
  if (/^(queued|pending|等待中|排队中)$/i.test(String(value))) return 'primary'
  return 'info'
}

function isToggle(column: TableColumn, row: Row) {
  return Boolean(column.toggle) && typeof row.id === 'string' && typeof row[column.key] === 'boolean'
}

function actionsFor(row: Row) {
  return (props.widget.rowActions ?? []).filter(action => (!action.visibleWhen || evaluateCondition(action.visibleWhen, key => row[key]))
    && (!action.id || !columns.value.some(column => column.toggle === action.id && isToggle(column, row))))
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
    ?? emptyValue(field) as FormValue
}

/** The saved value of a field (what the form was opened with), which the save check keeps even when no longer offered. */
function storedValue(field: Field): unknown {
  const value = isRecord(data.value) ? data.value[field.key] : undefined
  return value ?? (Object.hasOwn(props.widget.initial ?? {}, field.key) ? props.widget.initial?.[field.key] : undefined)
}

function setField(field: Field, value: FormValue) {
  if (value !== fieldValue(field)) {
    for (const dependent of props.widget.fields ?? []) {
      if (dependent.sourceBy !== field.key || dependent.readonly) continue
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

function setFieldError(field: Field, message: string | undefined) {
  if (message) fieldErrors[field.key] = message
  else delete fieldErrors[field.key]
}

function setBusy(field: Field, busy: boolean) {
  if (busy) readingFiles[field.key] = true
  else delete readingFiles[field.key]
}

function setClearing(field: Field, clearing: boolean) {
  if (clearing) clearingSecrets.add(field.key)
  else clearingSecrets.delete(field.key)
}

/** What a sourced field submits to its option source: its inputs and the form's script and account. */
function optionValues(field: Field) {
  const scriptId = sourceText('scriptId') ?? (props.widget.action === 'scripts.create' ? sourceText('id') : undefined)
  const accountId = sourceText('accountId') ?? (props.widget.action === 'accounts.create' ? sourceText('id') : undefined)
  return { ...editorInputs(field), ...scriptId ? { scriptId } : {}, ...accountId ? { accountId } : {} }
}

/** Queries the sources of the applicable fields whose inputs changed; `force` and `refresh` query all of them. */
function loadSources(options: { force?: boolean; refresh?: boolean } = {}) {
  if (disposed) return Promise.resolve()
  return Promise.all(fieldSources.value.map(field =>
    sources.load(field.key, field.source!, optionValues(field), selectedScalars(fieldValue(field)), options))).then(() => {})
}

async function refreshField(field: Field) {
  if (field.source) await sources.load(field.key, field.source, optionValues(field), selectedScalars(fieldValue(field)), { refresh: true })
}

async function refreshOptions() {
  if (refreshingOptions.value) return
  refreshingOptions.value = true
  try { await loadSources({ refresh: true }) } finally { refreshingOptions.value = false }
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
    // Someone else saved meanwhile: load the current values. What was edited here stays, everything else follows the page.
    if (cause instanceof ApiError && cause.status === 409) emit('changed')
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
  // Prefer the real text control; Element Plus wrappers carry tabindex="-1" and come first in document order.
  const control = item.querySelector<HTMLElement>('input:not([type=hidden]), textarea')
    ?? item.querySelector<HTMLElement>('button, [tabindex]:not([tabindex="-1"])')
  control?.focus({ preventScroll: true })
}

async function submitForm() {
  if (submitting.value || !canSubmit.value || props.widget.readonly) return
  const shown = new Set(editableFields.value.map(field => field.key))
  const issues = formIssues(props.widget.fields ?? [], currentValues.value, formContext.value,
    { kept: field => Boolean(field.saved) && !clearingSecrets.has(field.key) })
  for (const issue of issues) if (shown.has(issue.key) && !fieldErrors[issue.key]) fieldErrors[issue.key] = issue.message
  const input = Object.fromEntries(editableFields.value.flatMap(field => {
    const value = fieldValue(field)
    return value == null ? [] : [[field.key, value]]
  }))
  const cleared = editableFields.value.filter(field => field.saved && clearingSecrets.has(field.key)).map(field => field.key)
  if (cleared.length) input.$clearSecrets = cleared
  if (editableFields.value.some(field => fieldErrors[field.key])) {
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
      emit('submitted')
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
    try { await ElMessageBox.confirm(action.confirm, action.label, { type: 'warning', confirmButtonText: '确定', cancelButtonText: '取消' }) } catch { return }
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

// Rows are dragged by a handle. A search hides neighbours, so there is no dragging then.
const reorderable = computed(() => Boolean(props.widget.reorder) && rows.value.length > 1 && !search.value.trim()
  && rows.value.every(row => typeof row.id === 'string'))
const dragged = ref<Row>()
const dropTarget = ref<Row>()

function startDrag(event: DragEvent, row: Row) {
  if (activeRowAction.value || !event.dataTransfer) return event.preventDefault()
  dragged.value = row
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData('text/plain', String(row.id))
  const line = (event.target as Element).closest('tr')
  if (line) event.dataTransfer.setDragImage(line, 20, 20)
}

function overRow(event: DragEvent) {
  const line = (event.target as Element).closest?.('tr.el-table__row')
  if (!dragged.value || !line?.parentElement) return
  event.preventDefault()
  dropTarget.value = pageRows.value[[...line.parentElement.children].indexOf(line)]
}

function endDrag() {
  dragged.value = undefined
  dropTarget.value = undefined
}

async function dropRow(event: DragEvent) {
  const source = dragged.value
  const target = dropTarget.value
  endDrag()
  if (!source) return
  event.preventDefault()
  const { reorder } = props.widget
  if (!reorder || !target || source.id === target.id || activeRowAction.value) return
  activeRowAction.value = { action: reorder, index: -1 }
  try {
    await invokeAction(reorder, { id: source.id, to: target.id })
  } finally {
    activeRowAction.value = undefined
  }
}

/** Shows the edge of the hovered row where the dragged one will land. */
function rowClass({ row }: { row: Row }) {
  if (!dragged.value || row !== dropTarget.value || row === dragged.value) return ''
  return pageRows.value.indexOf(row) > pageRows.value.indexOf(dragged.value) ? 'row-drop-after' : 'row-drop-before'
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
  <section ref="root" class="widget" :class="[`widget-${widget.type}`, { 'widget-in-dialog': inDialog }]" :data-mas-surface="widget.type === 'metrics' ? undefined : 'panel'"
    :aria-label="tr(widget.title)" :aria-busy="loading">
    <header class="widget-heading">
      <h2><Tickets v-if="widget.type === 'logs'" aria-hidden="true" />{{ tr(widget.title) }}</h2>
      <div v-if="widget.type === 'table' && data !== undefined && !error" class="widget-tools">
        <el-input v-if="rows.length > pageSize" v-model="search" class="widget-search" size="small" clearable :prefix-icon="Search"
          :placeholder="tr('搜索')" :aria-label="`${tr('搜索')} ${tr(widget.title)}`" />
        <span class="widget-count">{{ rows.length }} 条记录</span>
      </div>
    </header>

    <div v-if="error" class="widget-alert">
      <el-alert :title="error" type="error" :closable="false" show-icon />
      <el-button :icon="Refresh" @click="refreshData">{{ tr('重试') }}</el-button>
    </div>
    <el-alert v-if="actionError" class="widget-action-error" :title="actionError" type="error" :closable="false" show-icon />

    <SettingsPluginConfig v-if="widget.type === 'plugin-config' && typeof widget.fixed?.id === 'string'" :key="widget.fixed.id"
      :id="widget.fixed.id" :refresh="refresh" @changed="emit('changed')" @auth-changed="emit('authChanged')" />
    <form v-else-if="widget.type === 'schema-form' && widget.schema" @submit.prevent="submitSchema">
      <SchemaEditor :schema="widget.schema" :model-value="schemaDraft" @validity="schemaValid = $event" @update:model-value="schemaDraft = $event; schemaEdited = true" />
      <div v-if="widget.action" class="form-actions">
        <el-button type="primary" native-type="submit" :loading="submitting" :disabled="!schemaValid">{{ tr(widget.submitLabel ?? '保存配置') }}</el-button>
      </div>
    </form>
    <el-form v-else-if="widget.type === 'form' || (widget.query && widget.fields?.length)" label-position="top" class="schema-form"
      :class="{ 'query-form': widget.type !== 'form', 'long-form': sectionIndex.length }" @submit.prevent="submitForm">
      <p v-if="widget.type === 'form' && widget.text" class="form-text">{{ tr(widget.text) }}</p>
      <div class="form-layout">
      <nav v-if="sectionIndex.length" class="form-index" :aria-label="tr('分区')">
        <a v-for="group in sectionIndex" :key="group.id" :href="`#${group.id}`" :class="{ 'form-index-error': group.fields.some(field => fieldErrors[field.key]) }"
          @click.prevent="showSection(group)">{{ tr(group.title!) }}</a>
      </nav>
      <div class="form-groups">
      <div v-for="group in fieldGroups" :key="group.id" :class="group.title ? 'form-section' : 'form-section-plain'" :data-section="group.id || undefined"
        :data-mas-surface="group.title ? 'card' : undefined">
        <button v-if="group.title" type="button" class="form-section-header" :aria-expanded="sectionOpen(group)"
          @click="collapsedSections[group.id] = sectionOpen(group)">
          <ArrowRight class="form-section-chevron" aria-hidden="true" />
          <span class="form-section-title"><strong>{{ tr(group.title) }}</strong><small v-if="group.description">{{ tr(group.description) }}</small></span>
          <span v-if="!sectionOpen(group)" class="form-section-summary">{{ sectionFilled(group) }} / {{ group.fields.length }} 项已填写</span>
        </button>
      <div v-show="sectionOpen(group)" class="form-fields">
        <el-form-item v-for="field in group.fields" :key="field.key" :label="tr(field.label)" :required="field.required" :error="fieldErrors[field.key]"
          :class="{ 'form-field-wide': fieldKinds[field.kind ?? 'text']?.wide }">
          <FieldInput :field="widget.readonly && !field.readonly ? { ...field, readonly: true } : field" :model-value="fieldValue(field)" :stored="storedValue(field)" :result="sources.results[field.key]"
            :loading="Boolean(sources.loading[field.key])" :clearable="!field.required"
            :script-id="sourceText('scriptId') ?? (widget.action === 'scripts.create' ? sourceText('id') : undefined)"
            :account-id="sourceText('accountId') ?? (widget.action === 'accounts.create' ? sourceText('id') : undefined)"
            :inputs="editorInputs(field)" :refresh="refresh" :clearing="clearingSecrets.has(field.key)"
            @update:model-value="setField(field, $event)" @error="setFieldError(field, $event)" @busy="setBusy(field, $event)"
            @validity="objectValid[field.key] = $event" @clearing="setClearing(field, $event)" @refresh-options="refreshField(field)" />
          <p v-if="field.hint" class="field-hint">{{ tr(field.hint) }}</p>
        </el-form-item>
      </div>
      </div>
      </div>
      </div>
      <div v-if="submittable || fieldSources.length" class="form-actions">
        <el-button v-if="submittable" type="primary" native-type="submit" :loading="submitting" :disabled="!canSubmit">{{ tr(widget.submitLabel ?? (widget.action ? '提交' : '查询')) }}</el-button>
        <el-button v-if="fieldSources.length" native-type="button" :icon="Refresh" :loading="refreshingOptions" @click="refreshOptions">{{ tr(refreshingOptions ? '正在刷新选项…' : '刷新选项') }}</el-button>
        <template v-if="themeForm">
          <el-button native-type="button" :aria-pressed="previewingTheme" :disabled="submitting" @click="previewThemeDraft">{{ tr('预览') }}</el-button>
          <el-button v-if="previewingTheme" native-type="button" :disabled="submitting" @click="cancelThemePreview">{{ tr('取消预览') }}</el-button>
        </template>
      </div>
    </el-form>
    <LogViewer v-if="actionResult" class="action-result" aria-live="polite" :lines="[actionResult]" format="json" :label="tr('操作结果')" />

    <div v-if="widget.query && loading && data === undefined && widget.type !== 'form'" class="widget-loading" role="status">
      <span class="loading-spinner" />正在加载…
    </div>

    <template v-else-if="widget.type === 'metrics'">
      <dl v-if="metrics.length" class="metric-grid" data-mas-surface="card">
        <div v-for="(metric, index) in metrics" :key="index" class="metric-card">
          <dt class="metric-label">{{ tr(display(metric.label)) }}</dt>
          <dd class="metric-value">{{ widget.query === 'settings.runtime' ? tr(display(metric.value)) : display(metric.value) }}</dd>
          <dd v-if="metric.detail !== undefined" class="metric-detail">{{ widget.query === 'settings.runtime' ? tr(display(metric.detail)) : display(metric.detail) }}</dd>
        </div>
      </dl>
      <p v-else-if="!error" class="widget-empty compact">暂无状态数据</p>
    </template>

    <template v-else-if="widget.type === 'table'">
      <template v-if="rows.length">
        <p v-if="!matchingRows.length" class="widget-empty compact">{{ tr('没有匹配的记录') }}</p>
        <el-table v-else-if="!compactTables" :data="pageRows" class="data-table" scrollbar-always-on :scrollbar-tabindex="0"
          :row-class-name="rowClass" @dragover="overRow" @drop="dropRow">
          <el-table-column v-if="reorderable" width="48">
            <template #default="{ row }">
              <span class="row-handle" draggable="true" :title="tr('拖动排序')" aria-hidden="true"
                @dragstart="startDrag($event, row)" @dragend="endDrag"><Rank /></span>
            </template>
          </el-table-column>
          <el-table-column v-for="(column, at) in filledColumns" :key="column.key" :prop="column.key" :label="tr(column.label)"
            :min-width="widget.aside ? at ? 80 : 140 : at ? 110 : 160">
            <template #default="{ row, $index }">
              <el-switch v-if="isToggle(column, row)" :model-value="row[column.key] === true" :aria-label="switchLabel(column, row)"
                :loading="busyAction($index) === column.toggle" :disabled="Boolean(activeRowAction)"
                @update:model-value="toggleRow(column, row, $index, $event)" />
              <el-tag v-else-if="statusColor(column.key, row[column.key])" round :type="statusColor(column.key, row[column.key])">{{ cellText(column.key, row[column.key]) }}</el-tag>
              <span v-else>{{ cellText(column.key, row[column.key]) }}</span>
            </template>
          </el-table-column>
          <el-table-column v-if="rowActionCount" label="操作" :min-width="Math.max(108, Math.min(rowActionCount, 3) * 76)">
            <template #default="{ row, $index }">
              <RowActionButtons :actions="actionsFor(row)" :row="row" :disabled="Boolean(activeRowAction)"
                :busy="busyAction($index)" @execute="runRowAction($event, row, $index)" @navigate="emit('navigate', $event)" />
            </template>
          </el-table-column>
        </el-table>
        <ul v-else class="mobile-record-list">
          <li v-for="(row, index) in pageRows" :key="String(row.id ?? index)" class="mobile-record">
            <h3 v-if="compactTitle">{{ display(row[compactTitle.key]) }}</h3>
            <dl v-if="compactColumns.length">
              <div v-for="column in compactColumns" :key="column.key">
                <dt>{{ tr(column.label) }}</dt>
                <dd>
                  <el-switch v-if="isToggle(column, row)" :model-value="row[column.key] === true" :aria-label="switchLabel(column, row)"
                    :loading="busyAction(index) === column.toggle" :disabled="Boolean(activeRowAction)"
                    @update:model-value="toggleRow(column, row, index, $event)" />
                  <el-tag v-else-if="statusColor(column.key, row[column.key])" round :type="statusColor(column.key, row[column.key])">{{ cellText(column.key, row[column.key]) }}</el-tag>
                  <span v-else>{{ cellText(column.key, row[column.key]) }}</span>
                </dd>
              </div>
            </dl>
            <RowActionButtons v-if="rowActionCount" :actions="actionsFor(row)" :row="row" :disabled="Boolean(activeRowAction)"
              :busy="busyAction(index)" @execute="runRowAction($event, row, index)" @navigate="emit('navigate', $event)" />
          </li>
        </ul>
        <ElPagination v-if="pageCount > 1" v-model:current-page="pageNumber" class="widget-pagination" size="small" background
          layout="prev, pager, next" :page-size="pageSize" :total="matchingRows.length" />
      </template>
      <div v-else-if="!error" class="widget-empty">
        <span class="empty-icon"><Files aria-hidden="true" /></span>
        <strong>暂无记录</strong>
      </div>
    </template>

    <template v-else-if="widget.type === 'logs'">
      <LogViewer v-if="logs.length" class="log-view" :lines="logs" :label="widget.title" line-numbers />
      <p v-else-if="!error" class="widget-empty compact">暂无日志</p>
    </template>

    <template v-else-if="widget.type === 'choices'">
      <el-input v-if="choices.length > 8" v-model="choiceSearch" class="choice-search" clearable :prefix-icon="Search"
        :placeholder="tr('搜索')" :aria-label="`${tr('搜索')} ${tr(widget.title)}`" />
      <template v-for="group in choiceGroups" :key="group.title">
        <h3 v-if="group.title" class="choice-group">{{ tr(group.title) }}</h3>
        <div class="choice-grid" :class="choiceLayout(group.items)">
          <a v-for="item in group.items" :key="item.href" class="choice-card" data-mas-surface="card" :href="item.href">
            <div class="choice-title">
              <span v-if="group.items.some(entry => entry.icon)" class="choice-icon" aria-hidden="true">
                <ThemeIcon :src="item.icon"><Collection /></ThemeIcon>
              </span>
              <h3>{{ tr(item.label) }}</h3><ArrowRight aria-hidden="true" />
            </div>
            <p v-if="item.description" :title="item.description">{{ item.description }}</p>
            <span v-if="item.tag" class="choice-tag">{{ item.tag }}</span>
          </a>
        </div>
      </template>
      <p v-if="!choiceGroups.length" class="widget-empty compact">{{ tr(choices.length ? '没有匹配的项目' : '暂无可选项目') }}</p>
    </template>

    <div v-else-if="widget.type === 'text'" class="widget-text">
      <p v-if="widget.text || data !== undefined">{{ widget.text ?? display(data) }}</p>
      <el-button v-if="download && desktop?.saveFile && !widget.binaryDownload" class="download-action" :icon="Download" :loading="savingDownload" @click="saveDownload">下载</el-button>
      <el-button v-else-if="download" tag="a" class="download-action" :icon="Download" :href="download" download>下载</el-button>
    </div>
  </section>
</template>
