<script setup lang="ts">
import { ArrowDown, ArrowRight, Clock, Collection, VideoPause, VideoPlay, List, Operation, Tickets } from '@element-plus/icons-vue'
import { computed, ref, watch } from 'vue'
import { accountSelectionId } from '../../server/scheduler-target'
import LogViewer from '../LogViewer.vue'
import { act, errorMessage, query, type Page } from '../api'
import {
  accountsInScope, emptyScope, emptyState, engineKey, itemsInScope, pickedScopeItems, resultGroups, scopeItems, scopeSize, selectionInput, stageLabel, statusLabel, targetChoices, triggerLabel,
  type PreflightRow, type RunState, type Scope, type ScopeItem, type Targets, type TaskResult, type TimelineRow,
} from './scheduler-model'

const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: [] }>()
const targets = ref<Targets>({ queues: [], scripts: [], running: [] })
const selectedKey = ref('')
const choices = computed(() => targetChoices(targets.value, selectedKey.value))
const selection = computed(() => choices.value.get(selectedKey.value))
const selectedItems = computed(() => scopeItems(selection.value, targets.value.scripts))
const scope = ref<Scope>(emptyScope())
const draftKey = ref('')
const draftChoice = computed(() => choices.value.get(draftKey.value))
const draftItems = computed(() => scopeItems(draftChoice.value, targets.value.scripts))
const draft = ref<Scope>(emptyScope())
const draftStartIndex = computed(() => draftItems.value.findIndex(item => item.itemId === draft.value.startAtItemId))
const draftGroups = computed(() => {
  const active = new Set(itemsInScope(draft.value, draftItems.value).map(item => item.itemId))
  return draftItems.value.map((item, i) => {
    const total = item.accounts.length ? item.accounts.filter(account => account.enabled !== false).length : 1
    const checked = active.has(item.itemId)
    const ids = new Set(checked ? accountsInScope(draft.value, item).map(account => account.id) : [])
    const count = item.accounts.length ? ids.size : Number(checked && !Object.hasOwn(draft.value.accounts, item.itemId))
    return { item, ids, count, total, disabled: item.enabled === false || i < draftStartIndex.value || !total }
  })
})
const count = computed(() => scopeSize(scope.value, selectedItems.value))
const pickedItems = computed(() => pickedScopeItems(scope.value, selectedItems.value))
const draftCount = computed(() => scopeSize(draft.value, draftItems.value))
const draftTotal = computed(() => draftGroups.value.reduce((sum, group) => sum + (group.disabled ? 0 : group.total), 0))
const liveChoices = computed(() => [...choices.value].filter(([, choice]) => choice.target.kind === 'script' || choice.target.itemId))
const selectionSummary = computed(() => {
  if (state.value.running) return `本次运行 · ${state.value.rows.length} 项`
  if (!count.value) return '选择托管或账号'
  if (selection.value?.target.kind === 'queue' && !selection.value.target.itemId && count.value === scopeSize(emptyScope(), selectedItems.value)) {
    return `整个队列 · ${count.value} 项`
  }
  if (pickedItems.value.length === 1) {
    const [item] = pickedItems.value
    return item.accounts.length === 1 ? itemName(item) + ' · ' + item.accounts[0].name
      : item.accounts.length ? `${itemName(item)} · ${count.value} 个账号` : itemName(item)
  }
  return `${pickedItems.value.length} 个托管项 · ${count.value} 个执行项`
})
const closedGroups = ref(new Set<string>())
const scopeDialog = ref<HTMLDialogElement>()
const state = ref<RunState>(emptyState())
const stateVersion = ref(0)
const stateLoading = ref(false)
const targetsLoading = ref(true)
const targetsError = ref('')
const stateError = ref('')
const actionError = ref('')
const actionPending = ref(false)
const scopeChecking = ref(false)
const scopeCheckVersion = ref(0)
const preflight = ref<PreflightRow[]>([])
const preflightError = ref('')
const previewSelection = ref(false)
const groups = computed(() => {
  if (!state.value.rows.length || previewSelection.value && !state.value.running) return resultGroups(pickedItems.value, [])
  return resultGroups(selectedItems.value, state.value.rows)
})
const runRows = computed(() => state.value.rows.filter((row): row is TaskResult & { id: string } => Boolean(row.id)))
const focusedRun = ref('')
const currentRun = computed(() => runRows.value.find(row => row.id === focusedRun.value) ??
  runRows.value.find(row => row.status === 'running') ?? runRows.value.at(-1))
