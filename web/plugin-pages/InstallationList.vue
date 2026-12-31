<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { FolderOpened, Search, TopRight } from '@element-plus/icons-vue'
import { ElDialog, ElMessage, ElMessageBox, ElSwitch } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import 'element-plus/es/components/message-box/style/css'
import 'element-plus/es/components/switch/style/css'
import { act, errorMessage, query } from '../api'
import { usePageList } from './usePageList'
import LogViewer from '../LogViewer.vue'
import './management.css'

type CdkState = { state: 'none' | 'valid' | 'problem'; problem?: string; expiresAt?: number; checkedAt?: number }
type Check = {
  at: number; source?: string; latest?: string; available?: boolean; error?: string; note?: string
  releaseNote?: string; channel?: string; platform?: string; cdk?: CdkState
}
type Entry = {
  id: string; name: string; kind: string; kindLabel: string; path: string; enabled: boolean; version?: string
  source: string; sourceLabel: string; channel: string; beforeRun: boolean; updatable: boolean; lastCheck?: Check; progress?: string
  actions: { id: string; label: string; confirm?: string }[]; missingProvider: boolean; scripts: number
}
type Kind = { kind: string; label: string; discover: boolean }
type Pending = { id: string; name: string; kind: string; path: string; progress?: string; error?: string; waiting?: { note: string; open: boolean; problem?: string } }
type Mirror = CdkState & { enabled: boolean; site: string; hasGlobalCdk?: boolean }

const channelLabels: Record<string, string> = { stable: '稳定版', beta: '公测版', alpha: '内测版' }

const props = defineProps<{ refresh: number }>()
const emit = defineEmits<{ changed: [] }>()
const { rows, loading, error, load } = usePageList<Entry>(() => 'installations.list', () => props.refresh)
const keyword = ref('')
const actionError = ref('')
const actionResult = ref('')
const busy = ref('')
const pendingRemoval = shallowRef<Entry>()
const removeError = ref('')
const removalOpen = computed({
  get: () => !!pendingRemoval.value,
  set: open => { if (!open) pendingRemoval.value = undefined },
})
const kinds = shallowRef<Kind[]>([])
const discoverable = computed(() => kinds.value.filter(kind => kind.discover))
const installable = ref(false)
const pending = shallowRef<Pending[]>([])
const mirror = shallowRef<Mirror>()
const verifying = ref(false)
const notes = shallowRef<Entry>()
const notesOpen = computed({
  get: () => !!notes.value,
  set: open => { if (!open) notes.value = undefined },
})

const entries = computed(() => {
  const term = keyword.value.trim().toLowerCase()
  if (!term) return rows.value
  return rows.value.filter(entry => [entry.name, entry.kindLabel, entry.path, entry.version].some(value => value?.toLowerCase().includes(term)))
})

async function loadExtras() {
  const [pendingResult, mirrorResult] = await Promise.allSettled([query('installations.pending'), query('installations.mirrorchyan')])
  if (pendingResult.status === 'fulfilled') pending.value = Array.isArray(pendingResult.value) ? pendingResult.value as Pending[] : []
  if (mirrorResult.status === 'fulfilled') mirror.value = mirrorResult.value as Mirror
}

// Updates and installs run in the background; poll while one is in progress.
let timer: ReturnType<typeof setTimeout> | undefined
watch([rows, pending], ([value, installs]) => {
  clearTimeout(timer)
  if (value.some(entry => entry.progress) || installs.some(item => !item.error)) timer = setTimeout(() => { void load(); void loadExtras() }, 1500)
})
watch(() => props.refresh, () => { void loadExtras() }, { immediate: true })
onBeforeUnmount(() => clearTimeout(timer))

void query('installations.kinds').then(result => { kinds.value = Array.isArray(result) ? result as Kind[] : [] }).catch(() => {})
void query('installations.catalog').then(result => { installable.value = Array.isArray(result) && result.length > 0 }).catch(() => {})

