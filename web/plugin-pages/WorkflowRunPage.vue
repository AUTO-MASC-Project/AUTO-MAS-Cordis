<script setup lang="ts">
import { RefreshRight, VideoPause, VideoPlay } from '@element-plus/icons-vue'
import { computed, ref, watch } from 'vue'
import { act, errorMessage, query } from '../api'
import LogViewer from '../LogViewer.vue'
import { initiatorText, formatRunDate } from './historyPresentation'
import { usePageList } from './usePageList'
import { threadName, triggerNames, workflowEditorHref, workflowStates, type WorkflowRun, type WorkflowStep } from './workflow-model'
import './management.css'

const props = defineProps<{ id: string; refresh: number }>()
const emit = defineEmits<{ changed: [] }>()
const run = ref<WorkflowRun>()
const loading = ref(true)
const loadError = ref('')
const actionError = ref('')
const acting = ref('')
const refreshRun = ref(0)
const inspectedId = ref('')
const steps = computed(() => run.value?.stepList ?? [])
const inspected = computed(() => steps.value.find(step => step.id === inspectedId.value)
  ?? steps.value.findLast(step => step.status === 'running') ?? steps.value.at(-1))
const active = computed(() => run.value?.status === 'running' || run.value?.status === 'waiting')
const paused = computed(() => run.value?.threads.some(thread => thread.wait?.overdue) ?? false)
const variables = computed(() => (run.value?.definition?.program.variables ?? []).map(variable => ({
  ...variable, value: run.value?.variables?.[variable.id] })))
const logInput = computed(() => ({ id: inspected.value?.taskId }))
const logs = usePageList<string>(() => logInput.value.id ? 'runs.logs' : undefined, () => props.refresh + refreshRun.value, () => logInput.value)

watch([() => props.id, () => props.refresh, refreshRun], async ([id], _, onCleanup) => {
  const request = new AbortController()
  onCleanup(() => request.abort())
  try {
    const result = await query('workflows.run', { id }, request.signal) as WorkflowRun
    if (!request.signal.aborted) {
      run.value = result
      loadError.value = ''
    }
  } catch (error) {
    if (!request.signal.aborted) loadError.value = errorMessage(error)
  } finally {
    if (!request.signal.aborted) loading.value = false
  }
}, { immediate: true })

async function perform(action: 'stop' | 'retry' | 'confirm') {
  if (acting.value) return
  acting.value = action
  actionError.value = ''
  try {
    await act(`workflows.${action}`, { id: props.id })
    refreshRun.value++
    emit('changed')
  } catch (error) {
    actionError.value = errorMessage(error)
  } finally {
    acting.value = ''
  }
}

const threadSteps = (threadId: string) => steps.value.filter(step => step.threadId === threadId)
const show = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2)
const stepStates: Record<WorkflowStep['status'], { label: string; type: 'primary' | 'success' | 'danger' | 'info' | 'warning' }> = {
  running: { label: '执行中', type: 'primary' }, success: { label: '成功', type: 'success' }, error: { label: '失败', type: 'danger' },
  cancelled: { label: '已取消', type: 'info' }, interrupted: { label: '已中断', type: 'warning' },
}
function waitNote(wait: NonNullable<WorkflowRun['threads'][number]['wait']>) {
  if (wait.overdue) return '唤醒时刻已过期，等待确认'
  const until = wait.until ? formatRunDate(new Date(wait.until).toISOString()) : ''
  // An event wait without a limit has no moment to show.
  if (wait.event) return until ? `等待事件，最晚到 ${until}` : '等待事件，不限时'
  return `等待到 ${until}`
}
</script>