const currentRunId = computed(() => currentRun.value?.id)
const logs = ref<string[]>([])
const timeline = ref<TimelineRow[]>([])
const outputError = ref('')
const outputLoading = ref(false)
const followLogs = ref(true)
const outputMode = ref<'logs' | 'timeline'>('logs')
const finished = computed(() => state.value.rows.filter(row => row.status !== 'pending' && row.status !== 'running').length)
const pauseLabel = computed(() => {
  const phase = targets.value.pause?.phase
  return phase ? { pausing: '正在停止脚本', paused: '已暂停', finishing: '正在收尾' }[phase] : ''
})
function resultLabel(result?: TaskResult, enabled = true) {
  if (result?.id && result.id === targets.value.pause?.runId) return pauseLabel.value
  return statusLabel[result?.status ?? (enabled ? 'idle' : 'disabled')]
}
const runLabel = computed(() => {
  if (targets.value.pause) return '调度已锁定'
  if (state.value.connecting) return '等待桌面分身登录'
  if (state.value.stopping) return '正在停止'
  if (state.value.running) return '执行中'
  if (state.value.finished || state.value.rows.length) return '最近一次运行'
  return '等待执行'
})
const triggerText = computed(() => state.value.triggers?.map(trigger => triggerLabel[trigger]).join('、'))
const formatTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const formatDate = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
const createQueueHref = computed(() => props.page.links?.find(link => link.href === '/queues/new')?.href ?? '/queues/new')

watch(() => props.refresh, async (_, __, onCleanup) => {
  const request = new AbortController()
  onCleanup(() => request.abort())
  try {
    const data = await query('scheduler.targets', undefined, request.signal) as Targets
    if (request.signal.aborted) return
    targets.value = data
    if (data.pause) scopeDialog.value?.close()
    targetsError.value = ''
    if (data.pause && choices.value.has(data.pause.queueId)) selectedKey.value = data.pause.queueId
    else if (!selection.value) {
      const available = choices.value
      selectedKey.value = data.running.find(key => available.has(key)) ?? available.keys().next().value ?? ''
    }
  } catch (error) {
    if (!request.signal.aborted) targetsError.value = errorMessage(error)
  } finally {
    if (!request.signal.aborted) targetsLoading.value = false
  }
}, { immediate: true })

watch(selectedKey, () => {
  state.value = emptyState()
  previewSelection.value = false
  scope.value = { ...emptyScope(), all: selectedKey.value !== accountSelectionId }
  closedGroups.value = new Set()
  focusedRun.value = ''
  actionError.value = ''
  stateError.value = ''
  scopeDialog.value?.close()
}, { flush: 'sync' })

watch([selectedKey, () => props.refresh, stateVersion], async ([key], _, onCleanup) => {
  const target = selection.value?.target
  if (!key || !target) {
    stateLoading.value = false
    return
  }
  const request = new AbortController()
  onCleanup(() => request.abort())
  stateLoading.value = !state.value.started && !state.value.rows.length
  try {
    const result = await query('scheduler.run-state', target, request.signal) as RunState
    if (request.signal.aborted) return
    state.value = result
    stateError.value = ''
    if (focusedRun.value && !result.rows.some(row => row.id === focusedRun.value)) focusedRun.value = ''
  } catch (error) {
    if (!request.signal.aborted) stateError.value = errorMessage(error)
  } finally {
    if (!request.signal.aborted) stateLoading.value = false
  }
})

