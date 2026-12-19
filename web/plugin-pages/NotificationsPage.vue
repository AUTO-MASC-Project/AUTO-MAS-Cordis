<script setup lang="ts">
/**
 * Notification inbox (docs/contracts/notifications.md §2.9): a day-grouped list filling the content area, with the
 * filters in a right sidebar that starts collapsed.
 */
import { CircleCheck, CircleClose, Expand, Fold, InfoFilled, WarningFilled } from '@element-plus/icons-vue'
import { ElCheckbox, ElCheckboxGroup, ElDatePicker, ElDropdown, ElDropdownItem, ElDropdownMenu, ElIcon, ElMessage, ElMessageBox } from 'element-plus'
import 'element-plus/es/components/checkbox/style/css'
import 'element-plus/es/components/checkbox-group/style/css'
import 'element-plus/es/components/date-picker/style/css'
import 'element-plus/es/components/dropdown/style/css'
import 'element-plus/es/components/dropdown-item/style/css'
import 'element-plus/es/components/dropdown-menu/style/css'
import 'element-plus/es/components/icon/style/css'
import 'element-plus/es/components/message-box/style/css'
import { computed, reactive, ref, shallowRef, watch } from 'vue'
import { act, errorMessage, query, type Page } from '../api'
import { tr, trf } from '../locale'

type Level = 'info' | 'success' | 'warning' | 'error'
type Context = { adapter?: string; runId?: string; runName?: string; scriptId?: string; scriptName?: string; accountId?: string; accountName?: string
  queueId?: string; queueName?: string; workflowId?: string; workflowRunId?: string }
type Counts = { pending: number; sent: number; submitted: number; skipped: number; failed: number }
type Summary = { id: string; kind: string; source: string; key: string; instance?: string; level: Level; title: string; excerpt: string
  context: Context; time: string; read: boolean; failed: boolean; deliveries: Counts; attachments?: { id: string }[] }
type Delivery = { index: number; channel: string; channelLabel: string; route: 'shared' | 'account' | 'direct'; label: string; status: keyof Counts
  error?: string; attempts: number; at: string }
type Attachment = { id: string; kind: 'image' | 'text'; name: string; mime: string; bytes: number; href: string; text?: string }
type Detail = Omit<Summary, 'excerpt' | 'deliveries' | 'attachments'> & { body: string; fields?: Record<string, string | number | boolean>
  sections?: { title: string; rows: { label: string; value: string | number | boolean }[] }[]; attachments: Attachment[]; deliveries: Delivery[] }
type Filters = { sources: { id: string; label: string }[]; kinds: { kind: string; title: string }[]; scripts: { id: string; name: string }[]
  accounts: { id: string; name: string; scriptId?: string }[] }

const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: []; navigate: [path: string] }>()

const pageSize = 50
const items = ref<Summary[]>([])
const hasMore = ref(false)
const loading = ref(false)
const loadError = ref('')
const sidebar = ref(false)
const expanded = ref<string>()
const details = shallowRef(new Map<string, Detail>())
const detailError = ref('')
const busy = ref('')
const options = shallowRef<Filters>({ sources: [], kinds: [], scripts: [], accounts: [] })
const filter = reactive({ unread: false, failed: false, levels: [] as Level[], source: '', kind: '', scriptId: '', accountId: '',
  range: [] as string[], text: '' })

const levels: Record<Level, { label: string; icon: unknown; tone: 'info' | 'success' | 'warning' | 'danger' }> = {
  info: { label: '信息', icon: InfoFilled, tone: 'info' },
  success: { label: '成功', icon: CircleCheck, tone: 'success' },
  warning: { label: '警告', icon: WarningFilled, tone: 'warning' },
  error: { label: '错误', icon: CircleClose, tone: 'danger' },
}
const statusLabels: Record<keyof Counts, string> = { pending: '发送中', sent: '已送达', submitted: '已提交', skipped: '已跳过', failed: '失败' }
const routeLabels: Record<Delivery['route'], string> = { shared: '共享渠道', account: '账号接收方', direct: '指定渠道' }

