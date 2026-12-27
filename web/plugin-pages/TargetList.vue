<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { Cellphone, Monitor, Search } from '@element-plus/icons-vue'
import { ElDialog, ElMessage, ElSwitch } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import 'element-plus/es/components/switch/style/css'
import { act, errorMessage } from '../api'
import EmulatorDiscovery from './EmulatorDiscovery.vue'
import EmulatorInstances from './EmulatorInstances.vue'
import { usePageList } from './usePageList'
import './management.css'

type TargetEntry = {
  id: string
  name: string
  enabled?: boolean
  target?: string
  kind?: string
  platform?: 'android' | 'pc' | 'cloud'
  launcher?: 'exe' | 'starward' | 'url'
  /** The game and server, when known. */
  identity?: string
  service?: string
  windowExecutable?: string
  desktopSession?: boolean
  address?: string
  driverLabel?: string
  managed?: boolean
  managesInstances?: boolean
  gameBiz?: string
  packageName?: string
  command?: string
  instanceIndex?: number
  version?: string
  versionAt?: number
}

const props = defineProps<{ section: 'emulators' | 'games'; refresh: number }>()
const emit = defineEmits<{ changed: [] }>()
const emulator = computed(() => props.section === 'emulators')
const name = computed(() => emulator.value ? '模拟器' : '游戏')
const listTitle = computed(() => `${name.value}配置列表`)
const { rows, loading, error, load } = usePageList<TargetEntry>(() => `${props.section}.list`, () => props.refresh)
const keyword = ref('')
const actionError = ref('')
const removeError = ref('')
const busy = ref('')
const pendingRemoval = shallowRef<TargetEntry>()
const managing = shallowRef<TargetEntry>()
const removalOpen = computed({
  get: () => !!pendingRemoval.value,
  set: open => { if (!open) pendingRemoval.value = undefined },
})

const entries = computed(() => {
  const term = keyword.value.trim().toLowerCase()
  if (!term) return rows.value
  return rows.value.filter(entry => [entry.name, entry.address, entry.command, entry.windowExecutable, entry.gameBiz, entry.packageName, entry.identity, entry.target]
    .some(value => value?.toLowerCase().includes(term)))
})

function mode(entry: TargetEntry) {
  if (emulator.value) {
    if (entry.driverLabel) return entry.driverLabel
    return '通用模拟器'
  }
  if (entry.platform === 'cloud') return '云游戏'
  if (entry.platform === 'pc') return `${entry.launcher === 'starward' ? 'Starward' : entry.launcher === 'url' ? '启动链接' : '桌面'}${entry.desktopSession ? ' · 桌面分身' : ''}`
  return '安卓'
}

function desktopIcon(entry: TargetEntry) {
  return !emulator.value && (entry.platform === 'pc' || entry.platform === 'cloud')
}

function primaryFact(entry: TargetEntry) {
  if (entry.managed) {
    return { label: entry.instanceIndex === undefined ? '管理程序' : `管理程序 · 实例 ${entry.instanceIndex}`, value: entry.command }
  }
  if (emulator.value) return { label: 'ADB 地址', value: entry.address || entry.target }
  if (entry.platform === 'cloud') return { label: '云游戏服务', value: entry.target }
  if (entry.platform === 'pc' && entry.launcher === 'starward') return { label: '游戏及区服', value: entry.target }
  if (entry.platform === 'pc' && entry.launcher === 'url') return { label: '启动链接', value: entry.target }
  if (entry.platform === 'pc') return { label: '启动程序', value: entry.command || entry.target }
  return entry.packageName ? { label: '应用包名', value: entry.packageName } : { label: '启动方式', value: '由脚本启动' }
}

function editHref(entry: TargetEntry) {
  return `/environment/${props.section}/${encodeURIComponent(entry.id)}/edit`
}

async function update(entry: TargetEntry, change: { value: boolean } | { confirmed: true }) {
  if (busy.value) return
  const removing = 'confirmed' in change
  const failure = removing ? removeError : actionError
  failure.value = ''
  busy.value = entry.id
  try {
    const result = await act(`${props.section}.${removing ? 'remove' : 'toggle'}`, { id: entry.id, ...change }) as { enabled: boolean } | null
    if (removing) {
      pendingRemoval.value = undefined
      ElMessage.success('配置已删除')
    } else {
      const enabled = result?.enabled ?? change.value
      rows.value = rows.value.map(row => row.id === entry.id ? { ...row, enabled } : row)
      ElMessage.success(enabled ? '配置已启用' : '配置已停用')
    }
    await load()
    emit('changed')
  } catch (cause) {
    failure.value = errorMessage(cause)
  } finally {
    busy.value = ''
  }
}

function requestRemoval(entry: TargetEntry) {
  removeError.value = ''
  pendingRemoval.value = entry
}

function versionText(entry: TargetEntry) {
  if (entry.version) return `版本 ${entry.version}`
  if (entry.platform === 'android' && entry.packageName) return '版本将在下次运行时读取'
  return ''
}

