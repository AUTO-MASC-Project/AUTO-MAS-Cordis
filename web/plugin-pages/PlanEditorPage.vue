<script setup lang="ts">
/**
 * Plan editor (docs/contracts/plans.md §2.10): a grid of plannable fields × plan columns filling the content area,
 * with the plan's settings, bindings, preview and imports in a right sidebar that starts collapsed.
 */
import { Close, Fold, Expand, Plus } from '@element-plus/icons-vue'
import { ElDatePicker, ElDialog, ElMessage, ElMessageBox, ElPopover, ElRadio, ElRadioGroup } from 'element-plus'
import 'element-plus/es/components/date-picker/style/css'
import 'element-plus/es/components/dialog/style/css'
import 'element-plus/es/components/message-box/style/css'
import 'element-plus/es/components/popover/style/css'
import 'element-plus/es/components/radio/style/css'
import 'element-plus/es/components/radio-group/style/css'
import { computed, markRaw, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { act, errorMessage, query, type Field, type FieldScalar, type Page, type Widget } from '../api'
import FieldInput from '../FieldInput.vue'
import WidgetSection from '../WidgetSection.vue'
import { displayOptions, useOptionSources, currentValues, type FormValue } from '../field-options'
import { tr, trf } from '../locale'
import { registerLeaveGuard } from '../navigation'
import { dateOrdinal, ordinalDate, type GameDay } from '../../server/game-clock'
import { fieldIssue } from '../../server/fields'
import { listItems } from '../../server/field-forms'

type Input = Record<string, unknown>
type Slot = { script?: Input; account?: Input; run?: boolean; note?: string }
type Cycle = { kind: 'fixed' } | { kind: 'weekly' } | { kind: 'rotate'; length: number; anchor: string }
type Plan = { id: string; name: string; description?: string; adapter: string; cycle: Cycle; base: Slot; days: Record<string, Slot>;
  dates: Record<string, Slot>; referenceScriptId?: string }
type Link = { id: string; name: string; href: string }
type Importer = { id: string; label: string; description?: string; fields: Field[] }
type Detail = {
  plan: Plan
  /** The caller only manages their own account: shared plans, scripts and queues stay out of sight. */
  own: boolean
  /** The account this plan belongs to. Shared plans have none. */
  owner?: { id: string; scriptId: string; name: string }
  editable: boolean
  adapter: { id: string; title: string; icon?: string }; fields: { script: Field[]; account: Field[] }; clock: string; today: GameDay
  referenceScriptId: string | null; scripts: { id: string; name: string }[]; accounts: { id: string; scriptId: string; name: string; bound: boolean }[]
  bindings: { accounts: Link[]; scripts: Link[]; queues: Link[] }; importers: Importer[]
}
type Part = 'script' | 'account'
type Column = { id: string; label: string; kind: 'base' | 'day' | 'date'; key: string; today: boolean }
type Row = { part: Part; field: Field }
type PreviewDay = { date: string; weekday: string; run: boolean; values: { part: Part; key: string; label: string; value: string; source: string }[] }

const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: []; navigate: [path: string] }>()
const planId = computed(() => /^\/plans\/([\w-]+)$/u.exec(props.page.path ?? '')?.[1] ?? '')

const detail = shallowRef<Detail>()
const draft = ref<Plan>()
const saved = ref('')
const loadError = ref('')
const actionError = ref('')
const saving = ref(false)
const sidebar = ref(false)
const context = ref<{ scriptId: string | null; accountId?: string; values: Input }>({ scriptId: null, values: {} })
const sources = useOptionSources()

/** JSON with sorted keys, so re-adding a key or a date in another order is not a change. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item as Input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item)
}
const dirty = computed(() => !!draft.value && canonical(draft.value) !== saved.value)
const weekdays = ['1', '2', '3', '4', '5', '6', '0']
const weekdayName = (key: string) => `周${'日一二三四五六'[Number(key)]}`

/** Fields as the page declares them, with plugin editor modules filled in; plans.get's list is the fallback. */
const fields = computed(() => {
  const declared = (title: string) => props.page.components.find(component => component.title === title)?.fields
  return { script: declared('托管设置') ?? detail.value?.fields.script ?? [], account: declared('账号设置') ?? detail.value?.fields.account ?? [] }
})

function rotateIndex(cycle: { length: number; anchor: string }, ordinal: number) {
  const offset = (ordinal - dateOrdinal(cycle.anchor)) % cycle.length
  return (offset + cycle.length) % cycle.length + 1
}

const todayKey = computed(() => {
  const plan = draft.value, today = detail.value?.today
  if (!plan || !today) return undefined
  if (plan.cycle.kind === 'weekly') return String(today.weekday)
  if (plan.cycle.kind === 'rotate') return String(rotateIndex(plan.cycle, today.ordinal))
  return undefined
})