watch([currentRunId, outputMode], () => {
  logs.value = []
  timeline.value = []
  outputError.value = ''
}, { flush: 'sync' })

watch([currentRunId, outputMode, () => props.refresh, stateVersion], async ([id, mode], _, onCleanup) => {
  if (!id) {
    outputLoading.value = false
    return
  }
  const request = new AbortController()
  onCleanup(() => request.abort())
  outputLoading.value = !logs.value.length && !timeline.value.length
  try {
    const result = await query(mode === 'logs' ? 'runs.logs' : 'runs.timeline', { id }, request.signal)
    if (request.signal.aborted) return
    if (mode === 'logs') logs.value = result as string[]
    else timeline.value = result as TimelineRow[]
    outputError.value = ''
  } catch (error) {
    if (!request.signal.aborted) outputError.value = errorMessage(error)
  } finally {
    if (!request.signal.aborted) outputLoading.value = false
  }
})

function toggleGroup(id: string) {
  if (closedGroups.value.has(id)) closedGroups.value.delete(id)
  else closedGroups.value.add(id)
}

function openScope() {
  draftKey.value = selectedKey.value
  draft.value = { ...scope.value, items: { ...scope.value.items }, accounts: { ...scope.value.accounts } }
  clearPreflight()
  scopeDialog.value?.showModal()
}

function showQueues() {
  if (draftChoice.value?.target.kind === 'queue' && !draftChoice.value.target.itemId) return
  changeSource(targets.value.queues[0]?.id ?? '')
}

function changeSource(key: string) {
  if (!key || key === draftKey.value) return
  draftKey.value = key
  draft.value = key === selectedKey.value ? { ...scope.value, items: { ...scope.value.items }, accounts: { ...scope.value.accounts } }
    : { ...emptyScope(), all: key !== accountSelectionId }
  clearPreflight()
}

function selectAll(all: boolean) {
  draft.value = { ...draft.value, all, items: {}, accounts: {} }
  clearPreflight()
}

function saveScope() {
  if (!draftCount.value || !draftChoice.value || targets.value.pause) return
  selectedKey.value = draftKey.value
  scope.value = draft.value
  previewSelection.value = true
  actionError.value = ''
  scopeDialog.value?.close()
}

function clearPreflight() {
  scopeCheckVersion.value++
  scopeChecking.value = false
  preflight.value = []
  preflightError.value = ''
}

function setItem(id: string, event: Event) {
  draft.value.items[id] = (event.currentTarget as HTMLInputElement).checked
  delete draft.value.accounts[id]
  clearPreflight()
}

function setAccount(item: ScopeItem, id: string, event: Event) {
  const active = draft.value.items[item.itemId] ?? draft.value.all ?? true
  const current = active ? accountsInScope(draft.value, item).map(account => account.id) : []
  draft.value.accounts[item.itemId] = (event.currentTarget as HTMLInputElement).checked ? [...current, id] : current.filter(account => account !== id)
  draft.value.items[item.itemId] = draft.value.accounts[item.itemId].length > 0
  clearPreflight()
}

async function checkScope() {
  const target = draftChoice.value?.target
  if (!target || scopeChecking.value) return
  clearPreflight()
  const version = scopeCheckVersion.value
  scopeChecking.value = true
  try {
    const result = await query('queues.preflight', selectionInput(target, draft.value, draftItems.value)) as PreflightRow[]
    if (version === scopeCheckVersion.value) preflight.value = result
  } catch (error) {
    if (version === scopeCheckVersion.value) preflightError.value = errorMessage(error)
  } finally {
    if (version === scopeCheckVersion.value) scopeChecking.value = false
  }
}

