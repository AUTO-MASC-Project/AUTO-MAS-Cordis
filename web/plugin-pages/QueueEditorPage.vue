<script setup lang="ts">
import { ArrowDown, ArrowUp, Delete, Plus } from '@element-plus/icons-vue'
import { ElMessageBox } from 'element-plus'
import 'element-plus/es/components/message-box/style/css'
import { computed, ref, watch } from 'vue'
import { act, errorMessage, options, query, type Field, type Page } from '../api'
import { formIssues, visibleFields } from '../../server/fields'
import type { QueueItem } from './scheduler-model'

type Slot = { id: string; time: string; weekdays?: number[]; enabled: boolean }
type Trigger = 'startup' | 'daily' | 'interval'
type QueueConfig = {
  id: string
  name: string
  enabled: boolean
  executionTarget: 'desktop-session' | null
  /** Only sent to accounts that may start programs on the host. */
  scriptBefore?: string
  scriptAfter?: string
  extensionFields: ExtensionField[]
  /** Values by plugin and then field key; every plugin of `extensionFields` has an entry. */
  extensions: Record<string, Record<string, string | number | boolean>>
  desktopEnabled: boolean
  items: QueueItem[]
  triggers: {
    startup: 'never' | 'always' | 'daily-first'
    daily: { enabled: boolean; slots: Slot[] }
    interval: { enabled: boolean; minutes: number; anchor: 'start' | 'finish' }
  }
  running: boolean
  nextInterval?: string
  /** Queue plans, at most one per adapter (docs/contracts/plans.md §2.5). */
  planIds: string[]
  scriptAdapters: Record<string, string>
  planAdapters: { id: string; title: string }[]
  plans: { id: string; name: string; adapter: string }[]
}
type Option = { label: string; value: string }
/** `plugin` names the namespace that holds the value: `extensions[plugin][key]`. */
type ExtensionField = Field & { kind?: 'text' | 'number' | 'boolean' | 'select'; plugin: string }

/** Each plugin's fields form their own form: visibility and issues only look at that plugin's values. */
const extensionPlugins = computed(() => {
  const plugins = new Map<string, ExtensionField[]>()
  for (const field of draft.value?.extensionFields ?? []) plugins.set(field.plugin, [...plugins.get(field.plugin) ?? [], field])
  return [...plugins]
})
const extensionValues = (plugin: string) => draft.value?.extensions[plugin] ?? {}
const extensionGroups = computed(() => {
  const groups = new Map<string, ExtensionField[]>()
  for (const [plugin, fields] of extensionPlugins.value) {
    for (const field of visibleFields(fields, extensionValues(plugin)) as ExtensionField[]) {
      const name = field.section ?? '扩展设置'
      groups.set(name, [...groups.get(name) ?? [], field])
    }
  }
  return [...groups]
})
const extensionKey = (plugin: string, key: string) => `${plugin}\u0000${key}`
// Required and constraint issues of the visible extension fields, checked the same way the server does.
const extensionIssues = computed(() => new Map(extensionPlugins.value.flatMap(([plugin, fields]) => formIssues(fields, extensionValues(plugin))
  .map(issue => [extensionKey(plugin, issue.key), issue.message] as const))))
const extensionIssue = (field: ExtensionField) => extensionIssues.value.get(extensionKey(field.plugin, field.key))
const extensionsValid = computed(() => !extensionIssues.value.size)

const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: []; navigate: [path: string] }>()
const id = computed(() => /^\/queues\/([\w-]+)\/edit$/u.exec(props.page.path ?? '')?.[1] ?? '')
const saved = ref<QueueConfig>()
const draft = ref<QueueConfig>()
const scripts = ref<Option[]>([])
const loadError = ref('')
const actionError = ref('')
const pending = ref(false)
const weekdayChoices = [1, 2, 3, 4, 5, 6, 0].map(value => ({ value, label: '周' + '日一二三四五六'[value] }))
const allDays = weekdayChoices.map(day => day.value)
const rowId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('')
const newItem = () => ({ id: rowId(), scriptId: '' })
const newSlot = () => ({ id: rowId(), time: '09:00', enabled: true })
const nextInterval = computed(() => {
  const time = saved.value?.nextInterval
  return time ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(time)) : '—'
})