const columns = computed<Column[]>(() => {
  const plan = draft.value
  if (!plan) return []
  const today = detail.value?.today.date
  const result: Column[] = [{ id: 'base', label: '每天', kind: 'base', key: 'base', today: false }]
  const keys = plan.cycle.kind === 'weekly' ? weekdays : plan.cycle.kind === 'rotate' ? Array.from({ length: plan.cycle.length }, (_, index) => String(index + 1)) : []
  for (const key of keys) result.push({ id: `day:${key}`, label: plan.cycle.kind === 'weekly' ? weekdayName(key) : `第 ${key} 天`, kind: 'day', key, today: key === todayKey.value })
  for (const date of Object.keys(plan.dates).sort()) result.push({ id: `date:${date}`, label: date.slice(5), kind: 'date', key: date, today: date === today })
  return result
})

type Group = { title: string; part: Part; rows: Row[] }
const groups = computed<Group[]>(() => {
  const result: Group[] = []
  for (const part of ['script', 'account'] as const) {
    const sections = new Map<string, Row[]>()
    for (const field of fields.value[part]) {
      const name = field.section ?? ''
      sections.set(name, [...sections.get(name) ?? [], { part, field }])
    }
    for (const [section, rows] of sections) result.push({ title: `${part === 'script' ? '托管设置' : '账号设置'}${section ? ` · ${section}` : ''}`, part, rows })
  }
  return result
})

function slotOf(column: Column, create = false): Slot | undefined {
  const plan = draft.value
  if (!plan) return undefined
  if (column.kind === 'base') return plan.base
  const map = column.kind === 'day' ? plan.days : plan.dates
  if (!map[column.key] && create) map[column.key] = {}
  return map[column.key]
}

const sourceKey = (part: Part, key: string) => `${part}.${key}`

/** The cycle key a date falls on, so a date column sees the values its weekday or rotation day sets. */
function cycleKeyOfDate(date: string): string | undefined {
  const plan = draft.value
  if (!plan) return undefined
  const ordinal = dateOrdinal(date)
  if (plan.cycle.kind === 'weekly') return String(new Date(Date.UTC(1970, 0, 1 + ordinal)).getUTCDay())
  if (plan.cycle.kind === 'rotate') return String(rotateIndex(plan.cycle, ordinal))
  return undefined
}

/** The values a column runs with for source queries: the reference script's saved values, then base, cycle and date slots. */
function columnValues(column: Column): Input {
  const plan = draft.value
  const values: Input = { ...context.value.values }
  if (!plan) return values
  const chain: (Slot | undefined)[] = [plan.base]
  if (column.kind === 'day') chain.push(plan.days[column.key])
  if (column.kind === 'date') {
    const key = cycleKeyOfDate(column.key)
    if (key !== undefined) chain.push(plan.days[key])
    chain.push(plan.dates[column.key])
  }
  for (const slot of chain) if (slot) Object.assign(values, slot.script ?? {}, slot.account ?? {})
  return values
}

/** The values of a field's sourceBy / sourceInputs keys. */
function dependencies(field: Field, values: Input): Input {
  return Object.fromEntries([field.sourceBy, ...field.sourceInputs ?? []].flatMap(key => key && values[key] !== undefined ? [[key, values[key]]] : []))
}

function sourceQuery(field: Field, values: Input) {
  return { ...dependencies(field, values), ...context.value.scriptId ? { scriptId: context.value.scriptId } : {},
    ...context.value.accountId ? { accountId: context.value.accountId } : {} }
}

/** A column that overrides what a field's source depends on queries the source with its own values, under its own key. */
function cellSourceKey(row: Row, column: Column) {
  const key = sourceKey(row.part, row.field.key)
  if (!row.field.source) return key
  const own = JSON.stringify(dependencies(row.field, columnValues(column)))
  return own === JSON.stringify(dependencies(row.field, context.value.values)) ? key : `${key}@${column.id}`
}