async function runAction(kind: 'start' | 'stop') {
  const target = selection.value?.target
  if (!target || actionPending.value) return
  actionPending.value = true
  actionError.value = ''
  try {
    if (kind === 'start') {
      await act('runs.start', selectionInput(target, scope.value, selectedItems.value))
      previewSelection.value = false
      focusedRun.value = ''
      outputMode.value = 'logs'
      followLogs.value = true
    } else {
      await act('queues.stop', { id: engineKey(target) })
    }
  } catch (error) {
    actionError.value = errorMessage(error)
  } finally {
    actionPending.value = false
    stateVersion.value++
    emit('changed')
  }
}

async function togglePause() {
  const held = targets.value.pause
  const id = held?.queueId ?? selectedKey.value
  const runId = held?.runId ?? state.value.pausableRunId
  if (!id || !runId || actionPending.value) return
  actionPending.value = true
  actionError.value = ''
  try { await act(held ? 'queues.resume' : 'queues.pause', { id, runId }) }
  catch (error) { actionError.value = errorMessage(error) }
  finally { actionPending.value = false; stateVersion.value++; emit('changed') }
}

async function cancelDesktopStart() {
  const target = selection.value?.target
  if (!target) return
  try { await act('queues.stop', { id: engineKey(target) }) }
  catch (error) { actionError.value = errorMessage(error) }
  finally { stateVersion.value++; emit('changed') }
}

async function connectDesktopStart() {
  const target = selection.value?.target
  if (!target || actionPending.value) return
  actionPending.value = true
  actionError.value = ''
  try { await act('queues.connect-desktop', { id: engineKey(target) }) }
  catch (error) { actionError.value = errorMessage(error) }
  finally { actionPending.value = false; stateVersion.value++; emit('changed') }
}

function itemName(item: Pick<ScopeItem, 'name' | 'position'>) {
  return item.position === undefined ? item.name : item.name + '（第 ' + item.position + ' 项）'
}

function runName(row: Pick<TaskResult, 'name' | 'accountName' | 'itemId'>, items = selectedItems.value) {
  const item = items.find(item => item.itemId === row.itemId)
  const name = itemName({ name: row.name, position: item?.position })
  return row.accountName ? name + ' · ' + row.accountName : name
}

function dateLabel(value: string, timeOnly = false) {
  const date = new Date(value)
  return Number.isNaN(date.valueOf()) ? value : (timeOnly ? formatTime : formatDate).format(date)
}
</script>