const sourceLabel = (id: string) => options.value.sources.find(source => source.id === id)?.label ?? id
const kindTitle = (kind: string) => options.value.kinds.find(item => item.kind === kind)?.title ?? kind

function request(offset: number, limit: number) {
  const [from, before] = filter.range ?? []
  return { offset, limit, unread: filter.unread, failed: filter.failed, ...filter.levels.length ? { levels: filter.levels } : {},
    ...filter.source ? { source: filter.source } : {}, ...filter.kind ? { kind: filter.kind } : {}, ...filter.scriptId ? { scriptId: filter.scriptId } : {},
    ...filter.accountId ? { accountId: filter.accountId } : {}, ...from ? { from } : {}, ...before ? { before } : {},
    ...filter.text.trim() ? { text: filter.text.trim() } : {} }
}

let generation = 0
/** Reloads what is shown. `keep` reloads as many entries as are loaded now, so a refresh does not shorten the list. */
async function load(keep = false) {
  const current = ++generation
  loading.value = true
  try {
    const limit = keep ? Math.min(200, Math.max(pageSize, items.value.length)) : pageSize
    const result = await query('notification-center.list', request(0, limit)) as { items: Summary[]; hasMore: boolean }
    if (current !== generation) return
    items.value = result.items
    hasMore.value = result.hasMore
    loadError.value = ''
  } catch (error) {
    if (current === generation) loadError.value = errorMessage(error)
  } finally {
    if (current === generation) loading.value = false
  }
}

async function loadMore() {
  const current = generation
  loading.value = true
  try {
    const result = await query('notification-center.list', request(items.value.length, pageSize)) as { items: Summary[]; hasMore: boolean }
    if (current !== generation) return
    const known = new Set(items.value.map(item => item.id))
    items.value = [...items.value, ...result.items.filter(item => !known.has(item.id))]
    hasMore.value = result.hasMore
  } catch (error) {
    ElMessage.error(errorMessage(error))
  } finally {
    if (current === generation) loading.value = false
  }
}

async function loadFilters() {
  try { options.value = await query('notification-center.filters') as Filters } catch { /* The list still works without names. */ }
}

async function loadDetail(id: string) {
  try {
    const detail = await query('notification-center.get', { id }) as Detail
    details.value = new Map(details.value).set(id, detail)
    detailError.value = ''
  } catch (error) {
    detailError.value = errorMessage(error)
  }
}

async function toggle(item: Summary) {
  if (expanded.value === item.id) {
    expanded.value = undefined
    return
  }
  expanded.value = item.id
  await loadDetail(item.id)
  if (!item.read) {
    item.read = true
    try {
      await act('notification-center.read', { ids: [item.id], read: true })
      emit('changed')
    } catch (error) { ElMessage.error(errorMessage(error)) }
  }
}

async function run(id: string, work: () => Promise<unknown>) {
  busy.value = id
  try {
    await work()
    emit('changed')
  } catch (error) {
    ElMessage.error(errorMessage(error))
  } finally {
    busy.value = ''
  }
}

const markAllRead = () => run('read-all', async () => {
  await act('notification-center.read', { all: true, read: true })
  for (const item of items.value) item.read = true
})

async function clear(scope: 'read' | 'all') {
  const message = scope === 'all' ? tr('清空全部通知？附件一并删除，此操作不能撤销。') : tr('清空已读的通知？附件一并删除，此操作不能撤销。')
  try { await ElMessageBox.confirm(message, tr('清空通知'), { type: 'warning', confirmButtonText: tr('清空'), cancelButtonText: tr('取消') }) }
  catch { return }
  await run('clear', async () => {
    const { removed } = await act('notification-center.clear', { scope, confirmed: true }) as { removed: number }
    ElMessage.success(trf('已删除 {count} 条通知', { count: String(removed) }))
    expanded.value = undefined
    await Promise.all([load(), loadFilters()])
  })
}

const remove = (item: Summary) => run(`remove:${item.id}`, async () => {
  await act('notification-center.remove', { id: item.id })
  items.value = items.value.filter(entry => entry.id !== item.id)
  if (expanded.value === item.id) expanded.value = undefined
})