let loadedId: string | undefined
watch([id, () => props.refresh], async ([queueId], _, onCleanup) => {
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  if (loadedId !== queueId) {
    draft.value = undefined
    actionError.value = ''
  }
  try {
    const [config, listed] = await Promise.all([
      query('queues.config', { id: queueId }, controller.signal) as Promise<QueueConfig>,
      options('queues.scripts', {}, controller.signal),
    ])
    if (controller.signal.aborted) return
    if (listed.state === 'failed') {
      loadError.value = `无法读取托管列表：${listed.message ?? '未知错误'}`
      return
    }
    saved.value = config
    scripts.value = listed.options.map(option => ({ label: option.label, value: String(option.value) }))
    if (loadedId !== queueId) {
      // The saved snapshot is kept separate so background refreshes cannot replace the draft.
      const editable: QueueConfig = JSON.parse(JSON.stringify(config))
      if (!editable.items.length) editable.items.push(newItem())
      for (const field of editable.extensionFields) editable.extensions[field.plugin] ??= {}
      draft.value = editable
      loadedId = queueId
    }
    loadError.value = ''
  } catch (error) {
    if (!controller.signal.aborted) loadError.value = errorMessage(error)
  }
}, { immediate: true })

const triggers = computed<Trigger[]>({
  get() {
    const config = draft.value?.triggers
    if (!config) return []
    const enabled: Trigger[] = []
    if (config.startup !== 'never') enabled.push('startup')
    if (config.daily.enabled) enabled.push('daily')
    if (config.interval.enabled) enabled.push('interval')
    return enabled
  },
  set(enabled) {
    const config = draft.value?.triggers
    if (!config) return
    config.startup = enabled.includes('startup') ? config.startup === 'never' ? 'always' : config.startup : 'never'
    config.daily.enabled = enabled.includes('daily')
    config.interval.enabled = enabled.includes('interval')
    if (config.daily.enabled && !config.daily.slots.length) config.daily.slots.push(newSlot())
  },
})

// One plan select per adapter that has plannable fields and appears in the queue.
const planGroups = computed(() => {
  const config = draft.value
  if (!config) return []
  const present = new Set(config.items.map(item => config.scriptAdapters[item.scriptId]).filter(Boolean))
  return config.planAdapters.filter(adapter => present.has(adapter.id))
    .map(adapter => ({ ...adapter, plans: config.plans.filter(plan => plan.adapter === adapter.id) }))
})

function planFor(adapter: string) {
  const config = draft.value
  return config?.planIds.find(id => config.plans.find(plan => plan.id === id)?.adapter === adapter) ?? ''
}

function setPlan(adapter: string, planId: string) {
  const config = draft.value
  if (!config) return
  config.planIds = config.planIds.filter(id => config.plans.find(plan => plan.id === id)?.adapter !== adapter)
  if (planId) config.planIds.push(planId)
}

function move<T>(rows: T[], index: number, step: number) {
  const next = index + step
  if (next >= 0 && next < rows.length) [rows[index], rows[next]] = [rows[next], rows[index]]
}

function setScript(item: QueueItem, scriptId: string) {
  if (item.scriptId === scriptId) return
  if (item.scriptId) item.id = rowId()
  item.scriptId = scriptId
}

function toggleDay(row: QueueItem | Slot, day: number, event: Event) {
  const options = row.weekdays ?? allDays
  row.weekdays = (event.currentTarget as HTMLInputElement).checked ? [...options, day] : options.filter(value => value !== day)
}

const hasScripts = computed(() => draft.value?.scriptBefore !== undefined && draft.value.scriptAfter !== undefined)

async function saveQueue() {
  const config = draft.value
  if (!config || pending.value || !extensionsValid.value) return
  pending.value = true
  actionError.value = ''
  try {
    const present = new Set(planGroups.value.map(group => group.id))
    const planIds = config.planIds.filter(id => present.has(config.plans.find(plan => plan.id === id)?.adapter ?? ''))
    await act('queues.save', { id: config.id || undefined, name: config.name, enabled: config.enabled, planIds,
      items: config.items, triggers: config.triggers, executionTarget: config.executionTarget,
      ...hasScripts.value ? { scriptBefore: config.scriptBefore, scriptAfter: config.scriptAfter } : {}, extensions: config.extensions })
    emit('changed')
    emit('navigate', '/queues/manage')
  } catch (error) {
    actionError.value = errorMessage(error)
  } finally {
    pending.value = false
  }
}