async function readVersion(entry: TargetEntry) {
  if (busy.value) return
  actionError.value = ''
  busy.value = `version:${entry.id}`
  try {
    const version = await act('games.read-version', { id: entry.id }) as string
    ElMessage.success(`${entry.name}：版本 ${version}`)
    await load()
  } catch (cause) {
    actionError.value = errorMessage(cause)
  } finally {
    busy.value = ''
  }
}

async function discovered() {
  await load()
  emit('changed')
}
</script>

<template>
  <section class="management-panel targets-panel" :aria-label="listTitle" :aria-busy="loading && !rows.length">
    <header class="management-heading">
      <div class="management-heading-actions">
        <h2>{{ listTitle }}</h2>
        <span class="management-count">{{ entries.length }} 项</span>
        <el-button tag="a" type="primary" :href="`/environment/${section}/new`">新建{{ name }}配置</el-button>
        <EmulatorDiscovery v-if="emulator" @changed="discovered" />
      </div>
      <el-input v-if="rows.length" v-model="keyword" :prefix-icon="Search" clearable :aria-label="`筛选${name}配置`"
        :placeholder="emulator ? '搜索名称或 ADB 地址' : '搜索名称或启动目标'" />
    </header>
    <el-alert v-if="actionError || error" :title="actionError || error" type="error" :closable="false" class="management-error" />
    <ul v-if="entries.length" class="target-list">
      <li v-for="entry in entries" :key="entry.id" class="target-row">
        <div class="target-lead">
          <span class="management-icon" aria-hidden="true"><component :is="desktopIcon(entry) ? Monitor : Cellphone" /></span>
          <div class="target-identification">
            <h3>{{ entry.name }}</h3>
            <p>{{ mode(entry) }}<template v-if="entry.identity"> · {{ entry.identity }}</template><template v-if="versionText(entry)"> · <span class="target-version">{{ versionText(entry) }}</span></template></p>
          </div>
        </div>
        <dl class="target-destination">
          <dt>{{ primaryFact(entry).label }}</dt>
          <dd>{{ primaryFact(entry).value || '未设置' }}</dd>
        </dl>
        <ElSwitch class="target-switch" :model-value="entry.enabled !== false" :aria-label="`启用 ${entry.name}`"
          :disabled="!!busy" :loading="busy === entry.id && !removalOpen"
          @change="value => typeof value === 'boolean' && update(entry, { value })" />
        <div class="management-actions target-actions">
          <el-button v-if="entry.managesInstances" size="small" @click="managing = entry">管理实例</el-button>
          <el-button v-if="entry.platform === 'android' && entry.packageName" size="small" :disabled="!!busy"
            :loading="busy === `version:${entry.id}`" @click="readVersion(entry)">读取版本</el-button>
          <el-button tag="a" size="small" :href="editHref(entry)">编辑</el-button>
          <el-button size="small" type="danger" plain :disabled="!!busy" @click="requestRemoval(entry)">删除</el-button>
        </div>
      </li>
    </ul>
    <p v-else-if="!error" class="management-empty">{{ loading ? '正在加载配置…' : keyword.trim() ? '没有符合条件的配置。' : `尚未添加${name}配置。` }}</p>
    <EmulatorInstances v-if="emulator" :profile="managing" @close="managing = undefined" />
    <el-dialog v-model="removalOpen" :title="`删除${name}配置`" width="min(420px, calc(100% - 32px))" append-to-body
      :show-close="!busy" :close-on-click-modal="!busy" :close-on-press-escape="!busy">
      <p>确定删除「{{ pendingRemoval?.name }}」配置吗？</p>
      <p>关联的托管与账号会解除绑定。历史记录和模拟器实例仍可使用。</p>
      <el-alert v-if="removeError" :title="removeError" type="error" :closable="false" class="target-remove-error" />
      <template #footer>
        <el-button :disabled="!!busy" @click="removalOpen = false">取消</el-button>
        <el-button type="danger" :loading="!!busy" @click="pendingRemoval && update(pendingRemoval, { confirmed: true })">删除</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.target-list { margin: 0; padding: 0; list-style-type: none; }
.target-row {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 16px;
  min-height: 76px;
  padding: 13px 18px;
  border-top: 1px solid var(--line);
}
.target-lead { display: flex; align-items: center; gap: 11px; min-width: 0; }
.target-identification, .target-destination { min-width: 0; overflow-wrap: anywhere; }
.target-identification h3 { margin: 0 0 4px; font-size: 14px; line-height: 1.4; }
.target-identification p, .target-destination dt { color: var(--muted); font-size: 12px; }
.target-destination { margin: 0; }
.target-destination dd { margin: 4px 0 0; font-family: 'Cascadia Mono', Consolas, monospace; font-size: 12px; }
.target-switch { justify-self: end; }
.target-version { font-variant-numeric: tabular-nums; }
.target-remove-error { margin-top: 12px; }
@media (max-width: 740px) {
  .target-row { grid-template-columns: minmax(0, 1fr) auto; gap: 12px; padding: 13px; }
  .target-destination { grid-column: 1 / -1; grid-row: 2; }
  .target-actions { grid-column: 1 / -1; }
}
</style>
