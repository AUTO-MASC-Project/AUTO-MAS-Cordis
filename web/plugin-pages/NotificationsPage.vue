<script setup lang="ts">
/**
 * Notification inbox (docs/contracts/notifications.md §2.9): a day-grouped list filling the content area, with the
 * filters in a right sidebar that starts collapsed. 「我的通知」(§2.5.1) uses the same view, without what only
 * administrators can do.
 */
import { ArrowDown, Check, CircleCheck, CircleClose, Delete, Expand, Filter, InfoFilled, WarningFilled } from '@element-plus/icons-vue'
import {
  ElBadge, ElCheckbox, ElCheckboxGroup, ElDatePicker, ElDescriptions, ElDescriptionsItem, ElDropdown, ElDropdownItem, ElDropdownMenu, ElEmpty, ElIcon,
  ElMessage, ElMessageBox, ElSkeleton,
} from 'element-plus'
import 'element-plus/es/components/badge/style/css'
import 'element-plus/es/components/descriptions/style/css'
import 'element-plus/es/components/descriptions-item/style/css'
import 'element-plus/es/components/empty/style/css'
import 'element-plus/es/components/skeleton/style/css'
import 'element-plus/es/components/skeleton-item/style/css'
import 'element-plus/es/components/checkbox/style/css'
import 'element-plus/es/components/checkbox-group/style/css'
import 'element-plus/es/components/date-picker/style/css'
import 'element-plus/es/components/dropdown/style/css'
import 'element-plus/es/components/dropdown-item/style/css'
import 'element-plus/es/components/dropdown-menu/style/css'
import 'element-plus/es/components/icon/style/css'
import 'element-plus/es/components/message-box/style/css'
import { computed, nextTick, reactive, ref, shallowRef, useTemplateRef, watch } from 'vue'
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

const mine = computed(() => props.page.id === 'my-notifications')
const api = (name: string) => `${mine.value ? 'my-notifications' : 'notification-center'}.${name}`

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
    const result = await query(api('list'), request(0, limit)) as { items: Summary[]; hasMore: boolean }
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
    const result = await query(api('list'), request(items.value.length, pageSize)) as { items: Summary[]; hasMore: boolean }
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
  try { options.value = await query(api('filters')) as Filters } catch { /* The list still works without names. */ }
}

async function loadDetail(id: string) {
  try {
    const detail = await query(api('get'), { id }) as Detail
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
      await act(api('read'), { ids: [item.id], read: true })
      emit('changed')
    } catch (error) { ElMessage.error(errorMessage(error)) }
  }
}

/** The notice a link names with `?id=`, such as a clicked desktop notification. Shown above the list when the list lacks it. */
const linkedId = ref('')
const canvas = useTemplateRef<HTMLElement>('canvas')
const linked = computed((): Summary | undefined => {
  const detail = linkedId.value && !items.value.some(item => item.id === linkedId.value) ? details.value.get(linkedId.value) : undefined
  if (!detail) return undefined
  const { body, deliveries, fields: _fields, sections: _sections, ...rest } = detail
  const counts: Counts = { pending: 0, sent: 0, submitted: 0, skipped: 0, failed: 0 }
  for (const delivery of deliveries) counts[delivery.status]++
  return { ...rest, excerpt: body.slice(0, 200), deliveries: counts }
})