function formatTime(at?: number) {
  return at ? new Date(at).toLocaleString() : ''
}

/** 标题栏里的一行状态，费用说明放在悬停提示里。 */
const cdkText = computed(() => {
  const state = mirror.value
  if (!state) return ''
  if (!state.enabled) return '插件未启用，只能从 GitHub 更新'
  if (!state.hasGlobalCdk) return '未填写全局 CDK'
  if (state.state === 'valid') return `全局 CDK 可用${state.expiresAt ? `，${formatTime(state.expiresAt)} 到期` : ''}`
  if (state.state === 'problem') return `全局 CDK 不可用：${state.problem ?? '未知原因'}`
  return '全局 CDK 尚未验证'
})
const cdkHint = '查询版本和验证 CDK 不消耗下载次数，只有实际下载更新包时计一次。未填写全局 CDK 时，下载更新改用 GitHub 或各程序单独填写的 CDK。'

async function verifyCdk() {
  if (verifying.value) return
  actionError.value = ''
  verifying.value = true
  try {
    const result = await act('installations.verify-cdk') as CdkState
    if (result.state === 'valid') ElMessage.success('CDK 可用，未消耗下载次数')
    else if (result.state === 'problem') ElMessage.warning(result.problem ?? 'CDK 不可用')
    await loadExtras()
  } catch (cause) {
    actionError.value = errorMessage(cause)
  } finally {
    verifying.value = false
  }
}

async function openSetup(item: Pending) {
  actionError.value = ''
  try {
    await act('installations.open-setup', { id: item.id })
    await loadExtras()
  } catch (cause) {
    actionError.value = errorMessage(cause)
  }
}

async function dismiss(item: Pending) {
  if (item.waiting) {
    try { await ElMessageBox.confirm('取消后不再等待这次安装。已经装好的文件会保留，之后可以用「登记已安装的程序」添加。', '取消安装', { type: 'warning' }) } catch { return }
  }
  try {
    await act('installations.dismiss', { id: item.id })
    await loadExtras()
  } catch (cause) {
    actionError.value = errorMessage(cause)
  }
}

function updateText(entry: Entry) {
  if (entry.source === 'none') return '不更新'
  return `${entry.sourceLabel} · ${channelLabels[entry.channel] ?? entry.channel} · ${entry.beforeRun ? '运行前更新' : '手动更新'}`
}

function cdkWarning(entry: Entry) {
  const cdk = entry.lastCheck?.cdk
  if (!['mirrorchyan', 'program'].includes(entry.source) || !cdk) return ''
  if (cdk.state === 'problem') return `CDK 不可用：${cdk.problem ?? '未知原因'}`
  if (entry.source === 'mirrorchyan' && cdk.state === 'none' && entry.lastCheck?.available) return '未填写 CDK，无法从 Mirror酱下载'
  return ''
}

function checkText(entry: Entry) {
  const check = entry.lastCheck
  if (!check) return entry.updatable ? '尚未检查' : entry.source === 'none' ? '不检查更新' : ''
  const time = new Date(check.at).toLocaleString()
  if (check.error) return `检查失败：${check.error}（${time}）`
  if (check.available) return `可更新到 ${check.latest}${check.channel && check.channel !== entry.channel ? `（${channelLabels[check.channel] ?? check.channel}）` : ''}（${time}）`
  return `${check.note ?? (check.latest ? `已是最新 ${check.latest}` : '已检查')}（${time}）`
}

async function run(entry: Entry, action: string, input: Record<string, unknown> = {}) {
  if (busy.value) return
  actionError.value = ''
  busy.value = entry.id
  try {
    const result = await act(action, { id: entry.id, ...input })
    if (typeof result === 'string') ElMessage.success({ message: result, duration: 6000 })
    else if (action === 'installations.update') ElMessage.success('已开始更新')
    // A program's own action may answer with data to read, such as a project summary.
    else if (action === 'installations.action' && result && typeof result === 'object' && !('ok' in result)) actionResult.value = JSON.stringify(result, null, 2)
    await load()
    emit('changed')
  } catch (cause) {
    actionError.value = errorMessage(cause)
  } finally {
    busy.value = ''
  }
}