function label(row: Row, value: unknown, column?: Column) {
  if (value === undefined) return ''
  const field = row.field
  if (field.kind === 'select' || field.kind === 'multiselect') {
    const result = (column && sources.results[cellSourceKey(row, column)]) ?? sources.results[sourceKey(row.part, field.key)]
    const options = displayOptions(field, result, value)
    const values = currentValues(value)
    return values.map(item => options.find(option => option.value === item)?.label ?? String(item)).join('、')
  }
  if (field.kind === 'list') return trf('{count} 项', { count: String(listItems(value)?.length ?? 0) })
  if (field.kind === 'form') return tr('已设置')
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function cell(row: Row, column: Column) {
  const value = slotOf(column)?.[row.part]?.[row.field.key]
  const text = label(row, value, column)
  return { set: value !== undefined, text: text.length > 40 ? `${text.slice(0, 38)}…` : text, title: text }
}

function runCell(column: Column) {
  const run = slotOf(column)?.run
  return run === undefined ? undefined : run ? '运行' : '不运行'
}

// The cell being edited, shown in one popover anchored to the clicked cell.
type Editing = { anchor: HTMLElement; column: Column; row?: Row; kind: 'field' | 'run' | 'note'; value: FormValue; run?: boolean | ''; error?: string
  /** The option source key and the source inputs of the edited column. */
  source?: string; inputs?: Input
  /** A sub form or list holds something that cannot be saved. */
  invalid?: boolean }
const editing = ref<Editing>()
const popover = ref<HTMLElement>()

function edit(event: MouseEvent, column: Column, kind: Editing['kind'], row?: Row) {
  const slot = slotOf(column)
  const current = kind === 'field' && row ? slot?.[row.part]?.[row.field.key] : kind === 'note' ? slot?.note : undefined
  const values = columnValues(column)
  const source = row ? cellSourceKey(row, column) : undefined
  editing.value = { anchor: markRaw(event.currentTarget as HTMLElement), column, row, kind, value: editorValue(row?.field, current),
    run: slot?.run ?? '', ...row ? { source, inputs: values } : {} }
  if (row?.field.source && source && source !== sourceKey(row.part, row.field.key)) {
    void sources.load(source, row.field.source, sourceQuery(row.field, values), currentValues(current))
  }
  // Keyboard users land in the editor; closing returns them to the cell.
  void nextTick(() => {
    const target = popover.value?.querySelector<HTMLElement>('input, textarea, select, button, [tabindex]:not([tabindex="-1"])')
    target?.focus()
  })
}

/** Labels cells for assistive technology: field and column, then the value or 继承. */
function cellLabel(name: string, column: Column, text: string | undefined) {
  return `${name} · ${column.label}：${text || tr('继承')}`
}

/** What the control shows for a stored value: objects as JSON text, like the forms. */
function editorValue(field: Field | undefined, value: unknown): FormValue {
  if (value === undefined || value === null) return field?.kind === 'boolean' && field.inherit === undefined ? false : undefined
  if (typeof value === 'object' && !Array.isArray(value)) return JSON.stringify(value, null, 2)
  return value as FormValue
}

/** One of the field's own actions may have changed what it offers. */
function refreshEdited() {
  const current = editing.value
  if (!current?.row?.field.source || !current.source) return
  void sources.load(current.source, current.row.field.source, sourceQuery(current.row.field, current.inputs ?? context.value.values),
    currentValues(current.value), { refresh: true })
}

function closeEditor() {
  const anchor = editing.value?.anchor
  editing.value = undefined
  anchor?.focus()
}

/** Drops containers an edit left empty, so the draft matches what saving would store. */
function prune(column: Column) {
  const plan = draft.value
  const slot = slotOf(column)
  if (!plan || !slot) return
  for (const part of ['script', 'account'] as const) if (slot[part] && !Object.keys(slot[part]!).length) delete slot[part]
  if (column.kind === 'day' && !Object.keys(slot).length) delete plan.days[column.key]
}

function applyEdit() {
  const current = editing.value
  if (!current) return
  const slot = slotOf(current.column, true)!
  if (current.kind === 'run') {
    if (current.run === '') delete slot.run
    else slot.run = current.run
  } else if (current.kind === 'note') {
    const text = typeof current.value === 'string' ? current.value.trim() : ''
    if (text) slot.note = text.slice(0, 200)
    else delete slot.note
  } else if (current.row) {
    const { part, field } = current.row
    const value = current.value
    const empty = value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)
    if (empty) return clearEdit()
    const issue = fieldIssue(field, value)
    if (issue) {
      current.error = issue
      return
    }
    slot[part] = { ...slot[part], [field.key]: value }
  }
  prune(current.column)
  closeEditor()
}

function clearEdit() {
  const current = editing.value
  if (!current) return
  const slot = slotOf(current.column)
  if (slot) {
    if (current.kind === 'run') delete slot.run
    else if (current.kind === 'note') delete slot.note
    else if (current.row) {
      const values = { ...slot[current.row.part] }
      delete values[current.row.field.key]
      slot[current.row.part] = values
    }
    prune(current.column)
  }
  closeEditor()
}

const editingField = computed(() => editing.value?.row?.field)
/** Sub forms and lists need room for their own fields. */
const popoverWidth = computed(() => ['form', 'list'].includes(editingField.value?.kind ?? 'text') ? 'min(680px, 92vw)' : 360)

// Dates
const newDate = ref('')
/** Saving drops dates more than 30 game days in the past, so the picker does not offer them. */
function oldDate(date: Date) {
  const today = detail.value?.today
  if (!today) return false
  const value = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  return dateOrdinal(value) < today.ordinal - 30
}
function addDate(value: string | null) {
  newDate.value = ''
  if (!value || !draft.value) return
  if (!draft.value.dates[value]) draft.value.dates[value] = {}
}
function removeDate(date: string) {
  if (draft.value) delete draft.value.dates[date]
}

// Cycle
const rotateLength = computed({
  get: () => draft.value?.cycle.kind === 'rotate' ? draft.value.cycle.length : 7,
  set: value => {
    const plan = draft.value
    if (plan?.cycle.kind !== 'rotate' || !value) return
    const today = rotateDay.value
    plan.cycle = { kind: 'rotate', length: value, anchor: plan.cycle.anchor }
    rotateDay.value = Math.min(today, value)
  },
})
const rotateDay = computed({
  get: () => draft.value?.cycle.kind === 'rotate' && detail.value ? rotateIndex(draft.value.cycle, detail.value.today.ordinal) : 1,
  set: value => {
    const plan = draft.value, today = detail.value?.today
    if (plan?.cycle.kind !== 'rotate' || !today || !value) return
    plan.cycle = { ...plan.cycle, anchor: ordinalDate(today.ordinal - (value - 1)) }
  },
})

