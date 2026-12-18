<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { FolderOpened, Search } from '@element-plus/icons-vue'
import { ElDialog, ElMessage, ElMessageBox, ElSwitch } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import 'element-plus/es/components/message-box/style/css'
import 'element-plus/es/components/switch/style/css'
import { act, errorMessage, query, type Page } from '../api'
import { usePageList } from './usePageList'
import './management.css'

type Check = { at: number; source?: string; latest?: string; available?: boolean; error?: string; note?: string }
type Entry = {
  id: string; name: string; kind: string; kindLabel: string; path: string; enabled: boolean; version?: string
  source: string; sourceLabel: string; channel: string; beforeRun: boolean; updatable: boolean; lastCheck?: Check; progress?: string
  actions: { id: string; label: string; confirm?: string }[]; missingProvider: boolean; scripts: number
}
type Kind = { kind: string; label: string; discover: boolean }

const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: [] }>()
const { rows, loading, error, load } = usePageList<Entry>(() => 'installations.list', () => props.refresh)
const keyword = ref('')
const actionError = ref('')
const busy = ref('')
const pendingRemoval = shallowRef<Entry>()
const removeError = ref('')
const removalOpen = computed({
  get: () => !!pendingRemoval.value,
  set: open => { if (!open) pendingRemoval.value = undefined },
})
const kinds = shallowRef<Kind[]>([])
const discoverable = computed(() => kinds.value.filter(kind => kind.discover))

const entries = computed(() => {
  const term = keyword.value.trim().toLowerCase()
  if (!term) return rows.value
  return rows.value.filter(entry => [entry.name, entry.kindLabel, entry.path, entry.version].some(value => value?.toLowerCase().includes(term)))
})

// Updates run in the background; poll while one is in progress.
let timer: ReturnType<typeof setTimeout> | undefined
watch(rows, value => {
  clearTimeout(timer)
  if (value.some(entry => entry.progress)) timer = setTimeout(() => { void load() }, 1500)
})
onBeforeUnmount(() => clearTimeout(timer))

void query('installations.kinds').then(result => { kinds.value = Array.isArray(result) ? result as Kind[] : [] }).catch(() => {})

function checkText(entry: Entry) {
  const check = entry.lastCheck
  if (!check) return entry.updatable ? '尚未检查' : entry.source === 'none' ? '不检查更新' : ''
  const time = new Date(check.at).toLocaleString()
  if (check.error) return `检查失败：${check.error}（${time}）`
  if (check.available) return `可更新到 ${check.latest}（${time}）`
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
        <el-button v-for="kind in discoverable" :key="kind.kind" :loading="busy === `discover:${kind.kind}`" :disabled="!!busy" @click="discover(kind)">
          发现{{ kind.label }}
        </el-button>
      </div>
      <el-input v-if="rows.length" v-model="keyword" :prefix-icon="Search" clearable aria-label="筛选脚本程序" placeholder="搜索名称、类型或路径" />
    </header>
    <el-alert v-if="actionError || error" :title="actionError || error" type="error" :closable="false" class="management-error" />
    <ul v-if="entries.length" class="installation-list">
      <li v-for="entry in entries" :key="entry.id" class="installation-row">
        <div class="installation-lead">
          <span class="management-icon" aria-hidden="true"><FolderOpened /></span>
          <div class="installation-identification">
            <h3>{{ entry.name }}</h3>
            <p>{{ entry.kindLabel }}{{ entry.version ? ` · ${entry.version}` : '' }}{{ entry.scripts ? ` · ${entry.scripts} 个托管使用` : '' }}</p>
          </div>
        </div>
        <dl class="installation-facts">
          <dt>路径</dt>
          <dd class="installation-path">{{ entry.path }}</dd>
          <dt>更新</dt>
          <dd>
            <span v-if="entry.progress" class="installation-progress">{{ entry.progress }}</span>
            <template v-else>
              {{ entry.source === 'none' ? '不更新' : `${entry.sourceLabel} · ${entry.beforeRun ? '运行前更新' : '手动更新'}` }}
              <small :class="{ 'installation-available': entry.lastCheck?.available, 'installation-failed': entry.lastCheck?.error }">{{ checkText(entry) }}</small>
            </template>
          </dd>
        </dl>
        <ElSwitch class="installation-switch" :model-value="entry.enabled" :aria-label="`启用 ${entry.name}`" :disabled="!!busy"
          @change="value => typeof value === 'boolean' && toggle(entry, value)" />
        <div class="management-actions installation-actions">
          <template v-if="entry.updatable">
            <el-button size="small" :disabled="!!busy || !!entry.progress" :loading="busy === entry.id" @click="run(entry, 'installations.check')">检查更新</el-button>
            <el-button size="small" type="primary" plain :disabled="!!busy || !!entry.progress" @click="run(entry, 'installations.update')">更新</el-button>
          </template>
          <el-button v-for="item in entry.actions" :key="item.id" size="small" :disabled="!!busy || !!entry.progress" @click="providerAction(entry, item)">{{ item.label }}</el-button>
          <el-button tag="a" size="small" :href="`/installations/${encodeURIComponent(entry.id)}/edit`">编辑</el-button>
          <el-button size="small" type="danger" plain :disabled="!!busy || !!entry.progress" @click="removeError = ''; pendingRemoval = entry">删除</el-button>
        </div>
      </li>
    </ul>
    <p v-else-if="!error" class="management-empty">
      {{ loading ? '正在加载…' : keyword.trim() ? '没有符合条件的脚本程序。' : '尚未登记脚本程序。启用专项插件后，可以登记它对应的脚本程序。' }}
    </p>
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
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr) auto auto;
  align-items: center;
  gap: 16px;
  min-height: 76px;
  padding: 13px 18px;
  border-top: 1px solid var(--line);
}
.installation-lead { display: flex; align-items: center; gap: 11px; min-width: 0; }
.installation-identification, .installation-facts { min-width: 0; overflow-wrap: anywhere; }
.installation-identification h3 { margin: 0 0 4px; font-size: 14px; line-height: 1.4; }
.installation-identification p, .installation-facts dt, .installation-facts small { color: var(--muted); font-size: 12px; }
.installation-facts { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 10px; margin: 0; }
.installation-facts dd { margin: 0; font-size: 12px; }
.installation-facts small { display: block; }
.installation-path { font-family: 'Cascadia Mono', Consolas, monospace; }
.installation-progress { color: var(--el-color-primary); }
.installation-facts small.installation-available { color: var(--el-color-success); }
.installation-facts small.installation-failed { color: var(--el-color-danger); }
.installation-actions { flex-wrap: wrap; justify-content: flex-end; }
.installation-remove-error { margin-top: 12px; }
@media (max-width: 900px) {
  .installation-row { grid-template-columns: minmax(0, 1fr) auto; gap: 12px; padding: 13px; }
  .installation-facts { grid-column: 1 / -1; grid-row: 2; }
  .installation-actions { grid-column: 1 / -1; justify-content: flex-start; }
}
</style>