async function providerAction(entry: Entry, item: Entry['actions'][number]) {
  if (item.confirm) {
    try { await ElMessageBox.confirm(item.confirm, item.label, { type: 'warning' }) } catch { return }
  }
  await run(entry, 'installations.action', { action: item.id })
}

async function toggle(entry: Entry, value: boolean) {
  await run(entry, 'installations.toggle', { value })
}

async function remove() {
  const entry = pendingRemoval.value
  if (!entry || busy.value) return
  removeError.value = ''
  busy.value = entry.id
  try {
    await act('installations.remove', { id: entry.id, confirmed: true })
    pendingRemoval.value = undefined
    ElMessage.success('已删除')
    await load()
    emit('changed')
  } catch (cause) {
    removeError.value = errorMessage(cause)
  } finally {
    busy.value = ''
  }
}

async function discover(kind: Kind) {
  if (busy.value) return
  actionError.value = ''
  busy.value = `discover:${kind.kind}`
  try {
    const result = await act('installations.discover', { kind: kind.kind }) as { count: number }
    ElMessage.success(result.count ? `已登记 ${result.count} 个${kind.label}` : `没有发现新的${kind.label}`)
    await load()
    emit('changed')
  } catch (cause) {
    actionError.value = errorMessage(cause)
  } finally {
    busy.value = ''
  }
}
</script>