const retry = (id: string, index?: number) => run(`retry:${id}:${index ?? 'all'}`, async () => {
  const result = await act('notification-center.retry', { id, ...index === undefined ? {} : { index } }) as { retried: number; failed: number }
  if (result.failed) ElMessage.warning(trf('重试后仍有 {count} 项失败', { count: String(result.failed) }))
  else ElMessage.success(tr('已重新发送'))
  await Promise.all([loadDetail(id), load(true)])
})

function dayLabel(time: string) {
  const date = new Date(time)
  const day = (value: Date) => `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
  const today = new Date()
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  if (day(date) === day(today)) return tr('今天')
  if (day(date) === day(yesterday)) return tr('昨天')
  return day(date)
}
const clock = (time: string) => new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const stamp = (time: string) => new Date(time).toLocaleString()

const groups = computed(() => {
  const result: { label: string; items: Summary[] }[] = []
  for (const item of items.value) {
    const label = dayLabel(item.time)
    const last = result.at(-1)
    if (last?.label === label) last.items.push(item)
    else result.push({ label, items: [item] })
  }
  return result
})

function deliverySummary(counts: Counts) {
  const parts = (['sent', 'submitted', 'pending', 'failed', 'skipped'] as const).filter(status => counts[status])
    .map(status => `${tr(statusLabels[status])} ${counts[status]}`)
  return parts.length ? parts.join(' · ') : tr('未推送')
}

const contextTags = (context: Context) => [context.scriptName, context.accountName, context.queueName && `${tr('队列')}：${context.queueName}`].filter(Boolean) as string[]
const scriptAccounts = computed(() => filter.scriptId ? options.value.accounts.filter(account => account.scriptId === filter.scriptId) : options.value.accounts)
const activeFilters = computed(() => [filter.levels.length, filter.source, filter.kind, filter.scriptId, filter.accountId, filter.range?.length, filter.failed, filter.text.trim()]
  .filter(Boolean).length)
const formatBytes = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`

function resetFilters() {
  Object.assign(filter, { failed: false, levels: [], source: '', kind: '', scriptId: '', accountId: '', range: [], text: '' })
}

let timer: number | undefined
watch(() => JSON.stringify(filter), () => {
  window.clearTimeout(timer)
  timer = window.setTimeout(() => { expanded.value = undefined; void load() }, 300)
})
watch(() => filter.scriptId, () => {
  if (filter.accountId && !scriptAccounts.value.some(account => account.id === filter.accountId)) filter.accountId = ''
})
watch(() => props.refresh, () => {
  void load(true)
  void loadFilters()
  if (expanded.value) void loadDetail(expanded.value)
})
void load()
void loadFilters()
</script>

<template>
  <section class="inbox" :class="{ 'with-sidebar': sidebar }" :aria-busy="loading">
    <header class="inbox-toolbar">
      <el-switch v-model="filter.unread" :active-text="tr('只看未读')" />
      <span v-if="activeFilters" class="inbox-muted">{{ trf('已启用 {count} 个筛选条件', { count: String(activeFilters) }) }}</span>
      <div class="inbox-actions">
        <el-button :loading="busy === 'read-all'" @click="markAllRead">{{ tr('全部标为已读') }}</el-button>
        <el-dropdown trigger="click" @command="clear">
          <el-button :loading="busy === 'clear'">{{ tr('清空') }}</el-button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="read">{{ tr('已读的') }}</el-dropdown-item>
              <el-dropdown-item command="all">{{ tr('全部') }}</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-button :icon="sidebar ? Expand : Fold" :aria-pressed="sidebar" @click="sidebar = !sidebar">{{ tr(sidebar ? '收起侧栏' : '筛选') }}</el-button>
      </div>
    </header>
    <el-alert v-if="loadError" class="inbox-alert" :title="loadError" type="error" :closable="false" show-icon />

    <div class="inbox-body">
      <div class="inbox-canvas">
        <p v-if="!loading && !items.length && !loadError" class="inbox-empty">{{ tr(activeFilters || filter.unread ? '没有符合条件的通知。' : '还没有通知。') }}</p>
        <section v-for="group in groups" :key="group.label" class="inbox-day">
          <h2>{{ group.label }}</h2>
          <article v-for="item in group.items" :key="item.id" class="inbox-item" :class="[`level-${item.level}`, { unread: !item.read, open: expanded === item.id }]">
            <button type="button" class="inbox-row" :aria-expanded="expanded === item.id" @click="toggle(item)">
              <el-icon class="inbox-level" :class="`tone-${levels[item.level].tone}`" :title="tr(levels[item.level].label)"><component :is="levels[item.level].icon" /></el-icon>
              <span class="inbox-main">
                <span class="inbox-title">{{ item.title }}</span>
                <span class="inbox-excerpt">{{ item.excerpt }}</span>
                <span class="inbox-tags">
                  <el-tag size="small" effect="plain">{{ sourceLabel(item.source) }}</el-tag>
                  <el-tag size="small" effect="plain" type="info">{{ kindTitle(item.kind) }}</el-tag>
                  <el-tag v-for="tag in contextTags(item.context)" :key="tag" size="small" effect="plain" type="info">{{ tag }}</el-tag>
                </span>
              </span>
              <span class="inbox-side">
                <time :datetime="item.time" :title="stamp(item.time)">{{ clock(item.time) }}</time>
                <small :class="{ 'inbox-failed': item.failed }">{{ deliverySummary(item.deliveries) }}</small>
              </span>
            </button>
            <div v-if="expanded === item.id" class="inbox-detail">
              <el-alert v-if="detailError" :title="detailError" type="error" :closable="false" />
              <template v-if="details.get(item.id)">
                <pre class="inbox-text">{{ details.get(item.id)!.body }}</pre>
                <dl v-if="details.get(item.id)!.fields" class="inbox-fields">
                  <template v-for="(value, key) in details.get(item.id)!.fields" :key="key"><dt>{{ key }}</dt><dd>{{ value }}</dd></template>
                </dl>
                <div v-for="section in details.get(item.id)!.sections ?? []" :key="section.title" class="inbox-section">
                  <strong>{{ section.title }}</strong>
                  <table><tbody><tr v-for="row in section.rows" :key="row.label"><th scope="row">{{ row.label }}</th><td>{{ row.value }}</td></tr></tbody></table>
                </div>
                <div v-if="details.get(item.id)!.attachments.length" class="inbox-attachments">
                  <strong>{{ tr('附件') }}</strong>
                  <div v-for="file in details.get(item.id)!.attachments" :key="file.id" class="inbox-attachment">
                    <a v-if="file.kind === 'image'" :href="file.href" :download="file.name" class="inbox-thumb"><img :src="file.href" :alt="file.name" loading="lazy" /></a>
                    <details v-else>
                      <summary>{{ file.name }} <small>{{ formatBytes(file.bytes) }}</small></summary>
                      <pre class="inbox-text inbox-preview">{{ file.text }}</pre>
                    </details>
                    <a :href="file.href" :download="file.name">{{ tr('下载') }} {{ file.name }}</a>
                  </div>
                </div>
                <div class="inbox-deliveries">
                  <strong>{{ tr('投递结果') }}</strong>
                  <p v-if="!details.get(item.id)!.deliveries.length" class="inbox-muted">{{ tr('按推送规则没有推送到任何渠道，只保存在通知中心。') }}</p>
                  <ul v-else>
                    <li v-for="delivery in details.get(item.id)!.deliveries" :key="delivery.index">
                      <el-tag size="small" :type="delivery.status === 'failed' ? 'danger' : delivery.status === 'pending' ? 'warning' : delivery.status === 'skipped' ? 'info' : 'success'">
                        {{ tr(statusLabels[delivery.status]) }}
                      </el-tag>
                      <span>{{ delivery.label }}</span>
                      <small class="inbox-muted">{{ tr(routeLabels[delivery.route]) }} · {{ trf('第 {count} 次', { count: String(delivery.attempts) }) }} · {{ stamp(delivery.at) }}</small>
                      <span v-if="delivery.error" class="inbox-error">{{ delivery.error }}</span>
                      <el-button v-if="delivery.status === 'failed'" size="small" link type="primary" :loading="busy === `retry:${item.id}:${delivery.index}`"
                        @click="retry(item.id, delivery.index)">{{ tr('重试') }}</el-button>
                    </li>
                  </ul>
                </div>
                <div class="inbox-detail-actions">
                  <a v-if="item.context.runId" :href="`/history/run/${encodeURIComponent(item.context.runId)}`">{{ tr('查看运行详情') }}</a>
                  <el-button v-if="details.get(item.id)!.deliveries.filter(delivery => delivery.status === 'failed').length > 1" size="small"
                    :loading="busy === `retry:${item.id}:all`" @click="retry(item.id)">{{ tr('重试全部失败项') }}</el-button>
                  <el-button size="small" :loading="busy === `remove:${item.id}`" @click="remove(item)">{{ tr('删除') }}</el-button>
                  <small class="inbox-muted">{{ item.kind }}{{ item.instance ? ` · ${item.instance}` : '' }} · {{ stamp(item.time) }}</small>
                </div>
              </template>
            </div>
          </article>
        </section>
        <div v-if="hasMore" class="inbox-more"><el-button :loading="loading" @click="loadMore">{{ tr('加载更多') }}</el-button></div>
      </div>

      <aside v-if="sidebar" class="inbox-sidebar" :aria-label="tr('筛选')">
        <label class="inbox-field"><span>{{ tr('搜索') }}</span><el-input v-model="filter.text" clearable :placeholder="tr('标题或正文')" /></label>
        <div class="inbox-field"><span>{{ tr('级别') }}</span>
          <el-checkbox-group v-model="filter.levels">
            <el-checkbox v-for="(info, level) in levels" :key="level" :value="level">{{ tr(info.label) }}</el-checkbox>
          </el-checkbox-group>
        </div>
        <label class="inbox-field"><span>{{ tr('来源') }}</span>
          <el-select v-model="filter.source" clearable value-on-clear="" :placeholder="tr('全部')">
            <el-option v-for="source in options.sources" :key="source.id" :value="source.id" :label="source.label" />
          </el-select>
        </label>
        <label class="inbox-field"><span>{{ tr('种类') }}</span>
          <el-select v-model="filter.kind" clearable filterable value-on-clear="" :placeholder="tr('全部')">
            <el-option v-for="kind in options.kinds" :key="kind.kind" :value="kind.kind" :label="kind.title">
              <span>{{ kind.title }}</span> <small class="inbox-muted">{{ kind.kind }}</small>
            </el-option>
          </el-select>
        </label>
        <label class="inbox-field"><span>{{ tr('托管') }}</span>
          <el-select v-model="filter.scriptId" clearable filterable value-on-clear="" :placeholder="tr('全部')">
            <el-option v-for="script in options.scripts" :key="script.id" :value="script.id" :label="script.name" />
          </el-select>
        </label>
        <label class="inbox-field"><span>{{ tr('账号') }}</span>
          <el-select v-model="filter.accountId" clearable filterable value-on-clear="" :placeholder="tr('全部')">
            <el-option v-for="account in scriptAccounts" :key="account.id" :value="account.id" :label="account.name" />
          </el-select>
        </label>
        <div class="inbox-field"><span>{{ tr('时间范围') }}</span>
          <el-date-picker v-model="filter.range" type="datetimerange" value-format="YYYY-MM-DDTHH:mm:ssZ" :start-placeholder="tr('开始')" :end-placeholder="tr('结束')" />
        </div>
        <el-checkbox v-model="filter.failed">{{ tr('仅投递失败') }}</el-checkbox>
        <el-button :disabled="!activeFilters" @click="resetFilters">{{ tr('清除筛选') }}</el-button>
        <p class="inbox-hint">{{ tr('通知中心保存全部通知，包括推送规则关闭的种类。通知不会自动清理，可随时清空。') }}</p>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.inbox { display: grid; grid-template-rows: auto auto 1fr; height: 100%; min-height: 0; box-sizing: border-box; }
.inbox-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; padding: 10px 18px; border-bottom: 1px solid var(--line); }
.inbox-actions { display: flex; gap: 8px; margin-left: auto; }
.inbox-actions .el-button { margin: 0; }
.inbox-alert { margin: 8px 18px 0; width: auto; }
.inbox-body { grid-row: 3; display: grid; grid-template-columns: minmax(0, 1fr); min-height: 0; }
.with-sidebar .inbox-body { grid-template-columns: minmax(0, 1fr) 320px; }
.inbox-canvas { min-width: 0; min-height: 0; overflow: auto; padding: 4px 18px 24px; }
.inbox-empty { color: var(--muted); padding: 32px 0; text-align: center; }
.inbox-day h2 { position: sticky; top: 0; z-index: 1; margin: 0; padding: 10px 0 6px; font-size: 13px; color: var(--muted); background: var(--mas-surface); }
.inbox-item { border: 1px solid var(--line); border-left-width: 4px; border-radius: 6px; margin-bottom: 8px; background: var(--mas-surface); }
.inbox-item.level-info { border-left-color: var(--el-color-info); }
.inbox-item.level-success { border-left-color: var(--el-color-success); }
.inbox-item.level-warning { border-left-color: var(--el-color-warning); }
.inbox-item.level-error { border-left-color: var(--el-color-danger); }
.inbox-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 10px; width: 100%; padding: 10px 12px; border: 0; background: transparent;
  color: inherit; font: inherit; text-align: left; cursor: pointer; }