async function resetInterval() {
  if (!id.value || pending.value) return
  pending.value = true
  actionError.value = ''
  try {
    await act('queues.reset-interval', { id: id.value })
    emit('changed')
  } catch (error) {
    actionError.value = errorMessage(error)
  } finally {
    pending.value = false
  }
}

async function deleteQueue() {
  const config = saved.value
  if (!config?.id || config.running || pending.value) return
  try {
    await ElMessageBox.confirm('确定删除队列「' + config.name + '」？已生成的任务历史会保留。', '删除队列', {
      type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消',
    })
  } catch { return }
  pending.value = true
  actionError.value = ''
  try {
    await act('queues.delete', { id: config.id })
    emit('changed')
    emit('navigate', '/queues/manage')
  } catch (error) {
    actionError.value = errorMessage(error)
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <section class="management-panel queue-editor" aria-label="队列配置" :aria-busy="!draft && !loadError">
    <el-alert v-if="loadError || actionError" :title="loadError || actionError" :closable="false" type="error" show-icon />
    <p v-if="!draft && !loadError" role="status">正在读取队列配置…</p>
    <form v-if="draft" class="queue-form" :inert="pending" @submit.prevent="saveQueue">
      <div class="queue-columns">
        <div class="queue-column">
          <label class="queue-field">
            <span>队列名称</span>
            <el-input v-model="draft.name" aria-label="队列名称" required />
          </label>
          <fieldset class="queue-fieldset">
            <legend>托管（按执行顺序）</legend>
            <div v-for="(item, index) in draft.items" :key="item.id" class="queue-rule">
              <div class="queue-rule-heading">
                <el-select :model-value="item.scriptId" :aria-label="'第 ' + (index + 1) + ' 项托管'" placeholder="请选择托管" filterable
                  @update:model-value="value => setScript(item, value)">
                  <el-option v-if="item.scriptId && !scripts.some(script => script.value === item.scriptId)" :value="item.scriptId" label="托管已不存在" disabled />
                  <el-option v-for="option in scripts" :key="option.value" :value="option.value" :label="option.label" />
                </el-select>
                <div class="queue-row-actions">
                  <el-button :icon="ArrowUp" :aria-label="'上移第 ' + (index + 1) + ' 项托管'" :disabled="index === 0" @click="move(draft.items, index, -1)" />
                  <el-button :icon="ArrowDown" :aria-label="'下移第 ' + (index + 1) + ' 项托管'" :disabled="index === draft.items.length - 1" @click="move(draft.items, index, 1)" />
                  <el-button :icon="Delete" :aria-label="'移除第 ' + (index + 1) + ' 项托管'" @click="draft.items.splice(index, 1)" />
                </div>
              </div>
              <div class="queue-days" role="group" :aria-label="'第 ' + (index + 1) + ' 项托管指定星期（按各游戏的游戏日）'">
                <span class="queue-hint">指定星期（按各游戏的游戏日）</span>
                <span class="queue-weekdays">
                  <label v-for="day in weekdayChoices" :key="day.value" :title="day.label">
                    <input type="checkbox" :aria-label="day.label" :checked="(item.weekdays ?? allDays).includes(day.value)" @change="toggleDay(item, day.value, $event)" />
                    <span aria-hidden="true">{{ day.label.slice(1) }}</span>
                  </label>
                </span>
              </div>
            </div>
            <el-button :icon="Plus" @click="draft.items.push(newItem())">添加托管</el-button>
          </fieldset>

          <fieldset v-if="planGroups.length" class="queue-fieldset">
            <legend>队列计划</legend>
            <small class="queue-hint">只在本队列运行时生效，优先级低于托管和账号的计划。每个专项最多选择一个。</small>
            <label v-for="group in planGroups" :key="group.id" class="queue-field">
              <span>{{ group.title }}</span>
              <el-select :model-value="planFor(group.id)" :aria-label="group.title + '的队列计划'" clearable placeholder="不使用计划" value-on-clear=""
                @update:model-value="value => setPlan(group.id, value ?? '')">
                <el-option v-for="plan in group.plans" :key="plan.id" :value="plan.id" :label="plan.name" />
              </el-select>
            </label>
          </fieldset>

          <label v-if="saved?.desktopEnabled || draft.executionTarget" class="queue-field">
            <span>执行位置</span>
            <el-select :model-value="draft.executionTarget ?? 'main'" aria-label="执行位置"
              @update:model-value="value => { if (draft) draft.executionTarget = value === 'desktop-session' ? value : null }">
              <el-option label="主桌面" value="main" />
              <el-option label="Windows 桌面分身" value="desktop-session" :disabled="!saved?.desktopEnabled" />
            </el-select>
          </label>
        </div>
        <div class="queue-column">
          <label class="queue-enabled">
            <input v-model="draft.enabled" type="checkbox" /> 启用自动调度
          </label>
          <label class="queue-field">
            <span>触发方式</span>
            <el-select v-model="triggers" multiple aria-label="触发方式" placeholder="仅手动运行">
              <el-option label="服务启动时" value="startup" />
              <el-option label="每周指定时段" value="daily" />
              <el-option label="按间隔" value="interval" />
            </el-select>
          </label>
          <label v-if="triggers.includes('startup')" class="queue-field">
            <span>启动频率</span>
            <el-select v-model="draft.triggers.startup" aria-label="启动频率">
              <el-option label="每次启动" value="always" />
              <el-option label="每日首次启动" value="daily-first" />
            </el-select>
          </label>
          <fieldset v-if="triggers.includes('daily')" class="queue-fieldset">
            <legend>定时时刻</legend>
            <small class="queue-hint">按后端主机本地时间运行。</small>
            <div v-for="(slot, index) in draft.triggers.daily.slots" :key="slot.id" class="queue-rule">
              <div class="queue-rule-heading">
                <label class="queue-time">
                  <span>{{ index === 0 ? '运行时刻（HH:MM）' : '运行时刻 ' + (index + 1) + '（HH:MM）' }}</span>
                  <input v-model="slot.time" type="time" required />
                </label>
                <div class="queue-row-actions">
                  <label><input v-model="slot.enabled" type="checkbox" /> 启用此时刻</label>
                  <el-button :icon="Delete" :aria-label="'移除时刻 ' + (index + 1)" @click="draft.triggers.daily.slots.splice(index, 1)" />
                </div>
              </div>
              <div class="queue-days" role="group" :aria-label="'时刻 ' + (index + 1) + ' 执行星期'">
                <span class="queue-weekdays">
                  <label v-for="day in weekdayChoices" :key="day.value" :title="day.label">
                    <input type="checkbox" :aria-label="day.label" :checked="(slot.weekdays ?? allDays).includes(day.value)" @change="toggleDay(slot, day.value, $event)" />
                    <span aria-hidden="true">{{ day.label.slice(1) }}</span>
                  </label>
                </span>
              </div>
            </div>
            <el-button :icon="Plus" @click="draft.triggers.daily.slots.push(newSlot())">添加时刻</el-button>
          </fieldset>
          <fieldset v-if="triggers.includes('interval')" class="queue-fieldset">
            <legend>间隔设置</legend>
            <label class="queue-field">
              <span>运行间隔（分钟）</span>
              <el-input-number v-model="draft.triggers.interval.minutes" aria-label="运行间隔（分钟）" :min="1" :max="10080" :step="1" />
            </label>
            <label class="queue-field">
              <span>间隔计时起点</span>
              <el-select v-model="draft.triggers.interval.anchor" aria-label="间隔计时起点">
                <el-option label="上次间隔触发" value="start" />
                <el-option label="队列上次结束" value="finish" />
              </el-select>
            </label>
            <div v-if="saved?.id && saved.triggers.interval.enabled" class="queue-interval-status">
              <span>下次间隔触发 {{ nextInterval }}</span>
              <el-button :disabled="saved.running" @click="resetInterval">重置间隔</el-button>
            </div>
          </fieldset>
          <fieldset v-if="hasScripts" class="queue-fieldset">
            <legend>队列脚本</legend>
            <label class="queue-field">
              <span>任务前脚本</span>
              <el-input v-model="draft.scriptBefore" placeholder="留空表示不运行" />
            </label>
            <label class="queue-field">
              <span>任务后脚本</span>
              <el-input v-model="draft.scriptAfter" placeholder="留空表示不运行" />
            </label>
            <span class="queue-hint">前置脚本在队列开始处理第一个任务前运行一次，后置脚本在队列结束后运行一次，即使任务失败也会运行。脚本失败只记录日志，不会中断队列。</span>
          </fieldset>
          <fieldset v-for="[group, fields] in extensionGroups" :key="group" class="queue-fieldset">
            <legend>{{ group }}</legend>
            <template v-for="field in fields" :key="extensionKey(field.plugin, field.key)">
              <label v-if="field.kind === 'boolean'" class="queue-enabled">
                <input v-model="draft.extensions[field.plugin][field.key]" type="checkbox" /> {{ field.label }}
              </label>
              <label v-else class="queue-field">
                <span>{{ field.label }}</span>
                <el-select v-if="field.kind === 'select'" v-model="draft.extensions[field.plugin][field.key]" :aria-label="field.label">
                  <el-option v-for="option in field.options" :key="String(option.value)" :label="option.label" :value="option.value" />
                </el-select>
                <el-input-number v-else-if="field.kind === 'number'" v-model="draft.extensions[field.plugin][field.key] as number" :min="field.min" :max="field.max" :step="field.step" />
                <el-input v-else v-model="draft.extensions[field.plugin][field.key] as string" :maxlength="field.maxLength" />
              </label>
              <span v-if="extensionIssue(field)" class="queue-error" role="alert">{{ extensionIssue(field) }}</span>
              <span v-if="field.hint" class="queue-hint">{{ field.hint }}</span>
            </template>
          </fieldset>
        </div>
      </div>
      <div class="queue-editor-actions">
        <el-button type="primary" native-type="submit" :loading="pending" :disabled="!extensionsValid">保存队列</el-button>
        <el-button tag="a" href="/queues/manage">取消</el-button>
        <el-button v-if="id" type="danger" plain :disabled="saved?.running" @click="deleteQueue">删除队列</el-button>
      </div>
    </form>
  </section>
</template>

<style scoped>
.queue-editor { padding: 16px; }
.queue-columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(480px, 100%), 1fr)); align-items: start; gap: 14px; }
.queue-column { display: grid; min-width: 0; gap: 14px; }
.queue-form, .queue-fieldset { display: grid; gap: 14px; }
.queue-field { display: grid; gap: 6px; }
.queue-fieldset { min-width: 0; margin: 0; padding: 12px; border: 1px solid var(--line); border-radius: 8px; }
.queue-fieldset > .el-button { justify-self: start; }
.queue-rule { display: grid; gap: 10px; }
.queue-rule + .queue-rule { padding-top: 12px; border-top: 1px solid var(--line); }
.queue-rule-heading, .queue-editor-actions, .queue-interval-status { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.queue-rule-heading > .el-select { flex: 1 1 200px; min-width: 0; }
.queue-row-actions, .queue-days { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.queue-row-actions > .el-button { margin: 0; }
.queue-enabled { display: inline-flex; align-items: center; gap: 4px; }
.queue-weekdays { display: inline-flex; overflow: hidden; border: 1px solid var(--line); border-radius: 7px; }
.queue-weekdays label { position: relative; display: block; }
.queue-weekdays input { position: absolute; inset: 0; margin: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
.queue-weekdays label span { display: grid; place-items: center; width: 34px; height: 30px; font-size: 13px; color: var(--mas-muted); }
.queue-weekdays label + label span { border-left: 1px solid var(--line); }
.queue-weekdays input:checked + span { background: var(--mas-selected); color: var(--mas-primary); font-weight: 600; }
.queue-weekdays input:focus-visible + span { outline: 2px solid var(--mas-primary); outline-offset: -2px; }
.queue-time { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.queue-time input { min-width: 105px; padding: 5px; color: inherit; background: inherit; border: 1px solid var(--line); border-radius: 4px; }
.queue-hint { color: var(--muted); }
.queue-error { color: var(--el-color-danger); font-size: 12px; }
</style>
<style scoped src="./management.css"></style>