<template>
  <section class="management-panel installations-panel" aria-label="脚本程序列表" :aria-busy="loading && !rows.length">
    <header class="management-heading">
      <div class="management-heading-actions">
        <h2>脚本程序列表</h2>
        <span class="management-count">{{ entries.length }} 项</span>
        <el-button v-if="installable" tag="a" type="primary" href="/environment/installations/install">安装脚本程序</el-button>
        <el-button tag="a" href="/environment/installations/new">登记已安装的程序</el-button>
        <el-button v-for="kind in discoverable" :key="kind.kind" :loading="busy === `discover:${kind.kind}`" :disabled="!!busy" @click="discover(kind)">
          发现{{ kind.label }}
        </el-button>
        <div v-if="mirror" class="installation-mirror" :class="{ 'installation-mirror-problem': mirror.state === 'problem' }" :title="cdkHint">
          <span><strong>Mirror酱</strong> · {{ cdkText }}</span>
          <el-button v-if="mirror.enabled && mirror.hasGlobalCdk" link type="primary" size="small" :loading="verifying" @click="verifyCdk">验证 CDK</el-button>
          <el-button tag="a" link type="primary" size="small" href="/settings?tab=plugin-mirrorchyan">设置 CDK</el-button>
          <el-button tag="a" link type="primary" size="small" :href="mirror.site" target="_blank" rel="noopener noreferrer" :icon="TopRight">获取 CDK</el-button>
        </div>
      </div>
      <el-input v-if="rows.length" v-model="keyword" :prefix-icon="Search" clearable aria-label="筛选脚本程序" placeholder="搜索名称、类型或路径" />
    </header>
    <el-alert v-if="actionError || error" :title="actionError || error" type="error" :closable="false" class="management-error" />
    <ul v-if="pending.length" class="installation-list installation-pending" aria-label="正在安装">
      <li v-for="item in pending" :key="item.id" class="installation-row">
        <div class="installation-lead">
          <span class="management-icon" aria-hidden="true"><FolderOpened /></span>
          <div class="installation-identification"><h3>{{ item.name }}</h3><p>{{ item.waiting ? '等待用户完成安装' : item.error ? '安装失败' : '正在安装' }}</p></div>
        </div>
        <dl class="installation-facts">
          <template v-if="item.path"><dt>路径</dt><dd class="installation-path">{{ item.path }}</dd></template>
          <dt>状态</dt>
          <dd><span v-if="item.error" class="installation-failed">安装失败：{{ item.error }}</span><template v-else-if="item.waiting">
            <span class="installation-progress">{{ item.waiting.open ? '安装程序已在运行 MASuzuran 的电脑上打开' : '安装程序已关闭' }}</span>
            <small>{{ item.waiting.note }}</small>
            <small v-if="item.waiting.problem" class="installation-failed">{{ item.waiting.problem }}</small>
          </template><span v-else class="installation-progress">{{ item.progress }}</span></dd>
        </dl>
        <span />
        <div class="management-actions installation-actions">
          <template v-if="item.waiting">
            <el-button tag="a" size="small" type="primary" plain :href="`/environment/installations/finish/${item.id}`">填写安装目录</el-button>
            <el-button v-if="!item.waiting.open" size="small" @click="openSetup(item)">重新打开</el-button>
            <el-button size="small" @click="dismiss(item)">取消</el-button>
          </template>
          <el-button v-else-if="item.error" size="small" @click="dismiss(item)">关闭</el-button>
        </div>
      </li>
    </ul>
    <ul v-if="entries.length" class="installation-list">
      <li v-for="entry in entries" :key="entry.id" class="installation-row">
        <div class="installation-lead">
          <span class="management-icon" aria-hidden="true"><FolderOpened /></span>
          <div class="installation-identification">
            <h3>{{ entry.name }}</h3>
            <p>{{ entry.kindLabel }}{{ entry.version ? ` · 版本 ${entry.version}` : ' · 版本未知' }}{{ entry.scripts ? ` · ${entry.scripts} 个托管使用` : '' }}</p>
          </div>
        </div>
        <p class="installation-path installation-entry-path">{{ entry.path }}</p>
        <div class="installation-update">
          <span v-if="entry.progress" class="installation-progress">{{ entry.progress }}</span>
          <template v-else>
            {{ updateText(entry) }}
            <small :class="{ 'installation-available': entry.lastCheck?.available, 'installation-failed': entry.lastCheck?.error }">{{ checkText(entry) }}</small>
            <small v-if="cdkWarning(entry)" class="installation-failed">{{ cdkWarning(entry) }}</small>
          </template>
        </div>
        <ElSwitch class="installation-switch" :model-value="entry.enabled" :aria-label="`启用 ${entry.name}`" :disabled="!!busy"
          @change="value => typeof value === 'boolean' && toggle(entry, value)" />
        <div class="management-actions installation-actions">
          <template v-if="entry.updatable">
            <el-button size="small" :disabled="!!busy || !!entry.progress" :loading="busy === entry.id" @click="run(entry, 'installations.check')">检查更新</el-button>
            <el-button size="small" type="primary" plain :disabled="!!busy || !!entry.progress" @click="run(entry, 'installations.update')">更新</el-button>
          </template>
          <el-button v-if="entry.lastCheck?.releaseNote" size="small" @click="notes = entry">更新日志</el-button>
          <el-button v-for="item in entry.actions" :key="item.id" size="small" :disabled="!!busy || !!entry.progress" @click="providerAction(entry, item)">{{ item.label }}</el-button>
          <el-button tag="a" size="small" :href="`/environment/installations/${encodeURIComponent(entry.id)}/edit`">编辑</el-button>
          <el-button size="small" type="danger" plain :disabled="!!busy || !!entry.progress" @click="removeError = ''; pendingRemoval = entry">删除</el-button>
        </div>
      </li>
    </ul>
    <p v-else-if="!error" class="management-empty">
      {{ loading ? '正在加载…' : keyword.trim() ? '没有符合条件的脚本程序。' : '尚未登记脚本程序。启用专项插件后，可以登记它对应的脚本程序。' }}
    </p>
    <el-dialog :model-value="!!actionResult" title="操作结果" width="min(760px, calc(100% - 32px))" append-to-body @close="actionResult = ''">
      <LogViewer class="installation-result" :lines="[actionResult]" format="json" label="操作结果" />
    </el-dialog>
    <el-dialog v-model="notesOpen" :title="`${notes?.name ?? ''} ${notes?.lastCheck?.latest ?? ''} 更新日志`" width="min(720px, calc(100% - 32px))" append-to-body>
      <pre class="installation-notes">{{ notes?.lastCheck?.releaseNote }}</pre>
    </el-dialog>
    <el-dialog v-model="removalOpen" title="删除脚本程序" width="min(420px, calc(100% - 32px))" append-to-body
      :show-close="!busy" :close-on-click-modal="!busy" :close-on-press-escape="!busy">
      <p>确定删除「{{ pendingRemoval?.name }}」吗？</p>
      <p>只删除登记，不删除磁盘上的文件。使用它的托管会解除关联。</p>
      <el-alert v-if="removeError" :title="removeError" type="error" :closable="false" class="installation-remove-error" />
      <template #footer>
        <el-button :disabled="!!busy" @click="removalOpen = false">取消</el-button>
        <el-button type="danger" :loading="!!busy" @click="remove">删除</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.installation-list { margin: 0; padding: 0; list-style-type: none; }