async function setCycle(kind: Cycle['kind']) {
  const plan = draft.value
  if (!plan || plan.cycle.kind === kind) return
  const kept = kind === 'weekly' ? weekdays : kind === 'rotate' ? Array.from({ length: rotateLength.value }, (_, index) => String(index + 1)) : []
  const lost = Object.keys(plan.days).filter(key => !kept.includes(key) || plan.cycle.kind !== kind)
  if (lost.length) {
    try {
      await ElMessageBox.confirm('切换周期会删除当前周期各列的设置，「每天」和指定日期保留。', '切换周期', { type: 'warning', confirmButtonText: '切换', cancelButtonText: '取消' })
    } catch { return }
  }
  plan.days = {}
  plan.cycle = kind === 'rotate' && detail.value
    ? { kind, length: 7, anchor: detail.value.today.date } : kind === 'weekly' ? { kind } : { kind: 'fixed' }
}

// Loading
async function loadContext() {
  const plan = draft.value
  if (!plan) return
  try {
    context.value = await query('plans.context', { planId: plan.id, ...plan.referenceScriptId ? { scriptId: plan.referenceScriptId } : { automatic: true } }) as typeof context.value
  } catch { context.value = { scriptId: null, values: {} } }
  await loadSources(true)
}

function loadSources(force = false) {
  const values = context.value.values
  return Promise.all((['script', 'account'] as const).flatMap(part => fields.value[part].filter(field => field.source).map(field => {
    const query = sourceQuery(field, values)
    const selected: FieldScalar[] = []
    for (const slot of allSlots()) selected.push(...currentValues(slot[part]?.[field.key]))
    return sources.load(sourceKey(part, field.key), field.source!, query, selected, { force })
  })))
}

function allSlots(): Slot[] {
  const plan = draft.value
  return plan ? [plan.base, ...Object.values(plan.days), ...Object.values(plan.dates)] : []
}

let loadedId = ''
async function load(force = false) {
  const id = planId.value
  if (!id) return
  try {
    const result = await query('plans.get', { id }) as Detail
    detail.value = result
    if (force || loadedId !== id || !dirty.value) {
      const plan: Plan = { ...result.plan, base: result.plan.base ?? {}, days: result.plan.days ?? {}, dates: result.plan.dates ?? {} }
      draft.value = JSON.parse(JSON.stringify(plan))
      saved.value = canonical(draft.value)
      loaded = result.plan
      loadedId = id
      await loadContext()
    }
    loadError.value = ''
  } catch (cause) {
    loadError.value = errorMessage(cause)
  }
}
let loaded: Plan | undefined
watch([planId, () => props.refresh], () => { void load() }, { immediate: true })
watch(() => draft.value?.referenceScriptId, (value, previous) => { if (previous !== undefined || value !== undefined) void loadContext() })

async function save() {
  const plan = draft.value
  if (!plan || saving.value) return
  saving.value = true
  actionError.value = ''
  try {
    await act('plans.save', { ...plan, loaded })
    ElMessage.success(tr('计划已保存'))
    await load(true)
    emit('changed')
  } catch (cause) {
    actionError.value = errorMessage(cause)
  } finally {
    saving.value = false
  }
}

async function discard() {
  try {
    await ElMessageBox.confirm('放弃所有未保存的修改？', '放弃修改', { type: 'warning', confirmButtonText: '放弃', cancelButtonText: '取消' })
  } catch { return }
  draft.value = JSON.parse(saved.value)
}

// Leaving with unsaved changes asks first: every navigation of the console (links, back button, browser history)
// goes through the leave guard, closing or reloading the window through beforeunload.
function guardUnload(event: BeforeUnloadEvent) {
  if (dirty.value) event.preventDefault()
}
let removeGuard: (() => void) | undefined
onMounted(() => {
  removeGuard = registerLeaveGuard(() => !dirty.value || window.confirm(tr('计划有未保存的修改，确定离开？')))
  window.addEventListener('beforeunload', guardUnload)
})
onBeforeUnmount(() => {
  removeGuard?.()
  window.removeEventListener('beforeunload', guardUnload)
})

// Preview
const previewTarget = ref('')
const preview = ref<PreviewDay[]>([])
const previewError = ref('')
async function loadPreview() {
  const plan = draft.value
  if (!plan) return
  previewError.value = ''
  try {
    preview.value = await query('plans.preview', { planId: plan.id, ...previewTarget.value ? { accountId: previewTarget.value } : {}, days: 7 }) as PreviewDay[]
  } catch (cause) { previewError.value = errorMessage(cause) }
}
watch([previewTarget, sidebar, () => props.refresh], () => { if (sidebar.value) void loadPreview() })

