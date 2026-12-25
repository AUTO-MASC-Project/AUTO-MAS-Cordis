<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, watch } from 'vue'
import { Search } from '@element-plus/icons-vue'
import { ElConfigProvider, ElDatePicker } from 'element-plus'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import 'element-plus/es/components/date-picker/style/css'
import type { Page } from '../api'
import LogViewer from '../LogViewer.vue'
import { consoleLocale } from '../locale'
import { formatRunDate, formatRunTime, historyCalendar, historyDay, historyRange, runStatuses, type HistoryPeriod, type RunStatus, type RunSummary } from './historyPresentation'
import { usePageList } from './usePageList'
import './management.css'
import './history.css'

const props = defineProps<{ page: Page; refresh: number }>()
const periods: { value: HistoryPeriod; label: string }[] = [
  { value: 'all', label: '全部日期' },
  { value: 'today', label: '今天' },
  { value: 'yesterday', label: '昨天' },
  { value: 'threeDays', label: '最近 3 天' },
  { value: 'week', label: '最近一周' },
  { value: 'recentMonth', label: '最近 30 天' },
  { value: 'year', label: '按年' },
  { value: 'month', label: '按月' },
  { value: 'date', label: '按日' },
]
const pageSize = 100
const pageIndex = ref(0)
const keyword = ref('')
const status = ref<RunStatus>()
const period = ref<HistoryPeriod>('all')
const currentDay = ref(new Date())
const chosenDate = ref('')
const calendarMode = computed(() => {
  const mode = period.value
  return mode === 'year' || mode === 'month' || mode === 'date' ? mode : undefined
})
const calendar = computed(() => calendarMode.value && historyCalendar[calendarMode.value])
watch(calendarMode, () => {
  if (calendar.value) chosenDate.value = historyDay(currentDay.value).slice(0, calendar.value.format.length)
})
let midnightTimer: ReturnType<typeof setTimeout> | undefined
function updateDay() {
  const now = new Date()
  currentDay.value = now
  const midnight = new Date(now)
  midnight.setHours(24, 0, 0, 0)
  midnightTimer = setTimeout(updateDay, midnight.getTime() - now.getTime())
}
onMounted(updateDay)
onScopeDispose(() => clearTimeout(midnightTimer))

const range = computed(() => historyRange(period.value, currentDay.value, chosenDate.value))
const name = computed(() => keyword.value.trim())
watch([name, status, () => range.value.from, () => range.value.before], () => { pageIndex.value = 0 })
const input = computed(() => ({
  ...range.value, name: name.value, status: status.value, offset: pageIndex.value * pageSize, limit: pageSize + 1,
}))
const { rows, loading, error } = usePageList<RunSummary>(() => 'history.list', () => props.refresh, () => input.value)
const listPane = ref<HTMLElement>()
watch(input, () => {
  if (listPane.value) listPane.value.scrollTop = 0
})
const selectedId = ref('')
const runs = computed(() => rows.value.slice(0, pageSize))
const hasNext = computed(() => rows.value.length > pageSize)
const groups = computed(() => {
  const days = new Map<string, RunSummary[]>()
  for (const run of runs.value) {
    const date = new Date(run.started)
    const day = Number.isFinite(date.getTime()) ? historyDay(date) : ''
    const group = days.get(day)
    if (group) group.push(run)
    else days.set(day, [run])
  }
  return days
})
const selected = computed(() => runs.value.find(run => run.id === selectedId.value) ?? runs.value[0])
const selectedRunId = computed(() => selected.value?.id)
const logInput = computed(() => selectedRunId.value ? { id: selectedRunId.value } : undefined)
const { rows: lines, loading: logsLoading, error: logsError } = usePageList<string>(
  () => selectedRunId.value ? 'runs.logs' : undefined, () => props.refresh, () => logInput.value,
)
const detailHref = (id: string) => `/history/run/${encodeURIComponent(id)}`
</script>