.installation-row {
  display: grid;
  /* Programs can offer many actions; their column wraps instead of squeezing the name and path. */
  grid-template-columns: minmax(170px, .9fr) minmax(0, 1.3fr) minmax(110px, .6fr) auto fit-content(300px);
  align-items: center;
  gap: 16px;
  min-height: 76px;
  padding: 13px 18px;
  border-top: 1px solid var(--line);
}
.installation-lead { display: flex; align-items: center; gap: 11px; min-width: 0; }
.installation-identification, .installation-facts, .installation-entry-path, .installation-update { min-width: 0; overflow-wrap: anywhere; }
.installation-entry-path, .installation-update { margin: 0; font-size: 12px; }
.installation-identification h3 { margin: 0 0 4px; font-size: 14px; line-height: 1.4; }
.installation-identification p, .installation-facts dt, .installation-facts small, .installation-update small { color: var(--muted); font-size: 12px; }
.installation-facts { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 10px; margin: 0; }
.installation-facts dd { margin: 0; font-size: 12px; }
.installation-facts small, .installation-update small { display: block; }
.installation-pending .installation-facts { grid-column: 2 / 4; }
.installation-path { font-family: 'Cascadia Mono', Consolas, monospace; }
.installation-progress { color: var(--el-color-primary); }
.installation-update small.installation-available { color: var(--el-color-success); }
.installation-facts small.installation-failed, .installation-update small.installation-failed { color: var(--el-color-danger); }
.installation-actions { flex-wrap: wrap; justify-content: flex-end; }
.installation-remove-error { margin-top: 12px; }
.installation-failed { color: var(--el-color-danger); }
.installation-mirror { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; margin-left: 6px; color: var(--muted); font-size: 12px; }
.installation-mirror .el-button { margin: 0; }
.installation-mirror-problem { color: var(--el-color-danger); }
.installation-pending .installation-row { background: var(--el-fill-color-lighter); }
.installation-notes { max-height: 60vh; margin: 0; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13px; line-height: 1.6; }
@media (max-width: 900px) {
  .installation-row { grid-template-columns: minmax(0, 1fr) auto; gap: 12px; padding: 13px; }
  .installation-facts, .installation-pending .installation-facts { grid-column: 1 / -1; grid-row: 2; }
  .installation-entry-path, .installation-update { grid-column: 1 / -1; }
  .installation-switch { grid-column: 2; grid-row: 1; }
  .installation-actions { grid-column: 1 / -1; justify-content: flex-start; }
}
</style>