// Import
const importer = ref<Importer>()
const importScript = ref('')
const importAccount = ref('')
const importTarget = ref<'new' | 'current'>('current')
const importBind = ref<'' | 'account' | 'script'>('')
const importRefresh = ref(0)
function openImport(item: Importer) {
  if (dirty.value) {
    ElMessage.warning(tr('请先保存或放弃修改，再导入'))
    return
  }
  importer.value = item
  importScript.value = draft.value?.referenceScriptId ?? detail.value?.referenceScriptId ?? detail.value?.scripts[0]?.id ?? ''
  importAccount.value = ''
  importTarget.value = 'current'
  importBind.value = ''
}
const importWidget = computed<Widget | undefined>(() => {
  const item = importer.value, plan = draft.value
  if (!item || !plan || !importScript.value) return undefined
  return { type: 'form', title: item.label, action: 'plans.import', fields: item.fields, result: true, submitLabel: '导入',
    fixed: { importer: item.id, scriptId: importScript.value, ...importAccount.value ? { accountId: importAccount.value } : {},
      target: importTarget.value === 'new' ? 'new' : plan.id, ...importBind.value ? { bind: importBind.value } : {} } }
})
const importAccounts = computed(() => detail.value?.accounts.filter(account => account.scriptId === importScript.value) ?? [])
// An account of another script or a binding to no account cannot be submitted.
watch(importScript, () => { importAccount.value = '' })
watch(importAccount, value => { if (!value && importBind.value === 'account') importBind.value = '' })
function imported() {
  importRefresh.value++
  emit('changed')
  void load(true)
}

/** Without a chosen script the reference is automatic; the placeholder names the script that is used then. */
const referencePlaceholder = computed(() => {
  const plan = draft.value, info = detail.value
  if (!info) return ''
  // plans.get resolves the stored reference; once it is cleared the server falls back to the first bound script.
  const fallback = plan && !plan.referenceScriptId && info.plan.referenceScriptId ? undefined : info.scripts.find(script => script.id === info.referenceScriptId)
  return fallback ? trf('自动（{name}）', { name: fallback.name }) : tr('自动（第一个绑定它的托管）')
})

const sections = reactive({ basic: true, reference: false, bindings: true, preview: false, imports: false })
</script>