<template>
  <div class="workflow-run-detail">
    <el-alert v-if="loadError || actionError" :title="actionError || loadError" type="error" :closable="false" show-icon />
    <p v-if="loading && !run" class="management-empty" role="status">正在读取运行记录…</p>
    <template v-if="run">
      <section class="management-panel" aria-label="工作流执行记录">
        <header class="management-heading">
          <div class="management-heading-actions">
            <h2>{{ run.name }}</h2>
            <el-tag :type="workflowStates[run.status].type">{{ workflowStates[run.status].label }}</el-tag>
          </div>
          <div class="management-actions">
            <el-button tag="a" size="small" :href="workflowEditorHref(run.workflowId)">打开工作流</el-button>
            <el-button v-if="paused" type="primary" plain :icon="VideoPlay" :loading="acting === 'confirm'" @click="perform('confirm')">确认并继续</el-button>
            <el-button v-if="run.status === 'interrupted'" type="primary" plain :icon="RefreshRight" :loading="acting === 'retry'" @click="perform('retry')">
              重新执行被中断的节点并继续
            </el-button>
            <el-button v-if="active || run.status === 'interrupted' || run.status === 'queued'" type="danger" plain :icon="VideoPause"
              :loading="acting === 'stop'" @click="perform('stop')">
              {{ active ? '停止工作流' : '放弃这次运行' }}
            </el-button>
          </div>
        </header>
        <dl class="workflow-run-meta">
          <div><dt>定义版本</dt><dd>{{ run.revision }}</dd></div>
          <div><dt>触发方式</dt><dd>{{ triggerNames[run.trigger] }}</dd></div>
          <div v-if="run.initiator"><dt>发起者</dt><dd>{{ initiatorText(run.initiator) }}</dd></div>
          <div><dt>开始时间</dt><dd><time :datetime="run.started">{{ formatRunDate(run.started) }}</time></dd></div>
          <div v-if="run.finished"><dt>结束时间</dt><dd><time :datetime="run.finished">{{ formatRunDate(run.finished) }}</time></dd></div>
        </dl>
        <p v-if="run.error" class="workflow-run-error">{{ run.error }}</p>
        <p v-if="run.status === 'interrupted'" class="workflow-run-note">
          这次运行在执行脚本时被打断，已经冻结。重新执行会从被打断的那个节点开头再跑一遍，等待中的线程一并恢复。
        </p>
      </section>

      <div class="workflow-node-results" :class="{ 'workflow-run-single': !steps.length }">
        <div class="workflow-threads">
          <section v-for="(thread, index) in run.threads" :key="thread.id" class="management-panel" :aria-label="`${threadName(thread, index)} 的步骤`">
            <header class="management-heading">
              <h2>{{ threadName(thread, index) }}</h2>
              <el-tag :type="workflowStates[thread.status].type" size="small">{{ workflowStates[thread.status].label }}</el-tag>
            </header>
            <p v-if="thread.wait" class="workflow-run-note">{{ waitNote(thread.wait) }}</p>
            <p v-if="thread.error" class="workflow-run-error">{{ thread.error }}</p>
            <ol v-if="threadSteps(thread.id).length" class="workflow-result-steps">
              <li v-for="step in threadSteps(thread.id)" :key="step.id">
                <button type="button" :aria-pressed="inspected?.id === step.id" @click="inspectedId = step.id">
                  <span>{{ step.label }}</span>
                  <el-tag :type="stepStates[step.status].type" size="small">{{ stepStates[step.status].label }}</el-tag>
                </button>
              </li>
            </ol>
            <p v-else-if="!thread.logs?.length" class="management-empty">这个线程还没有步骤记录。</p>
            <LogViewer v-if="thread.logs?.length" class="workflow-thread-log" :lines="thread.logs" :label="`${threadName(thread, index)} 的日志`" />
          </section>
          <p v-if="!run.threads.length" class="management-empty">这次触发没有启动线程。</p>

          <section v-if="variables.length" class="management-panel" aria-label="变量">
            <header class="management-heading"><h2>变量</h2></header>
            <dl class="workflow-variables">
              <div v-for="variable in variables" :key="variable.id">
                <dt>{{ variable.name }}</dt>
                <dd><code>{{ show(variable.value) }}</code></dd>
              </div>
            </dl>
          </section>
        </div>

        <section v-if="steps.length" class="management-panel workflow-result-detail" aria-label="步骤详情">
          <header class="management-heading">
            <h2>{{ inspected?.label ?? '步骤详情' }}</h2>
            <el-button v-if="inspected?.taskId" tag="a" size="small" :href="`/history/run/${encodeURIComponent(inspected.taskId)}`">查看任务记录</el-button>
          </header>
          <template v-if="inspected">
            <p class="workflow-run-note">
              <time :datetime="inspected.started">{{ formatRunDate(inspected.started) }}</time>
              <template v-if="inspected.finished"> – <time :datetime="inspected.finished">{{ formatRunDate(inspected.finished) }}</time></template>
            </p>
            <p v-if="inspected.error" class="workflow-run-error">{{ inspected.error }}</p>
            <p v-if="inspected.warning" class="workflow-run-warning">{{ inspected.warning }}</p>
            <div v-if="inspected.input !== undefined" class="workflow-result-section">
              <h3>输入</h3>
              <LogViewer class="workflow-node-log" :lines="[show(inspected.input)]" format="json" label="步骤输入" />
            </div>
            <div v-if="inspected.output !== undefined" class="workflow-result-section">
              <h3>输出</h3>
              <LogViewer class="workflow-node-log" :lines="[show(inspected.output)]" format="json" label="步骤输出" />
            </div>
            <div v-if="inspected.logs?.length || inspected.taskId" class="workflow-result-section">
              <h3>日志</h3>
              <LogViewer v-if="inspected.logs?.length" class="workflow-node-log" :lines="inspected.logs" label="步骤日志" />
              <el-alert v-else-if="logs.error.value" :title="logs.error.value" type="error" :closable="false" />
              <LogViewer v-else-if="logs.rows.value.length" class="workflow-node-log" :lines="logs.rows.value" label="步骤日志" />
              <p v-else class="management-empty">{{ logs.loading.value ? '正在读取日志…' : '暂无日志。' }}</p>
            </div>
          </template>
        </section>
      </div>
    </template>
  </div>
