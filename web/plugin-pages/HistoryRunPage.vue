<script setup lang="ts">
import { computed } from 'vue'
import type { RunStageStatus } from '../../server/run-lifecycle'
import type { Page } from '../api'
import LogViewer from '../LogViewer.vue'
import { formatRunDate, initiatorText, runStatuses, type Initiator, type RunSummary } from './historyPresentation'
import { usePageList } from './usePageList'
import './management.css'
import './history.css'

type StageEvent = {
  sequence: number
  stageLabel: string
  status: RunStageStatus
  statusLabel: string
  at: string
  message?: string
}
type DetailedRun = RunSummary & { initiator?: Initiator; replay?: { name: string; href: string } }

const stageColors = {
  started: 'primary',
  completed: 'success',
  failed: 'danger',
  skipped: 'info',
  delegated: 'warning',
  cancelled: 'info',
} as const satisfies Record<RunStageStatus, string>

const props = defineProps<{ page: Page; refresh: number }>()
const runId = computed(() => props.page.path?.split('/').at(-1))
const queryInput = computed(() => ({ id: runId.value }))
const getInput = () => queryInput.value
const refresh = () => props.refresh
const { rows: runs, loading, error } = usePageList<DetailedRun>(() => runId.value ? 'history.list' : undefined, refresh, getInput)
const { rows: stages, loading: stagesLoading, error: stagesError } = usePageList<StageEvent>(() => runId.value ? 'runs.timeline' : undefined, refresh, getInput)
const { rows: lines, loading: logsLoading, error: logsError } = usePageList<string>(() => runId.value ? 'runs.logs' : undefined, refresh, getInput)
const { rows: output, error: outputError } = usePageList<string>(() => runId.value ? 'runs.output' : undefined, refresh, getInput)
const run = computed(() => runs.value[0])
</script>