<template>
  <div class="history-layout">
    <section class="management-panel history-list" aria-label="历史记录" :aria-busy="loading && !rows.length">
      <header class="management-heading">
        <div class="management-heading-actions">
          <h2>历史记录</h2>
          <span class="management-count">{{ pageIndex || hasNext ? '本页 ' : '' }}{{ runs.length }} 条</span>
        </div>
        <div class="history-filters" :class="{ 'history-filters-calendar': calendarMode }">
          <el-input v-model="keyword" :prefix-icon="Search" clearable aria-label="筛选运行名称" placeholder="搜索运行名称" />
          <el-select v-model="status" clearable aria-label="筛选运行状态" placeholder="全部状态">
            <el-option v-for="(option, value) in runStatuses" :key="value" :value="value" :label="option.label" />
          </el-select>
          <el-select v-model="period" aria-label="筛选运行日期">
            <el-option v-for="option in periods" :key="option.value" :value="option.value" :label="option.label" />
          </el-select>
          <el-config-provider v-if="calendar && calendarMode" :locale="consoleLocale === 'zh-CN' ? zhCn : undefined">
            <el-date-picker :key="calendarMode" v-model="chosenDate" :type="calendarMode"
              :aria-label="calendar.label" :placeholder="calendar.label" :format="calendar.format" :value-format="calendar.format" :clearable="false" />
          </el-config-provider>
        </div>
      </header>
      <el-alert v-if="error" :title="error" type="error" :closable="false" class="management-error" />
      <div ref="listPane" class="history-table-scroll">
        <table v-if="groups.size" class="history-table" aria-label="运行记录">
          <thead><tr><th scope="col">运行名称</th><th scope="col">状态</th><th scope="col">开始时间</th></tr></thead>
          <tbody v-for="[day, dayRuns] in groups" :key="day">
            <tr class="history-day">
              <th scope="rowgroup" colspan="3"><time v-if="day" :datetime="day">{{ day }}</time><span v-else>日期未知</span></th>
            </tr>
            <tr v-for="run in dayRuns" :key="run.id" class="history-record" :class="{ 'history-current': selected?.id === run.id }"
              @click="selectedId = run.id">
              <th scope="row">
                <button type="button" class="history-run-name" :aria-pressed="selected?.id === run.id" aria-controls="history-preview">
                  {{ run.name }}
                </button>
              </th>
              <td><el-tag size="small" :type="runStatuses[run.status]?.type ?? 'info'">{{ runStatuses[run.status]?.label ?? run.status }}</el-tag></td>
              <td class="history-date"><time :datetime="run.started">{{ formatRunTime(run.started) }}</time></td>
            </tr>
          </tbody>
        </table>
        <p v-else-if="!error" class="management-empty">{{ loading ? '正在加载历史记录…' : name || status || period !== 'all' ? '没有符合条件的运行记录。' : '暂无运行记录。' }}</p>
      </div>
      <nav v-if="pageIndex || hasNext" class="history-pagination" aria-label="历史记录分页">
        <el-button size="small" :disabled="loading || pageIndex === 0" @click="pageIndex--">上一页</el-button>
        <span>第 {{ pageIndex + 1 }} 页</span>
        <el-button size="small" :disabled="loading || !hasNext" @click="pageIndex++">下一页</el-button>
      </nav>
    </section>

    <section v-if="selected" id="history-preview" class="management-panel history-log-panel" aria-label="任务日志" :aria-busy="logsLoading && !lines.length">
      <header class="management-heading">
        <h2>任务日志</h2>
        <el-button tag="a" size="small" :href="detailHref(selected.id)">查看详情</el-button>
      </header>
      <div class="history-preview-meta">
        <div class="history-preview-title">
          <strong>{{ selected.name }}</strong>
          <el-tag size="small" :type="runStatuses[selected.status]?.type ?? 'info'">{{ runStatuses[selected.status]?.label ?? selected.status }}</el-tag>
        </div>
        <span>开始时间 <time :datetime="selected.started">{{ formatRunDate(selected.started) }}</time></span>
        <span v-if="selected.finished">结束时间 <time :datetime="selected.finished">{{ formatRunDate(selected.finished) }}</time></span>
        <p v-if="selected.error" class="history-run-error">{{ selected.error }}</p>
      </div>
      <el-alert v-if="logsError" :title="logsError" type="error" :closable="false" class="management-error" />
      <LogViewer v-else-if="lines.length" :lines="lines" label="日志内容" line-numbers :name="selected ? `${selected.name}-${formatRunDate(selected.started)}` : '任务日志'" />
      <p v-else class="management-empty">{{ logsLoading ? '正在加载日志…' : '暂无日志。' }}</p>
    </section>
  </div>