<template>
  <section class="scheduler-workbench" aria-label="调度工作台">
    <el-alert v-if="targetsError || stateError || actionError" :title="actionError || targetsError || stateError" type="error" :closable="false" show-icon />
    <div v-if="targets.pause" class="workbench-toolbar" role="status" data-mas-surface="card">
      <strong>{{ pauseLabel }}</strong>
      <span v-if="targets.pause.phase === 'paused'">游戏和模拟器已保留。取消暂停后将执行本次收尾，再继续调度。</span>
      <el-button v-if="targets.pause.phase === 'paused'" :loading="actionPending" @click="togglePause">取消暂停</el-button>
    </div>
    <div v-if="targetsLoading" class="workbench-empty" data-mas-surface="panel" role="status">正在读取运行目标…</div>
    <div v-else-if="!selection" class="workbench-empty" data-mas-surface="panel">
      <Collection aria-hidden="true" />
      <h2>还没有运行目标</h2>
      <p>创建托管后即可单独运行，也可以将多个托管加入同一队列。</p>
      <div class="empty-links">
        <el-button tag="a" type="primary" href="/scripts/new">新建托管</el-button>
        <el-button tag="a" :href="createQueueHref">新建队列</el-button>
      </div>
    </div>
    <template v-else>
      <div class="workbench-toolbar" data-mas-surface="card">
        <button type="button" class="target-picker" aria-haspopup="dialog" :disabled="actionPending || !!targets.pause" @click="openScope">
          <Operation aria-hidden="true" />
          <span class="target-copy"><small>运行目标</small><strong>{{ selection.label }}</strong></span>
          <span class="target-summary">{{ selectionSummary }}</span><ArrowDown aria-hidden="true" />
        </button>
        <div class="toolbar-status" role="status" :class="{ 'toolbar-live': state.running }">
          <span class="activity-dot" />{{ runLabel }}
          <time v-if="state.started" :datetime="state.started">{{ dateLabel(state.started) }}</time>
          <span v-if="triggerText" class="run-trigger">{{ triggerText }}</span>
        </div>
        <div v-if="!targets.pause && state.connecting" class="run-action">
          <el-button v-if="!actionPending" type="primary" @click="connectDesktopStart">连接分身</el-button>
          <el-button type="danger" plain @click="cancelDesktopStart">取消等待</el-button>
        </div>
        <div v-else-if="!targets.pause && state.running" class="run-action">
          <el-button :icon="VideoPause" :disabled="!state.pausableRunId || state.stopping || actionPending" @click="togglePause">暂停</el-button>
          <el-button type="danger" plain :loading="actionPending" :disabled="state.stopping" @click="runAction('stop')">停止执行</el-button>
        </div>
        <el-button v-else-if="!targets.pause" class="run-action" type="primary" :icon="VideoPlay" :loading="actionPending" :disabled="!count || stateLoading" @click="runAction('start')">
          开始执行
        </el-button>
      </div>

      <div class="workbench-panels">
        <section class="tasks-panel" data-mas-surface="panel" aria-labelledby="scheduler-tasks">
          <header class="tasks-heading">
            <div><List aria-hidden="true" /><h2 id="scheduler-tasks">任务总览</h2></div>
            <span v-if="state.rows.length">{{ finished }} / {{ state.rows.length }} 已处理</span>
          </header>
          <div class="task-groups">
            <p v-if="!groups.length" class="tasks-empty">请选择本次要运行的托管或账号。</p>
            <section v-for="group in groups" :key="group.itemId" class="task-group" data-mas-surface="inset">
              <button type="button" class="group-toggle" :aria-expanded="!closedGroups.has(group.itemId)" @click="toggleGroup(group.itemId)">
                <component :is="closedGroups.has(group.itemId) ? ArrowRight : ArrowDown" class="group-chevron" aria-hidden="true" />
                <span class="group-name">{{ itemName(group) }}</span>
                <span class="status-pill" :class="`status-${group.status}`">{{ statusLabel[group.status] }}</span>
              </button>
              <ul v-show="!closedGroups.has(group.itemId)" class="task-accounts">
                <li v-if="group.groupIssue?.error" class="group-issue">{{ group.groupIssue.error }}</li>
                <li v-for="[accountId, account] in group.accounts" :key="accountId ?? ''">
                  <component :is="account.result?.id ? 'button' : 'div'" class="account-row" :class="{ 'account-focused': account.result?.id && currentRunId === account.result.id }"
                    :type="account.result?.id ? 'button' : undefined" :aria-pressed="account.result?.id ? currentRunId === account.result.id : undefined"
                    @click="account.result?.id && (focusedRun = account.result.id)">
                    <span class="account-copy">
                      <strong>{{ account.name }}</strong>
                      <span v-if="account.result?.error">{{ account.result.error }}</span>
                      <small v-else-if="account.result?.status === 'running' && account.result.stage">{{ stageLabel[account.result.stage] ?? account.result.stage }}</small>
                    </span>
                    <span class="status-pill" :class="`status-${account.result?.status ?? (account.enabled === false ? 'disabled' : 'idle')}`">
                      {{ resultLabel(account.result, account.enabled !== false) }}
                    </span>
                  </component>
                </li>
              </ul>
            </section>
          </div>
        </section>

        <section class="console-panel" aria-labelledby="scheduler-output">
          <header class="console-heading">
            <div><Tickets aria-hidden="true" /><h2 id="scheduler-output">运行输出</h2></div>
            <el-button v-if="currentRunId" tag="a" size="small" class="console-action" :icon="ArrowRight"
              :href="`/history/run/${encodeURIComponent(currentRunId)}`">查看详情</el-button>
          </header>
          <div class="console-toolbar">
            <div class="console-modes" role="group" aria-label="输出类型">
              <button type="button" :aria-pressed="outputMode === 'logs'" @click="outputMode = 'logs'">日志</button>
              <button type="button" :aria-pressed="outputMode === 'timeline'" @click="outputMode = 'timeline'">运行阶段</button>
            </div>
            <select v-if="runRows.length" v-model="focusedRun" aria-label="选择运行记录">
              <option value="">自动跟随当前任务</option>
              <option v-for="row in runRows" :key="row.id" :value="row.id">{{ runName(row) }}</option>
            </select>
            <label v-if="outputMode === 'logs'" class="follow-logs">
              <input v-model="followLogs" type="checkbox" />跟随输出
            </label>
          </div>
          <div v-if="currentRun" class="console-current">
            <span>{{ runName(currentRun) }}</span>
            <span class="console-run-state" :class="`console-${currentRun.status}`">{{ resultLabel(currentRun) }}</span>
          </div>
          <div class="console-body" :tabindex="outputMode === 'timeline' ? 0 : undefined" :aria-label="outputMode === 'logs' ? '任务日志' : '执行阶段'">
            <p v-if="outputError" class="console-empty console-error" role="alert">{{ outputError }}</p>
            <p v-else-if="outputLoading" class="console-empty">正在读取运行输出…</p>
            <p v-else-if="!currentRunId" class="console-empty">执行任务后，输出将在这里显示。</p>
            <LogViewer v-else-if="outputMode === 'logs' && logs.length" :lines="logs" :auto-scroll="followLogs" line-numbers label="任务日志内容" />
            <ol v-else-if="outputMode === 'timeline' && timeline.length" class="stage-lines">
              <li v-for="event in timeline" :key="event.sequence">
                <time :datetime="event.at"><Clock aria-hidden="true" />{{ dateLabel(event.at, true) }}</time>
                <div><strong>{{ event.stageLabel }}</strong><small :class="`stage-${event.status}`">{{ event.statusLabel }}</small><p v-if="event.message">{{ event.message }}</p></div>
              </li>
            </ol>
            <p v-else class="console-empty">{{ outputMode === 'logs' ? '此任务暂无日志。' : '此任务暂无阶段记录。' }}</p>
          </div>
        </section>
      </div>

      <dialog ref="scopeDialog" class="scope-dialog" aria-labelledby="scheduler-scope" @close="clearPreflight">
        <form @submit.prevent="saveScope">
          <header class="scope-heading">
            <h2 id="scheduler-scope">选择运行目标</h2>
            <button type="button" class="scope-dismiss" aria-label="关闭" @click="scopeDialog?.close()">×</button>
          </header>
          <div class="scope-body">
            <div class="scope-modes" role="group" aria-label="选择方式">
              <button type="button" :aria-pressed="draftChoice?.target.kind === 'queue' && !draftChoice.target.itemId"
                :disabled="!targets.queues.length" @click="showQueues">按队列</button>
              <button type="button" :aria-pressed="draftKey === accountSelectionId" :disabled="!targets.scripts.length"
                @click="changeSource(accountSelectionId)">按托管与账号</button>
            </div>
            <label v-if="draftChoice?.target.kind === 'queue' && !draftChoice.target.itemId" class="scope-start">
              <span>调度队列</span>
              <select :value="draftKey" @change="changeSource(($event.target as HTMLSelectElement).value)">
                <option v-for="queue in targets.queues" :key="queue.id" :value="queue.id">{{ queue.name }}</option>
              </select>
            </label>
            <label v-if="liveChoices.length" class="scope-start">
              <span>单独发起的任务</span>
              <select :value="liveChoices.some(([key]) => key === draftKey) ? draftKey : ''" @change="changeSource(($event.target as HTMLSelectElement).value)">
                <option disabled value="">选择任务</option>
                <option v-for="[key, choice] in liveChoices" :key="key" :value="key">{{ choice.label }}</option>
              </select>
            </label>
            <div class="scope-selection">
              <strong>已选 {{ draftCount }} / {{ draftTotal }}</strong>
              <button type="button" :disabled="draftCount === draftTotal" @click="selectAll(true)">全选</button>
              <button type="button" :disabled="!draftCount" @click="selectAll(false)">清空</button>
            </div>
            <div v-for="{ item, count: chosen, total, disabled, ids } in draftGroups" :key="item.itemId" class="scope-group">
              <label class="scope-script">
                <input type="checkbox" :checked="chosen > 0 && chosen === total" :indeterminate="chosen > 0 && chosen < total"
                  :disabled="disabled" @change="setItem(item.itemId, $event)" />
                <strong>{{ itemName(item) }}</strong>
                <span v-if="item.weekdays && item.weekdays.length < 7" class="scope-days">{{ item.weekdays.map(day => '周' + '日一二三四五六'[day]).join('、') || '未选执行星期' }}</span>
                <small>{{ item.enabled === false ? '已停用' : chosen + ' / ' + total }}</small>
              </label>
              <div class="scope-accounts">
                <label v-for="account in item.accounts" :key="account.id" :class="{ checked: ids.has(account.id) }">
                  <input type="checkbox" :checked="ids.has(account.id)" :disabled="disabled || account.enabled === false" @change="setAccount(item, account.id, $event)" />
                  <span>{{ account.name }}</span><small v-if="account.enabled === false">已停用</small>
                </label>
                <span v-if="!item.accounts.length">托管默认配置</span>
              </div>
            </div>
            <details v-if="targets.desktopEnabled || (draftChoice?.target.kind === 'queue' && draftItems.length > 1)" class="scope-settings">
              <summary>执行设置</summary>
              <label v-if="targets.desktopEnabled" class="scope-start">
                <span>执行位置</span>
                <select v-model="draft.executionTarget" @change="clearPreflight">
                  <option :value="undefined">沿用目标的执行位置</option><option value="main">主桌面</option><option value="desktop-session">Windows 桌面分身</option>
                </select>
              </label>
              <label v-if="draftChoice?.target.kind === 'queue' && draftItems.length > 1" class="scope-start">
                <span>从指定托管开始</span>
                <select v-model="draft.startAtItemId" @change="clearPreflight">
                  <option :value="undefined">从队列首项开始</option>
                  <option v-for="item in draftItems" :key="item.itemId" :value="item.itemId">{{ itemName(item) }}</option>
                </select>
              </label>
            </details>
            <el-alert v-if="preflightError" :title="preflightError" type="error" :closable="false" show-icon />
            <ul v-if="preflight.length" class="preflight-list" aria-label="配置预检结果">
              <li v-for="row in preflight" :key="row.itemId + ':' + (row.accountId ?? '')">
                <div><strong>{{ runName(row, draftItems) }}</strong><p v-if="row.reason">{{ row.reason }}</p></div>
                <span class="status-pill" :class="`status-${row.status === 'ready' ? 'success' : row.status}`">{{ row.statusLabel }}</span>
              </li>
            </ul>
          </div>
          <footer class="scope-footer">
            <el-button native-type="button" :disabled="!draftCount" :loading="scopeChecking" @click="checkScope">预检配置</el-button>
            <div>
              <el-button native-type="button" @click="scopeDialog?.close()">取消</el-button>
              <el-button type="primary" native-type="submit" :disabled="!draftCount || !draftChoice || !!targets.pause">应用选择</el-button>
            </div>
          </footer>
        </form>
      </dialog>
    </template>
  </section>
</template>

<style scoped src="./scheduler.css"></style>