<template>
  <div class="history-run">
    <div class="history-run-context">
      <section class="management-panel" aria-label="本次任务" :aria-busy="loading && !run">
        <header class="management-heading">
          <h2>本次任务</h2>
          <el-tag v-if="run" :type="runStatuses[run.status]?.type ?? 'info'" size="small">{{ runStatuses[run.status]?.label ?? run.status }}</el-tag>
        </header>
        <el-alert v-if="error" :title="error" type="error" :closable="false" class="management-error" />
        <dl v-if="run" class="history-run-times">
          <div><dt>开始时间</dt><dd><time :datetime="run.started">{{ formatRunDate(run.started) }}</time></dd></div>
          <div v-if="run.finished"><dt>结束时间</dt><dd><time :datetime="run.finished">{{ formatRunDate(run.finished) }}</time></dd></div>
          <div v-if="run.initiator"><dt>发起者</dt><dd>{{ initiatorText(run.initiator) }}</dd></div>
          <div v-if="run.error" class="history-run-failure"><dt>结果详情</dt><dd>{{ run.error }}</dd></div>
          <div v-if="run.replay"><dt>OBS 失败回放</dt><dd>
            <el-button tag="a" size="small" :href="run.replay.href" :download="run.replay.name">下载回放</el-button>
          </dd></div>
        </dl>
        <p v-else-if="!error" class="management-empty">{{ loading ? '正在加载运行记录…' : '这条运行记录已不可用。' }}</p>
      </section>

      <section class="management-panel history-steps" aria-label="运行步骤" :aria-busy="stagesLoading && !stages.length">
        <header class="management-heading"><h2>运行步骤</h2></header>
        <el-alert v-if="stagesError" :title="stagesError" type="error" :closable="false" class="management-error" />
        <div v-if="stages.length" class="history-steps-scroll" role="group" aria-label="运行步骤列表" tabindex="0">
          <table class="history-timeline">
            <thead><tr><th scope="col">阶段</th><th scope="col">状态</th><th scope="col">发生时间</th><th scope="col">详情</th></tr></thead>
            <tbody>
              <tr v-for="event in stages" :key="event.sequence">
                <th scope="row" class="history-stage">{{ event.stageLabel }}</th>
                <td><el-tag :type="stageColors[event.status] ?? 'info'" size="small">{{ event.statusLabel }}</el-tag></td>
                <td class="history-stage-time"><time :datetime="event.at">{{ formatRunDate(event.at) }}</time></td>
                <td class="history-stage-message">{{ event.message || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else-if="!stagesError" class="management-empty">{{ stagesLoading ? '正在加载运行步骤…' : '暂无阶段事件。' }}</p>
      </section>
    </div>

    <div class="history-run-output">
      <section class="management-panel history-log-panel" aria-label="任务日志" :aria-busy="logsLoading && !lines.length">
        <header class="management-heading"><h2>任务日志</h2></header>
        <el-alert v-if="logsError" :title="logsError" type="error" :closable="false" class="management-error" />
        <LogViewer v-else-if="lines.length" :lines="lines" label="日志内容" line-numbers :name="run ? `${run.name}-${formatRunDate(run.started)}` : '任务日志'" />
        <p v-else class="management-empty">{{ logsLoading ? '正在加载日志…' : '暂无日志。' }}</p>
      </section>
      <section v-if="output.length || outputError" class="management-panel" aria-label="节点输出">
        <header class="management-heading"><h2>节点输出</h2></header>
        <el-alert v-if="outputError" :title="outputError" type="error" :closable="false" class="management-error" />
        <LogViewer v-else :lines="output" format="json" label="输出内容" name="节点输出" />
      </section>
    </div>
  </div>
</template>

<style scoped>
.history-run-context, .history-run-output { display: grid; align-content: start; gap: 15px; min-width: 0; }
.history-run { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr); align-items: start; gap: 15px; }
.history-run-times { display: flex; flex-wrap: wrap; gap: 15px 35px; margin: 0; padding: 4px 18px 17px; font-size: 13px; }
.history-run-times div { display: grid; gap: 7px; }
.history-run-times dt { color: var(--muted); }
.history-run-times dd { margin: 0; overflow-wrap: anywhere; }
.history-run-failure dd { color: var(--mas-danger); }
.history-steps { display: flex; flex-direction: column; min-height: 0; }
.history-steps-scroll { min-height: 0; overflow: auto; max-block-size: 50dvh; }
.history-timeline { width: 100%; border-collapse: collapse; text-align: left; font-size: 13px; }
.history-timeline thead { position: sticky; top: 0; background: var(--mas-surface); }
.history-timeline th, .history-timeline td { padding: 9px 8px; vertical-align: top; border-top: 1px solid var(--line); }
.history-timeline thead th { font-weight: 600; color: var(--muted); background: var(--mas-subtle); white-space: nowrap; }
.history-timeline th:first-child { padding-inline-start: 18px; }
.history-timeline td:last-child, .history-timeline th:last-child { padding-inline-end: 14px; color: var(--muted); }
.history-stage { min-width: 5em; line-height: 1.5; }
.history-stage-time { color: var(--muted); font-variant-numeric: tabular-nums; }
.history-stage-message { color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
@media (min-width: 1121px) and (min-height: 600px) {
  .history-run { align-items: stretch; min-height: 0; }
  .history-run-context, .history-run-output { overflow: auto; }
  .history-run-context { grid-template-rows: auto minmax(9rem, 1fr); }
  .history-steps-scroll { max-block-size: none; }
  .history-run-output { display: block; }
  .history-run-output .history-log-panel { block-size: 100%; }
  .history-run-output > section + section { margin-top: 15px; }
}
@media (max-width: 1120px) {
  .history-run { grid-template-columns: 1fr; }
}
@media (max-width: 560px) {
  .history-timeline th:first-child { padding-inline-start: 13px; }
  .history-timeline td:last-child, .history-timeline th:last-child { padding-inline-end: 10px; }
}
</style>