<template>
  <section class="plan-editor" :class="{ 'with-sidebar': sidebar }" :aria-busy="!draft && !loadError">
    <header class="plan-toolbar">
      <a v-if="detail?.own && detail.owner" class="plan-back" :href="`/my-hosted/${detail.owner.id}`">{{ detail.owner.name }}</a>
      <a v-else class="plan-back" href="/plans">{{ tr('计划') }}</a>
      <span aria-hidden="true">/</span>
      <h1>{{ draft?.name ?? tr('计划') }}</h1>
      <small v-if="detail">{{ detail.adapter.title }} · {{ detail.clock }} 换日 · 今天是游戏日 {{ detail.today.date }} {{ weekdayName(String(detail.today.weekday)) }}</small>
      <el-tag v-if="detail?.owner && !detail.own" size="small">{{ trf('专属于 {name}', { name: detail.owner.name }) }}</el-tag>
      <el-tag v-if="detail && !detail.editable" size="small" type="info">{{ tr('只读') }}</el-tag>
      <span v-if="dirty" class="plan-dirty" role="status">{{ tr('有未保存的修改') }}</span>
      <div class="plan-toolbar-actions">
        <el-button v-if="detail?.editable !== false" type="primary" :loading="saving" :disabled="!dirty" @click="save">{{ tr('保存') }}</el-button>
        <el-button v-if="detail?.editable !== false" :disabled="!dirty || saving" @click="discard">{{ tr('放弃修改') }}</el-button>
        <el-button :icon="sidebar ? Expand : Fold" :aria-pressed="sidebar" @click="sidebar = !sidebar">{{ tr(sidebar ? '收起侧栏' : '计划设置') }}</el-button>
      </div>
    </header>
    <el-alert v-if="loadError || actionError" class="plan-alert" :title="loadError || actionError" type="error" :closable="false" show-icon />

    <div v-if="draft && detail" class="plan-body">
      <div class="plan-canvas">
        <table class="plan-grid">
          <thead>
            <tr>
              <th class="plan-corner" scope="col">{{ tr('字段') }}</th>
              <th v-for="column in columns" :key="column.id" scope="col" :class="{ 'is-today': column.today }">
                <span>{{ column.label }}</span>
                <small v-if="column.today" class="plan-today">{{ tr('今天') }}</small>
                <el-button v-if="column.kind === 'date'" link size="small" :icon="Close" :aria-label="`删除指定日期 ${column.key}`" @click="removeDate(column.key)" />
              </th>
              <th class="plan-add-date" scope="col">
                <el-date-picker v-model="newDate" type="date" value-format="YYYY-MM-DD" :placeholder="tr('+ 指定日期')" size="small" :prefix-icon="Plus"
                  :clearable="false" :disabled-date="oldDate" @update:model-value="addDate" />
              </th>
            </tr>
          </thead>
          <tbody>
            <tr class="plan-run-row">
              <th scope="row">{{ tr('当天运行') }}</th>
              <td v-for="column in columns" :key="column.id" :class="{ 'is-today': column.today }">
                <button type="button" class="plan-cell" :class="{ inherited: !runCell(column), off: slotOf(column)?.run === false }"
                  aria-haspopup="dialog" :aria-label="cellLabel(tr('当天运行'), column, runCell(column))" @click="edit($event, column, 'run')">{{ runCell(column) ?? tr('继承') }}</button>
              </td>
              <td />
            </tr>
            <template v-for="group in groups" :key="group.title">
              <tr class="plan-group-row"><th :colspan="columns.length + 2" scope="rowgroup">{{ group.title }}</th></tr>
              <tr v-for="row in group.rows" :key="`${row.part}.${row.field.key}`">
                <th scope="row" :title="row.field.hint">{{ row.field.label }}</th>
                <td v-for="column in columns" :key="column.id" :class="{ 'is-today': column.today }">
                  <button type="button" class="plan-cell" :class="{ inherited: !cell(row, column).set }" :title="cell(row, column).title"
                    aria-haspopup="dialog" :aria-label="cellLabel(row.field.label, column, cell(row, column).set ? cell(row, column).title : undefined)"
                    @click="edit($event, column, 'field', row)">{{ cell(row, column).set ? cell(row, column).text : tr('继承') }}</button>
                </td>
                <td />
              </tr>
            </template>
            <tr class="plan-note-row">
              <th scope="row">{{ tr('说明') }}</th>
              <td v-for="column in columns" :key="column.id" :class="{ 'is-today': column.today }">
                <button type="button" class="plan-cell" :class="{ inherited: !slotOf(column)?.note }" :title="slotOf(column)?.note"
                  aria-haspopup="dialog" :aria-label="cellLabel(tr('说明'), column, slotOf(column)?.note)" @click="edit($event, column, 'note')">{{ slotOf(column)?.note ?? '—' }}</button>
              </td>
              <td />
            </tr>
          </tbody>
        </table>
        <p v-if="!groups.length" class="management-empty">{{ tr('该专项没有可在计划中设置的字段。') }}</p>
      </div>

      <aside v-if="sidebar" class="plan-sidebar" :aria-label="tr('计划设置')">
        <details :open="sections.basic" @toggle="sections.basic = ($event.target as HTMLDetailsElement).open">
          <summary>{{ tr('基本信息') }}</summary>
          <label class="plan-field"><span>{{ tr('名称') }}</span><el-input v-model="draft.name" maxlength="60" /></label>
          <label class="plan-field"><span>{{ tr('说明') }}</span><el-input v-model="draft.description" type="textarea" :rows="3" maxlength="500" /></label>
          <p class="plan-field"><span>{{ tr('专项') }}</span>{{ detail.adapter.title }}</p>
          <label class="plan-field"><span>{{ tr('周期') }}</span>
            <el-select :model-value="draft.cycle.kind" @update:model-value="setCycle">
              <el-option :label="tr('每天相同')" value="fixed" />
              <el-option :label="tr('按星期')" value="weekly" />
              <el-option :label="tr('轮换')" value="rotate" />
            </el-select>
          </label>
          <template v-if="draft.cycle.kind === 'rotate'">
            <label class="plan-field"><span>{{ tr('轮换天数') }}</span><el-input-number v-model="rotateLength" :min="2" :max="31" :step="1" /></label>
            <label class="plan-field"><span>{{ tr('今天是第几天') }}</span><el-input-number v-model="rotateDay" :min="1" :max="rotateLength" :step="1" /></label>
          </template>
          <p class="plan-hint">按{{ detail.clock }}换日。账号所在服务器不同时，按各自的游戏日取当天的列。</p>
        </details>
        <details v-if="!detail.own" :open="sections.reference" @toggle="sections.reference = ($event.target as HTMLDetailsElement).open">
          <summary>{{ tr('选项参照托管') }}</summary>
          <p class="plan-hint">{{ tr('选项（如关卡、配置）按这个托管已保存的设置读取。') }}</p>
          <el-select :model-value="draft.referenceScriptId ?? ''" clearable value-on-clear="" :placeholder="referencePlaceholder"
            @update:model-value="value => { if (draft) { if (value) draft.referenceScriptId = value; else delete draft.referenceScriptId } }">
            <el-option v-for="script in detail.scripts" :key="script.id" :value="script.id" :label="script.name" />
          </el-select>
        </details>
        <details v-if="!detail.own" :open="sections.bindings" @toggle="sections.bindings = ($event.target as HTMLDetailsElement).open">
          <summary>{{ tr('绑定情况') }}</summary>
          <template v-for="[title, links] in ([['账号', detail.bindings.accounts], ['托管', detail.bindings.scripts], ['队列', detail.bindings.queues]] as const)" :key="title">
            <p class="plan-field"><span>{{ title }}</span>
              <template v-if="links.length"><a v-for="link in links" :key="link.id" :href="link.href" class="plan-link">{{ link.name }}</a></template>
              <template v-else>—</template>
            </p>
          </template>
          <p class="plan-hint">{{ tr('在账号、托管或队列的编辑页选择此计划。多个计划同时生效时，账号优先于托管，托管优先于队列。') }}</p>
        </details>
        <details :open="sections.preview" @toggle="sections.preview = ($event.target as HTMLDetailsElement).open; if (sections.preview) loadPreview()">
          <summary>{{ tr('预览') }}</summary>
          <p class="plan-hint">{{ tr(detail.owner ? '按已保存的计划列出未来 7 个游戏日的有效值。' : '按已保存的计划列出未来 7 个游戏日的有效值。选择账号时合并它的全部计划。') }}</p>
          <el-select v-if="!detail.owner" v-model="previewTarget" clearable value-on-clear="" :placeholder="tr('只看本计划')">
            <el-option v-for="account in detail.accounts" :key="account.id" :value="account.id" :label="account.name + (account.bound ? '（已绑定）' : '')" />
          </el-select>
          <el-alert v-if="previewError" :title="previewError" type="error" :closable="false" />
          <ol class="plan-preview">
            <li v-for="day in preview" :key="day.date">
              <strong>{{ day.date }} {{ day.weekday }}</strong>
              <span v-if="!day.run" class="plan-off">{{ tr('不运行') }}</span>
              <ul>
                <li v-for="value in day.values" :key="`${value.part}.${value.key}`">{{ value.label }}：{{ value.value }} <small>{{ value.source }}</small></li>
                <li v-if="!day.values.length" class="plan-hint">{{ tr('沿用托管和账号的设置') }}</li>
              </ul>
            </li>
          </ol>
        </details>
        <details v-if="detail.importers.length" :open="sections.imports" @toggle="sections.imports = ($event.target as HTMLDetailsElement).open">
          <summary>{{ tr('导入') }}</summary>
          <div v-for="item in detail.importers" :key="item.id" class="plan-importer">
            <strong>{{ item.label }}</strong>
            <p v-if="item.description" class="plan-hint">{{ item.description }}</p>
            <el-button size="small" @click="openImport(item)">{{ tr('导入') }}</el-button>
          </div>
        </details>
      </aside>
    </div>

    <el-popover v-if="editing" :visible="true" :virtual-ref="editing.anchor" virtual-triggering placement="bottom" :width="popoverWidth" trigger="click">
      <div ref="popover" class="plan-popover" role="dialog" :aria-label="editing.kind === 'run' ? tr('当天运行') : editing.kind === 'note' ? tr('说明') : editingField?.label"
        @keydown.esc="closeEditor">
        <strong>{{ editing.kind === 'run' ? tr('当天运行') : editing.kind === 'note' ? tr('说明') : editingField?.label }} · {{ editing.column.label }}</strong>
        <el-radio-group v-if="editing.kind === 'run'" v-model="editing.run">
          <el-radio value="">{{ tr('继承') }}</el-radio>
          <el-radio :value="true">{{ tr('运行') }}</el-radio>
          <el-radio :value="false">{{ tr('不运行') }}</el-radio>
        </el-radio-group>
        <el-input v-else-if="editing.kind === 'note'" v-model="editing.value as string" type="textarea" :rows="3" maxlength="200" />
        <template v-else-if="editing.row">
          <FieldInput v-model="editing.value" :field="editing.row.field" :result="sources.results[editing.source ?? sourceKey(editing.row.part, editing.row.field.key)]"
            :loading="Boolean(sources.loading[editing.source ?? sourceKey(editing.row.part, editing.row.field.key)])" :clearable="true"
            :script-id="context.scriptId ?? undefined" :account-id="context.accountId" :inputs="dependencies(editing.row.field, editing.inputs ?? context.values)"
            @error="message => { if (editing) editing.error = message }" @validity="valid => { if (editing) editing.invalid = !valid }" @refresh-options="refreshEdited" />
          <p v-if="editing.row.field.hint" class="plan-hint">{{ editing.row.field.hint }}</p>
        </template>
        <p v-if="editing.error" class="plan-error" role="alert">{{ editing.error }}</p>
        <div class="plan-popover-actions">
          <el-button v-if="detail?.editable !== false" size="small" type="primary" :disabled="editing.invalid === true" @click="applyEdit">{{ tr('确定') }}</el-button>
          <el-button v-if="detail?.editable !== false" size="small" @click="clearEdit">{{ tr('清除覆盖') }}</el-button>
          <el-button size="small" @click="closeEditor">{{ tr('取消') }}</el-button>
        </div>
      </div>
    </el-popover>

    <el-dialog :model-value="!!importer" :title="importer?.label" width="min(640px, 94vw)" @update:model-value="value => { if (!value) importer = undefined }">
      <div v-if="importer" class="plan-import">
        <p v-if="importer.description" class="plan-hint">{{ importer.description }}</p>
        <label class="plan-field"><span>{{ tr('读取的托管') }}</span>
          <el-select v-model="importScript"><el-option v-for="script in detail?.scripts ?? []" :key="script.id" :value="script.id" :label="script.name" /></el-select>
        </label>
        <label class="plan-field"><span>{{ tr('账号（可选）') }}</span>
          <el-select v-model="importAccount" clearable value-on-clear=""><el-option v-for="account in importAccounts" :key="account.id" :value="account.id" :label="account.name" /></el-select>
        </label>
        <label class="plan-field"><span>{{ tr('导入到') }}</span>
          <el-radio-group v-model="importTarget"><el-radio value="current">{{ tr('替换本计划的设置') }}</el-radio><el-radio value="new">{{ tr('新建计划') }}</el-radio></el-radio-group>
        </label>
        <label class="plan-field"><span>{{ tr('同时绑定') }}</span>
          <el-radio-group v-model="importBind"><el-radio value="">{{ tr('不绑定') }}</el-radio><el-radio value="script">{{ tr('托管') }}</el-radio>
            <el-radio value="account" :disabled="!importAccount">{{ tr('账号') }}</el-radio></el-radio-group>
        </label>
        <WidgetSection v-if="importWidget" :key="JSON.stringify(importWidget.fixed)" :widget="importWidget" :refresh="importRefresh" :compact-tables="false"
          @changed="imported" @navigate="imported" />
        <p v-else class="plan-hint">{{ tr('请先创建该专项的托管。') }}</p>
      </div>
    </el-dialog>
  </section>