</template>

<style scoped>
.workflow-run-detail { display: grid; gap: 15px; min-width: 0; }
.workflow-run-meta { display: flex; flex-wrap: wrap; gap: 10px 24px; margin: 0; padding: 0 18px 17px; font-size: 13px; }
.workflow-run-meta div { display: grid; gap: 5px; }
.workflow-run-meta dt, .workflow-variables dt { color: var(--mas-muted); }
.workflow-run-meta dd, .workflow-variables dd { margin: 0; }
.workflow-run-error, .workflow-run-note, .workflow-run-warning { margin: 0; padding: 0 18px 12px; overflow-wrap: anywhere; font-size: 13px; line-height: 1.6; }
.workflow-run-error { color: var(--mas-danger); }
.workflow-run-warning { color: var(--mas-warning); }
.workflow-run-note { color: var(--mas-muted); }
.workflow-node-results { display: grid; grid-template-columns: minmax(220px, 1fr) minmax(0, 2fr); gap: 14px; align-items: start; }
.workflow-threads { display: grid; gap: 14px; min-width: 0; }
.workflow-result-steps { margin: 0; padding: 0; list-style: none; }
.workflow-result-steps button {
  display: flex; width: 100%; align-items: center; justify-content: space-between; gap: 8px; min-height: 44px; padding: 8px 14px;
  border: 0; border-top: 1px solid var(--mas-border); background: var(--mas-surface); color: var(--mas-text); text-align: left; cursor: pointer;
}
.workflow-result-steps button[aria-pressed='true'], .workflow-result-steps button:hover { background: var(--mas-selected); }
.workflow-result-steps button:focus-visible { outline-offset: -3px; }
.workflow-result-steps span { min-width: 0; overflow-wrap: anywhere; }
.workflow-thread-log { --log-view-height: 260px; }
/* Without step records there is nothing to inspect: the threads and their logs take the page. */
.workflow-run-single { grid-template-columns: minmax(0, 1fr); }
.workflow-run-single .workflow-thread-log { --log-view-height: max(320px, calc(100dvh - 330px)); }
.workflow-variables { display: grid; gap: 9px; margin: 0; padding: 0 18px 16px; font-size: 13px; }
.workflow-variables div { display: grid; gap: 3px; }
.workflow-variables code { white-space: pre-wrap; overflow-wrap: anywhere; }
.workflow-result-detail h2 { overflow-wrap: anywhere; }
.workflow-result-section { padding: 0 14px 14px; }
.workflow-result-section h3 { margin: 0 0 7px; font-size: 13px; }
.workflow-node-log { border-radius: 7px; }
.workflow-result-section .management-empty { border: 1px solid var(--mas-border); border-radius: 7px; }
@media (max-width: 850px) { .workflow-node-results { grid-template-columns: minmax(0, 1fr); } }
</style>