async function openLinked(id: string) {
  if (!items.value.some(item => item.id === id)) {
    await loadDetail(id)
    if (!details.value.has(id)) {
      ElMessage.error(detailError.value)
      return
    }
  }
  linkedId.value = id
  const item = items.value.find(entry => entry.id === id) ?? linked.value
  if (!item) return
  await toggle(item)
  await nextTick()
  canvas.value?.querySelector(`[data-notice="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'start' })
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
  await act(api('read'), { all: true, read: true })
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
    linkedId.value = ''
    await Promise.all([load(), loadFilters()])
  })
}

const remove = (item: Summary) => run(`remove:${item.id}`, async () => {
  await act('notification-center.remove', { id: item.id })
  items.value = items.value.filter(entry => entry.id !== item.id)
  if (linkedId.value === item.id) linkedId.value = ''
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
// Notification text carries machine timestamps; show them in the reader's own time zone.
const pad = (value: number) => String(value).padStart(2, '0')
function localTimes(text: string) {
  return text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/gu, value => {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? value
      : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  })
}
const clock = (time: string) => new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const stamp = (time: string) => new Date(time).toLocaleString()

const groups = computed(() => {
  const result: { label: string; items: Summary[] }[] = linked.value ? [{ label: tr('打开的通知'), items: [linked.value] }] : []
  for (const item of items.value) {
    const label = dayLabel(item.time)
    const last = result.at(-1)
    if (last?.label === label) last.items.push(item)
    else result.push({ label, items: [item] })
  }
  return result
})

/** The one delivery state worth a colored tag; everything else stays quiet text. */
function deliveryTone(item: Summary) {
  return item.failed || item.deliveries.failed ? 'danger' : item.deliveries.pending ? 'warning' : undefined
}

function deliverySummary(counts: Counts) {
  // Most accounts have no recipient of their own, so "not pushed" on every row would only be noise.
  if (mine.value && !Object.values(counts).some(Boolean)) return ''
  const parts = (['sent', 'submitted', 'pending', 'failed', 'skipped'] as const).filter(status => counts[status])
    .map(status => `${tr(status === 'failed' ? '投递失败' : statusLabels[status])} ${counts[status]}`)
  return parts.length ? parts.join(' · ') : tr('未推送')
}

const contextTags = (context: Context) => [context.scriptName, context.accountName, context.queueName && `${tr('队列')}：${context.queueName}`].filter(Boolean) as string[]
const meta = (item: Summary) => [sourceLabel(item.source), kindTitle(item.kind), ...contextTags(item.context)]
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
  timer = window.setTimeout(() => { expanded.value = undefined; linkedId.value = ''; void load() }, 300)
})
watch(() => filter.scriptId, () => {
  if (filter.accountId && !scriptAccounts.value.some(account => account.id === filter.accountId)) filter.accountId = ''
})
watch(() => props.refresh, () => {
  void load(true)
  void loadFilters()
  if (expanded.value) void loadDetail(expanded.value)
})
void load().then(() => {
  // The console builds this page again for every address, so reading it once is enough.
  const id = new URLSearchParams(window.location.search).get('id')
  if (id) return openLinked(id)
})
void loadFilters()
</script>

<template>
  <div class="inbox-page">
    <section class="inbox" :class="{ 'with-sidebar': sidebar }" :aria-busy="loading" data-mas-surface="panel">
      <header class="inbox-toolbar">
        <el-switch v-model="filter.unread" :active-text="tr('只看未读')" />
        <el-tag v-if="activeFilters" size="small" round effect="plain" closable @close="resetFilters">
          {{ trf('已启用 {count} 个筛选条件', { count: String(activeFilters) }) }}
        </el-tag>
        <div class="inbox-actions">
          <el-button text :icon="Check" :loading="busy === 'read-all'" @click="markAllRead">{{ tr('全部标为已读') }}</el-button>
          <el-dropdown v-if="!mine" trigger="click" @command="clear">
            <el-button text :icon="Delete" :loading="busy === 'clear'">{{ tr('清空') }}<el-icon class="el-icon--right"><ArrowDown /></el-icon></el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="read">{{ tr('已读的') }}</el-dropdown-item>
                <el-dropdown-item command="all">{{ tr('全部') }}</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <el-badge :value="activeFilters" :hidden="!activeFilters || sidebar" type="primary">
            <el-button :type="sidebar ? 'primary' : undefined" :icon="sidebar ? Expand : Filter" :aria-pressed="sidebar" @click="sidebar = !sidebar">
              {{ tr(sidebar ? '收起侧栏' : '筛选') }}
            </el-button>
          </el-badge>
        </div>
      </header>
      <el-alert v-if="loadError" class="inbox-alert" :title="loadError" type="error" :closable="false" show-icon />

      <div class="inbox-body">
        <div ref="canvas" class="inbox-canvas">
          <el-skeleton v-if="loading && !items.length" class="inbox-loading" :rows="6" animated />
          <el-empty v-else-if="!items.length && !linked && !loadError" :image-size="88"
            :description="tr(activeFilters || filter.unread ? '没有符合条件的通知。' : '还没有通知。')" />
          <section v-for="group in groups" :key="group.label" class="inbox-day">
            <h2><span>{{ group.label }}</span><small>{{ group.items.length }}</small></h2>
            <article v-for="item in group.items" :key="item.id" :data-notice="item.id" class="inbox-item" :class="[`level-${item.level}`, { unread: !item.read, open: expanded === item.id }]">
              <button type="button" class="inbox-row" :aria-expanded="expanded === item.id" @click="toggle(item)">
                <el-icon class="inbox-level" :class="`tone-${levels[item.level].tone}`" :title="tr(levels[item.level].label)"><component :is="levels[item.level].icon" /></el-icon>
                <span class="inbox-main">
                  <span class="inbox-heading">
                    <i v-if="!item.read" class="inbox-dot" :title="tr('未读')" />
                    <span class="inbox-title">{{ item.title }}</span>
                  </span>
                  <span v-if="item.excerpt" class="inbox-excerpt">{{ localTimes(item.excerpt) }}</span>
                  <span class="inbox-tags">
                    <span v-for="(label, index) in meta(item)" :key="`${index}:${label}`">{{ label }}</span>
                  </span>
                </span>
                <span class="inbox-side">
                  <time :datetime="item.time" :title="stamp(item.time)">{{ clock(item.time) }}</time>
                  <el-tag v-if="deliveryTone(item)" size="small" round :type="deliveryTone(item)">{{ deliverySummary(item.deliveries) }}</el-tag>
                  <small v-else>{{ deliverySummary(item.deliveries) }}</small>
                </span>
              </button>
              <div v-if="expanded === item.id" class="inbox-detail">
                <el-alert v-if="detailError" :title="detailError" type="error" :closable="false" />
                <el-skeleton v-if="!details.get(item.id) && !detailError" :rows="3" animated />
                <template v-if="details.get(item.id)">
                  <pre class="inbox-text">{{ localTimes(details.get(item.id)!.body) }}</pre>
                  <el-descriptions v-if="details.get(item.id)!.fields" class="inbox-fields" :column="2" size="small" border>
                    <el-descriptions-item v-for="(value, key) in details.get(item.id)!.fields" :key="key" :label="String(key)">{{ value }}</el-descriptions-item>
                  </el-descriptions>
                  <el-descriptions v-for="section in details.get(item.id)!.sections ?? []" :key="section.title" class="inbox-section"
                    :title="section.title" :column="1" size="small" border>
                    <el-descriptions-item v-for="row in section.rows" :key="row.label" :label="row.label">{{ row.value }}</el-descriptions-item>
                  </el-descriptions>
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
                    <p v-if="!details.get(item.id)!.deliveries.length" class="inbox-muted">{{ tr(mine ? '没有发送给账号自己的接收方。' : '按推送规则没有推送到任何渠道，只保存在通知中心。') }}</p>
                    <ul v-else>
                      <li v-for="delivery in details.get(item.id)!.deliveries" :key="delivery.index">
                        <el-tag size="small" round :type="delivery.status === 'failed' ? 'danger' : delivery.status === 'pending' ? 'warning' : delivery.status === 'skipped' ? 'info' : 'success'">
                          {{ tr(statusLabels[delivery.status]) }}
                        </el-tag>
                        <span class="inbox-channel">{{ delivery.label }}</span>
                        <small class="inbox-muted">{{ tr(routeLabels[delivery.route]) }}<template v-if="delivery.attempts"> · {{ trf('第 {count} 次', { count: String(delivery.attempts) }) }}</template> · {{ stamp(delivery.at) }}</small>
                        <span v-if="delivery.error" class="inbox-error">{{ delivery.error }}</span>
                        <el-button v-if="!mine && delivery.status === 'failed'" size="small" link type="primary" :loading="busy === `retry:${item.id}:${delivery.index}`"
                          @click="retry(item.id, delivery.index)">{{ tr('重试') }}</el-button>
                      </li>
                    </ul>
                  </div>
                  <footer class="inbox-detail-actions">
                    <el-button v-if="item.context.runId" tag="a" size="small" :href="`/history/run/${encodeURIComponent(item.context.runId)}`">{{ tr('查看运行详情') }}</el-button>
                    <el-button v-if="!mine && details.get(item.id)!.deliveries.filter(delivery => delivery.status === 'failed').length > 1" size="small"
                      :loading="busy === `retry:${item.id}:all`" @click="retry(item.id)">{{ tr('重试全部失败项') }}</el-button>
                    <el-button v-if="!mine" size="small" type="danger" plain :icon="Delete" :loading="busy === `remove:${item.id}`" @click="remove(item)">{{ tr('删除') }}</el-button>
                    <small class="inbox-muted">{{ item.kind }}{{ item.instance ? ` · ${item.instance}` : '' }} · {{ stamp(item.time) }}</small>
                  </footer>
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
          <el-checkbox v-if="!mine" v-model="filter.failed">{{ tr('仅投递失败') }}</el-checkbox>
          <el-button :disabled="!activeFilters" @click="resetFilters">{{ tr('清除筛选') }}</el-button>
          <p class="inbox-hint">{{ tr(mine ? '这里列出你可以访问的账号的通知。已读状态只属于你的登录账号。' : '通知中心保存全部通知，包括推送规则关闭的种类。通知不会自动清理，可随时清空。') }}</p>
        </aside>
      </div>
    </section>
  </div>
</template>

<style scoped>
/* One panel holds the whole inbox, so it reads the same over a plain background and over a theme wallpaper. */
.inbox-page { height: 100%; min-height: 0; box-sizing: border-box; padding: 14px 18px 18px; }
.inbox { display: grid; grid-template-rows: auto auto 1fr; height: 100%; min-height: 0; box-sizing: border-box; overflow: hidden;
  border: 1px solid var(--line); border-radius: 12px; background: var(--mas-surface); }
.inbox-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px; padding: 9px 14px 9px 18px; border-bottom: 1px solid var(--line); }
.inbox-actions { display: flex; align-items: center; gap: 4px; margin-left: auto; }
.inbox-actions .el-button { margin: 0; }
.inbox-actions .el-badge { margin-left: 6px; }
.inbox-alert { margin: 10px 18px 0; width: auto; }
.inbox-body { grid-row: 3; display: grid; grid-template-columns: minmax(0, 1fr); min-height: 0; }
.with-sidebar .inbox-body { grid-template-columns: minmax(0, 1fr) 320px; }
.inbox-canvas { min-width: 0; min-height: 0; overflow: auto; padding-bottom: 12px; }
.inbox-loading { padding: 18px; box-sizing: border-box; }

.inbox-day h2 { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 8px; margin: 0; padding: 7px 18px;
  border-bottom: 1px solid var(--line); background: color-mix(in srgb, var(--mas-subtle) 92%, transparent); backdrop-filter: blur(8px);
  color: var(--mas-secondary-text); font-size: 12px; font-weight: 600; letter-spacing: .04em; }
.inbox-day h2 small { padding: 0 7px; border-radius: 9px; background: var(--mas-neutral-bg); color: var(--muted); font-weight: 500; letter-spacing: 0; }

.inbox-item { border-bottom: 1px solid var(--line); scroll-margin-top: 34px; }
.inbox-item.open { background: color-mix(in srgb, var(--mas-subtle) 70%, transparent); }
.inbox-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: start; gap: 12px; width: 100%; padding: 11px 18px; border: 0;
  background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.inbox-row:hover { background: var(--mas-hover); }
.inbox-row:focus-visible { outline: 2px solid var(--mas-focus); outline-offset: -2px; }
.inbox-level { width: 30px; height: 30px; border-radius: 50%; font-size: 17px; background: color-mix(in srgb, currentColor 13%, transparent); }
.tone-info { color: var(--el-color-info); }
.tone-success { color: var(--el-color-success); }
.tone-warning { color: var(--el-color-warning); }
.tone-danger { color: var(--el-color-danger); }
.inbox-main { display: grid; gap: 3px; min-width: 0; }
.inbox-heading { display: flex; align-items: center; gap: 7px; min-width: 0; }
.inbox-dot { width: 7px; height: 7px; flex: none; border-radius: 50%; background: var(--mas-primary); }
.inbox-title { overflow: hidden; color: var(--mas-secondary-text); font-size: 14px; line-height: 1.5; text-overflow: ellipsis; white-space: nowrap; }
.unread .inbox-title { color: var(--mas-text); font-weight: 650; }
.inbox-excerpt { display: -webkit-box; overflow: hidden; color: var(--muted); font-size: 13px; line-height: 1.5; white-space: pre-line; overflow-wrap: anywhere;
  -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; }
.inbox-tags { display: flex; flex-wrap: wrap; color: var(--muted); font-size: 12px; line-height: 1.5; opacity: .85; }
.inbox-tags span:not(:last-child)::after { content: '·'; margin: 0 6px; opacity: .7; }
.inbox-side { display: grid; justify-items: end; align-content: start; gap: 5px; padding-top: 2px; color: var(--muted); font-size: 12px; white-space: nowrap; }
.inbox-side time { font-variant-numeric: tabular-nums; }
.inbox-error { color: var(--el-color-danger); }

.inbox-detail { display: grid; gap: 14px; padding: 2px 18px 16px 60px; }
.inbox-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; font-size: 13px; line-height: 1.7; }
.inbox-preview { max-height: 320px; overflow: auto; margin-top: 6px; padding: 9px 11px; border-radius: 7px; background: var(--mas-subtle);
  font-family: var(--el-font-family-mono, monospace); font-size: 12px; }
.inbox-fields, .inbox-section { max-width: 760px; }
.inbox-section :deep(.el-descriptions__header) { margin-bottom: 6px; }
.inbox-section :deep(.el-descriptions__title) { font-size: 13px; }
.inbox-attachments, .inbox-deliveries { display: grid; gap: 7px; font-size: 13px; }
.inbox-attachment { display: grid; gap: 4px; justify-items: start; }
.inbox-attachment a { color: var(--mas-primary); }
.inbox-thumb img { max-width: 240px; max-height: 180px; border: 1px solid var(--line); border-radius: 7px; }
.inbox-deliveries ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 7px; }
.inbox-deliveries li { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.inbox-channel { font-weight: 550; }
.inbox-detail-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-top: 12px; border-top: 1px dashed var(--line); }
.inbox-detail-actions .el-button { margin: 0; }
.inbox-detail-actions small { margin-left: auto; }
.inbox-more { display: flex; justify-content: center; padding: 14px; }
.inbox-muted { color: var(--muted); font-size: 12px; }

.inbox-sidebar { min-height: 0; overflow: auto; border-left: 1px solid var(--line); padding: 14px 16px 18px; display: grid; align-content: start; gap: 13px; }
.inbox-field { display: grid; gap: 5px; }
.inbox-field .el-checkbox-group { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.inbox-field > span { color: var(--mas-secondary-text); font-size: 12px; font-weight: 600; }
.inbox-field :deep(.el-date-editor) { width: 100%; box-sizing: border-box; }
.inbox-hint { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.6; }
@media (max-width: 900px) {
  .inbox-page { padding: 10px; }
  .with-sidebar .inbox-body { grid-template-columns: minmax(0, 1fr); }
  .inbox-sidebar { border-left: 0; border-top: 1px solid var(--line); }
  .inbox-detail { padding-left: 18px; }
}
</style>