.inbox-row:hover { background: var(--mas-hover); }
.inbox-level { font-size: 18px; margin-top: 2px; }
.tone-info { color: var(--el-color-info); }
.tone-success { color: var(--el-color-success); }
.tone-warning { color: var(--el-color-warning); }
.tone-danger { color: var(--el-color-danger); }
.inbox-main { display: grid; gap: 4px; min-width: 0; }
.inbox-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.unread .inbox-title { font-weight: 700; }
.inbox-excerpt { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.inbox-tags { display: flex; flex-wrap: wrap; gap: 4px; }
.inbox-side { display: grid; justify-items: end; align-content: start; gap: 4px; font-size: 12px; color: var(--muted); white-space: nowrap; }
.inbox-failed, .inbox-error { color: var(--el-color-danger); }
.inbox-detail { display: grid; gap: 12px; padding: 4px 16px 14px 40px; border-top: 1px solid var(--line); }
.inbox-text { margin: 8px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; }
.inbox-preview { max-height: 320px; overflow: auto; font-family: var(--el-font-family-mono, monospace); font-size: 12px; background: var(--mas-subtle); padding: 8px; }
.inbox-fields { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 12px; margin: 0; }
.inbox-fields dt { color: var(--muted); }
.inbox-fields dd { margin: 0; overflow-wrap: anywhere; }
.inbox-section table { border-collapse: collapse; margin-top: 4px; font-size: 13px; }
.inbox-section th, .inbox-section td { border: 1px solid var(--line); padding: 4px 10px; text-align: left; }
.inbox-section th { font-weight: 500; color: var(--muted); }
.inbox-attachments, .inbox-deliveries { display: grid; gap: 6px; }
.inbox-attachment { display: grid; gap: 4px; justify-items: start; }
.inbox-thumb img { max-width: 240px; max-height: 180px; border: 1px solid var(--line); border-radius: 4px; }
.inbox-deliveries ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 6px; }
.inbox-deliveries li { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.inbox-detail-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.inbox-detail-actions .el-button { margin: 0; }
.inbox-more { display: flex; justify-content: center; padding: 12px; }
.inbox-muted { color: var(--muted); font-size: 12px; }
.inbox-sidebar { min-height: 0; overflow: auto; border-left: 1px solid var(--line); padding: 12px 14px 18px; display: grid; align-content: start; gap: 12px; }
.inbox-field { display: grid; gap: 4px; }
.inbox-field > span { color: var(--muted); font-size: 12px; }
.inbox-hint { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.6; }
@media (max-width: 900px) {
  .with-sidebar .inbox-body { grid-template-columns: minmax(0, 1fr); }
  .inbox-sidebar { border-left: 0; border-top: 1px solid var(--line); }
}
</style>