</template>

<style scoped>
.history-layout { display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr); align-items: start; gap: 15px; }
.history-list { display: flex; flex-direction: column; }
.history-filters {
  display: grid;
  grid-template-columns: minmax(0, 1.5fr) repeat(2, minmax(0, 1fr));
  gap: 8px;
  flex: 1 1 340px;
  max-width: 510px;
  min-width: 0;
}
.history-filters-calendar {
  grid-template-columns: minmax(0, 1.5fr) repeat(3, minmax(0, 1fr));
  flex-basis: 470px;
  max-width: 640px;
}
.history-filters :is(.el-input, .el-select, .el-date-editor) { width: 100%; min-width: 0; }
.history-table-scroll { min-height: 0; overflow: auto; }
.history-pagination { margin-top: auto; display: flex; justify-content: center; align-items: center; gap: 12px; padding: 8px; border-top: 1px solid var(--line); font-size: 12px; color: var(--muted); }
.history-pagination .el-button { margin: 0; }
.history-table { width: 100%; border-collapse: collapse; text-align: left; font-size: 13px; }
.history-table th, .history-table td { border-top: 1px solid var(--line); padding: 6px 9px; }
.history-table td:first-child, .history-table th:first-child { padding-left: 18px; }
.history-table td:last-child, .history-table th:last-child { padding-right: 18px; }
.history-table thead { position: sticky; top: 0; background: var(--mas-surface); color: var(--muted); }
.history-table thead th { padding-block: 9px; font-weight: 600; white-space: nowrap; }
.history-day { background: var(--mas-subtle); color: var(--muted); }
.history-day th { padding-block: 7px; font-variant-numeric: tabular-nums; }
.history-record { cursor: pointer; }
.history-record:hover, .history-current { background: var(--mas-hover); }
.history-run-name {
  padding: 4px 0;
  border: none;
  background: none;
  color: inherit;
  font-weight: 600;
  line-height: 1.45;
  text-align: left;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.history-run-name:hover, .history-run-name[aria-pressed='true'] { color: var(--el-color-primary); }
.history-date { color: var(--muted); white-space: nowrap; }
.history-preview-title { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.history-preview-meta { display: grid; gap: 7px; overflow: auto; max-block-size: 32%; padding: 0 18px 13px; font-size: 13px; overflow-wrap: anywhere; }
.history-preview-meta > span { color: var(--muted); }
.history-run-error { color: var(--mas-danger); }
@media (min-width: 1121px) and (min-height: 600px) {
  .history-layout { align-items: stretch; min-height: 0; }
  .history-layout > section { min-height: 0; }
}
@media (max-width: 1120px) {
  .history-layout { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 1120px), (max-height: 599px) {
  .history-table-scroll { max-block-size: 45dvh; }
  .history-preview-meta { max-block-size: 32dvh; }
}
@media (max-width: 560px) {
  .history-filters { gap: 6px; }
  .history-table th, .history-table td { padding-inline: 5px; }
  .history-table td:first-child, .history-table th:first-child { padding-left: 10px; }
  .history-table td:last-child, .history-table th:last-child { padding-right: 10px; }
}
</style>