</template>

<style scoped>
.plan-editor { display: grid; grid-template-rows: auto auto 1fr; height: 100%; min-height: 0; box-sizing: border-box; }
.plan-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; padding: 12px 18px; border-bottom: 1px solid var(--line); }
.plan-toolbar h1 { margin: 0; font-size: 17px; }
.plan-toolbar small { color: var(--muted); }
.plan-back { color: var(--muted); text-decoration: none; }
.plan-dirty { color: var(--el-color-warning); font-size: 12px; }
.plan-toolbar-actions { display: flex; gap: 8px; margin-left: auto; }
.plan-toolbar-actions .el-button { margin: 0; }
.plan-alert { margin: 8px 18px 0; width: auto; }
.plan-body { display: grid; grid-template-columns: minmax(0, 1fr); min-height: 0; }
.with-sidebar .plan-body { grid-template-columns: minmax(0, 1fr) 340px; }
.plan-canvas { min-width: 0; min-height: 0; overflow: auto; }
.plan-grid { border-collapse: separate; border-spacing: 0; min-width: 100%; font-size: 13px; }
.plan-grid th, .plan-grid td { border-right: 1px solid var(--line); border-bottom: 1px solid var(--line); padding: 0; }
.plan-grid thead th { position: sticky; top: 0; z-index: 2; background: var(--mas-surface); padding: 8px 10px; font-weight: 600; white-space: nowrap; }
.plan-grid tbody th { position: sticky; left: 0; z-index: 1; background: var(--mas-surface); padding: 6px 12px; text-align: left; font-weight: 500; min-width: 140px; max-width: 220px; }
.plan-grid .plan-corner { left: 0; z-index: 3; text-align: left; }
.plan-group-row th { background: var(--mas-subtle) !important; color: var(--muted); font-size: 12px; }
.plan-grid .is-today { background: var(--mas-selected); }
.plan-today { margin-left: 4px; color: var(--el-color-primary); }
.plan-cell { display: block; width: 100%; min-width: 96px; max-width: 220px; min-height: 34px; padding: 6px 10px; border: 0; background: transparent; color: inherit;
  font: inherit; text-align: left; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.plan-cell:hover, .plan-cell:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: -2px; }
.plan-cell.inherited { color: var(--muted); opacity: .7; }
.plan-cell.off { color: var(--el-color-danger); }
.plan-add-date { min-width: 150px; }
.plan-sidebar { min-height: 0; overflow: auto; border-left: 1px solid var(--line); padding: 8px 14px 18px; display: grid; align-content: start; gap: 6px; }
.plan-sidebar details { border-bottom: 1px solid var(--line); padding: 8px 0; }
.plan-sidebar summary { cursor: pointer; font-weight: 600; padding: 4px 0; }
.plan-field { display: grid; gap: 4px; margin: 8px 0; }
.plan-field > span { color: var(--muted); font-size: 12px; }
.plan-link { display: block; overflow-wrap: anywhere; }
.plan-hint { margin: 6px 0; color: var(--muted); font-size: 12px; line-height: 1.6; }
.plan-error { color: var(--el-color-danger); font-size: 12px; margin: 4px 0; }
.plan-off { margin-left: 6px; color: var(--el-color-danger); font-size: 12px; }
.plan-preview { margin: 8px 0 0; padding-left: 0; list-style: none; display: grid; gap: 8px; font-size: 12px; }
.plan-preview ul { margin: 2px 0 0; padding-left: 16px; }
.plan-preview small { color: var(--muted); }
.plan-importer { display: grid; gap: 4px; justify-items: start; margin: 8px 0; }
.plan-popover { display: grid; gap: 8px; max-height: 70vh; overflow: auto; }
.plan-popover-actions { display: flex; gap: 6px; }
.plan-popover-actions .el-button { margin: 0; }
@media (max-width: 900px) {
  .with-sidebar .plan-body { grid-template-columns: minmax(0, 1fr); }
  .plan-sidebar { border-left: 0; border-top: 1px solid var(--line); }
}
</style>
