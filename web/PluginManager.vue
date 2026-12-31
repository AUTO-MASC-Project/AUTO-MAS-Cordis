<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { ArrowDown, ArrowRight, Box, Delete, EditPen, FolderAdd, FolderOpened, InfoFilled, MoreFilled, Plus, Refresh, RefreshLeft, Search, Setting, Upload } from '@element-plus/icons-vue'
import { ElDialog, ElMessage } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import { canonicalBuiltinPackageName, shortBuiltinPackageName } from '../server/builtin-sources'
import { act, errorMessage, query } from './api'
import type { PluginDetail, PluginSummary } from './api'
import PluginContextMenu from './PluginContextMenu.vue'
import EnvironmentPlan from './plugin-manager/EnvironmentPlan.vue'
import PluginDetailDialog from './plugin-manager/PluginDetailDialog.vue'
import PluginLoader from './plugin-manager/PluginLoader.vue'
import { groupTitles, packageName, pluginTitle, statusLabel, statusTone } from './plugin-manager/presentation'
import { confirmAction, promptName } from './plugin-manager/prompts'
import { runtimeName, useVersions, type VersionRow } from './plugin-manager/versions'

/** Installed plugins with their versions: switching on and off, details and updates. Settings live on the settings page. */
type Filter = 'all' | 'updates' | 'problems'
const groupChoicesKey = 'masc.plugin-groups-open'
/** 不常改动的分组默认收起；用户开合过的按用户的选择。 */
const collapsedByDefault = new Set(['core', 'storage'])

const props = defineProps<{ refresh: number; selectedPlugin?: string; compactTables: boolean }>()
const emit = defineEmits<{ changed: []; navigate: [href: string]; authChanged: [] }>()

const plugins = ref<PluginSummary[]>([])
const customGroups = ref<string[]>([])
const search = ref('')
const filter = ref<Filter>('all')
const groupChoices = reactive<Record<string, boolean>>(readGroupChoices())
const loading = ref(false)
const listError = ref('')
const actionError = ref('')
const activeId = ref('')
const layoutBusy = ref(false)
const version = ref(0)
const loaderOpen = ref(false)
const menu = ref<{ id?: string; anchor: { x: number; y: number }; origin: HTMLElement }>()
const moveTarget = ref<PluginSummary>()
const chosenGroup = ref('')
const plan = ref<InstanceType<typeof EnvironmentPlan>>()
const { rows, environment, available, checking, error: versionError, load: loadVersions, runtime, byPlugin, updates, unresolved, editable } = useVersions()

const busy = computed(() => !!activeId.value || layoutBusy.value)
const selected = computed(() => findPlugin(props.selectedPlugin))
const problems = computed(() => plugins.value.filter(plugin => statusTone(plugin) === 'error').length)
/** Installed packages whose plugin never got registered still need a way to be repaired or removed. */
const orphans = computed(() => {
  const known = new Set(plugins.value.map(plugin => plugin.id))
  return rows.value.filter(row => row.name !== runtimeName && !known.has(row.id))
})
const groupNames = computed(() => [...new Set([
  ...plugins.value.map(plugin => plugin.defaultGroup).filter((name): name is string => !!name), ...customGroups.value,
])])
const groups = computed(() => {
  const keyword = canonicalBuiltinPackageName(search.value.trim().toLocaleLowerCase())
  const grouped = new Map<string, PluginSummary[]>(groupNames.value.map(name => [name, []]))
  for (const plugin of plugins.value) {
    if (filter.value === 'updates' && !canUpdate(byPlugin.value.get(plugin.id))) continue
    if (filter.value === 'problems' && statusTone(plugin) !== 'error') continue
    if (keyword && ![canonicalBuiltinPackageName(packageName(plugin)), pluginTitle(plugin), plugin.name, plugin.group, plugin.description]
      .some(text => text?.toLocaleLowerCase().includes(keyword))) continue
    const name = plugin.group ?? ''
    grouped.set(name, [...grouped.get(name) ?? [], plugin])
  }
  const filtered = !!keyword || filter.value !== 'all'
  const ungrouped = grouped.get('')
  grouped.delete('')
  return [...grouped, ...ungrouped ? [['', ungrouped] as const] : []].filter(([, items]) => !filtered || items.length)
    .map(([name, items]) => ({ name, title: name ? groupTitles[name] ?? name : '其他', items,
      open: filtered || (groupChoices[name] ?? (!collapsedByDefault.has(name) || items.some(plugin => statusTone(plugin) === 'error'))) }))
})
const menuPlugin = computed(() => plugins.value.find(plugin => plugin.id === menu.value?.id))
const menuItems = computed(() => {
  const plugin = menuPlugin.value
  if (!plugin) return [
    { id: 'group', label: '新建分组', icon: FolderAdd, disabled: busy.value },
    ...environment.value?.previous ? [{ id: 'restore', label: '恢复上一套环境', icon: RefreshLeft, disabled: !editable.value }] : [],
  ]
  return [
    { id: 'details', label: '查看详情', icon: InfoFilled },
    // 停用的插件没有可重载的实例。
    ...plugin.enabled ? [{ id: 'reload', label: '重新加载', icon: Refresh, disabled: busy.value }] : [],
    { id: 'rename', label: '重命名', icon: EditPen, separator: true, disabled: busy.value },
    { id: 'move', label: '移至分组', icon: FolderOpened, disabled: busy.value },
    ...plugin.canUninstall ? [{ id: 'remove', label: '移除插件', icon: Delete, separator: true, danger: true, disabled: busy.value }] : [],
  ]
})

let request: AbortController | undefined
let disposed = false

const canUpdate = (row?: VersionRow) => !!row?.managed && !row.pinned && !!row.update

function findPlugin(identifier?: string) {
  if (!identifier) return undefined
  const canonical = canonicalBuiltinPackageName(identifier)
  return plugins.value.find(plugin => plugin.id === identifier || canonicalBuiltinPackageName(packageName(plugin)) === canonical ||
    shortBuiltinPackageName(packageName(plugin)) === identifier)
}

function readGroupChoices(): Record<string, boolean> {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(groupChoicesKey) ?? '{}')
    return saved && typeof saved === 'object' && !Array.isArray(saved)
      ? Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')) : {}
  } catch { return {} }
}

function toggleGroup(name: string, open: boolean) {
  groupChoices[name] = !open
  try { window.localStorage.setItem(groupChoicesKey, JSON.stringify(groupChoices)) }
  catch { /* Browsers can disable storage for a session. */ }
}

async function loadList() {
  request?.abort()
  const active = request = new AbortController()
  loading.value = true
  try {
    const [list, names] = await Promise.all([query('plugins.list', undefined, active.signal), query('plugins.groups', undefined, active.signal)])
    if (active.signal.aborted) return
    plugins.value = list as PluginSummary[]
    customGroups.value = names as string[]
    listError.value = ''
    version.value++
  } catch (cause) {
    if (!active.signal.aborted) listError.value = errorMessage(cause)
  } finally {
    if (request === active) loading.value = false
  }
}

function open(plugin: { id: string }) {
  actionError.value = ''
  emit('navigate', `/plugins?plugin=${encodeURIComponent(plugin.id)}`)
}

function close() {
  actionError.value = ''
  emit('navigate', '/plugins')
}

/** Runs one operation of a plugin. A refusal is explained in its details, where missing settings can be filled in. */
async function run(plugin: PluginSummary, action: 'toggle' | 'reload' | 'inspect', input: object, message?: string) {
  if (busy.value) return
  activeId.value = plugin.id
  actionError.value = ''
  try {
    await act(`plugins.${action}`, { id: plugin.id, ...input })
    if (disposed) return
    if (message) ElMessage.success(message)
    if (plugin.id === 'auth') emit('authChanged')
  } catch (cause) {
    if (disposed) return
    if (selected.value?.id !== plugin.id) open(plugin)
    actionError.value = errorMessage(cause)
  } finally {
    activeId.value = ''
  }
  await loadList()
  emit('changed')
}

function toggle(plugin: PluginSummary | PluginDetail) {
  void run(plugin, 'toggle', { enabled: !plugin.enabled }, plugin.enabled ? '插件已停用' : '插件已启用')
}

async function change(action: string, input: unknown, message?: string) {
  if (busy.value) return false
  layoutBusy.value = true
  try {
    await act(`plugins.${action}`, input)
    if (disposed) return false
    if (message) ElMessage.success(message)
    await loadList()
    emit('changed')
    return true
  } catch (cause) {
    if (!disposed) ElMessage.error(errorMessage(cause))
    return false
  } finally { layoutBusy.value = false }
}

function openMenu(event: MouseEvent, plugin?: PluginSummary) {
  event.preventDefault()
  const origin = event.currentTarget as HTMLElement
  const rect = origin.getBoundingClientRect()
  const pointer = event.type === 'contextmenu' && (event.clientX !== 0 || event.clientY !== 0)
  menu.value = { id: plugin?.id, origin, anchor: pointer ? { x: event.clientX, y: event.clientY } : { x: rect.left, y: rect.bottom + 4 } }
}

function closeMenu(restoreFocus = false) {
  const origin = menu.value?.origin
  menu.value = undefined
  if (restoreFocus) origin?.focus({ preventScroll: true })
}

async function menuAction(action: string) {
  const plugin = menuPlugin.value
  closeMenu(true)
  if (action === 'restore') return plan.value?.restore()
  if (action === 'group') {
    const name = await promptName('新建分组', '', 48)
    if (name !== undefined) await change('group-create', { name })
    return
  }
  if (!plugin) return
  if (action === 'details') open(plugin)
  else if (action === 'reload') await run(plugin, 'reload', {}, '插件已重新加载')
  else if (action === 'rename') {
    const name = await promptName('重命名插件', pluginTitle(plugin), 80, true, '输入新的显示名称。留空可恢复默认名称。')
    if (name !== undefined) await change('rename', { id: plugin.id, name })
  } else if (action === 'move') {
    chosenGroup.value = plugin.group ?? ''
    moveTarget.value = plugin
  } else if (await confirmAction(`确定移除「${pluginTitle(plugin)}」及其配置吗？`, '移除插件', '移除')) {
    if (await change('uninstall', { id: plugin.id }, '插件已移除') && selected.value?.id === plugin.id) close()
  }
}

async function move(reset = false) {
  const plugin = moveTarget.value
  if (plugin && await change('group-move', { id: plugin.id, group: reset ? undefined : chosenGroup.value || null })) moveTarget.value = undefined
}

function updateAll() {
  void plan.value?.preview(Object.fromEntries(updates.value.map(row => [row.name, 'latest'])))
}

async function togglePin(row: VersionRow) {
  layoutBusy.value = true
  try {
    await act('market.pin', { name: row.name, pinned: !row.pinned, confirmed: true })
    await loadVersions()
  } catch (cause) { ElMessage.error(errorMessage(cause)) }
  finally { layoutBusy.value = false }
}

watch(() => props.refresh, loadList)
// Other changes in the console do not touch the installed versions, so the registry is only asked when they may have changed.
watch(() => plugins.value.map(plugin => `${plugin.id}@${plugin.version}`).join(), (now, before) => { if (before) void loadVersions() })
onMounted(() => { void loadList(); void loadVersions() })
onUnmounted(() => { disposed = true; request?.abort() })
</script>

<template>
  <section class="plugin-manager" aria-label="插件管理">
    <EnvironmentPlan ref="plan" @applied="loadVersions(); emit('changed')" />
    <div class="plugin-toolbar" data-mas-surface="panel">
      <el-input v-model="search" :prefix-icon="Search" clearable placeholder="搜索插件" aria-label="搜索插件" />
      <el-select v-model="filter" class="plugin-filter" aria-label="筛选插件">
        <el-option value="all" :label="`全部（${plugins.length}）`" />
        <el-option v-if="available" value="updates" :label="`可更新（${updates.filter(row => row.name !== runtimeName).length}）`" />
        <el-option value="problems" :label="`异常（${problems}）`" />
      </el-select>
      <div class="plugin-toolbar-actions">
        <el-button v-if="available && updates.length" type="primary" :icon="Upload" :disabled="!editable || busy" @click="updateAll">全部更新（{{ updates.length }}）</el-button>
        <el-button v-if="available && environment?.managed" :icon="Refresh" :loading="checking" @click="loadVersions(true)">检查更新</el-button>
        <el-button :icon="Plus" :disabled="busy" @click="loaderOpen = true">加载插件</el-button>
        <el-button :icon="MoreFilled" aria-label="更多操作" title="更多操作" aria-haspopup="menu" @click="openMenu($event)" />
      </div>
    </div>

    <el-alert v-if="listError || versionError" type="error" :title="listError || versionError" :closable="false" show-icon />
    <el-alert v-if="environment?.failed" type="warning" title="上一次更新后的环境启动失败，当前仍在原环境中运行。请检查启动日志。" :closable="false" show-icon />
    <el-alert v-if="environment?.pending" type="info" title="新环境已准备好，Runtime 会在空闲时重启并切换。" :closable="false" show-icon />
    <el-alert v-if="unresolved" type="warning" :title="`有 ${unresolved} 个软件包无法确认推荐版本，「全部更新」不包含它们。`" :closable="false" show-icon />

    <section v-if="environment" class="plugin-card" data-mas-surface="panel" aria-label="Runtime">
      <div class="plugin-row">
        <span class="plugin-row-name"><strong>Runtime</strong><small>{{ environment.managed ? runtimeName : '当前环境不受管理，请在所属 npm 或源码项目中更新' }}</small></span>
        <span class="plugin-row-version">
          <span>{{ environment.version }}</span>
          <el-tag v-if="canUpdate(runtime)" size="small">→ {{ runtime!.update }}</el-tag>
          <el-tag v-else-if="runtime?.pinned" size="small" type="info">已锁定</el-tag>
        </span>
        <span class="plugin-row-actions">
          <el-button v-if="canUpdate(runtime)" size="small" type="primary" plain :disabled="!editable || busy" @click="plan?.preview({ [runtimeName]: 'latest' })">更新</el-button>
          <el-button v-if="runtime?.canPin" size="small" :disabled="!editable || busy" @click="togglePin(runtime)">{{ runtime.pinned ? '解锁版本' : '锁定版本' }}</el-button>
        </span>
      </div>
    </section>

    <p v-if="loading && !plugins.length" class="plugin-empty" role="status"><span class="loading-spinner" />正在加载插件…</p>
    <p v-else-if="!groups.length && !listError" class="plugin-empty">{{ search || filter !== 'all' ? '没有匹配的插件。' : '还没有安装插件。' }}</p>
    <section v-for="group in groups" :key="group.name" class="plugin-card" data-mas-surface="panel" :aria-label="group.title">
      <button type="button" class="plugin-group-toggle" :aria-expanded="group.open" @click="toggleGroup(group.name, group.open)">
        <ArrowDown v-if="group.open" aria-hidden="true" /><ArrowRight v-else aria-hidden="true" />
        <strong>{{ group.title }}</strong><small>{{ group.items.length }}</small>
      </button>
      <ul v-if="group.open">
        <li v-for="plugin in group.items" :key="plugin.id" class="plugin-row" @contextmenu="openMenu($event, plugin)">
          <button type="button" class="plugin-row-name" :aria-label="`${pluginTitle(plugin)}，查看详情`" @click="open(plugin)">
            <strong>{{ pluginTitle(plugin) }}</strong>
            <small :title="packageName(plugin)">{{ plugin.description || packageName(plugin) }}</small>
          </button>
          <span class="plugin-row-version">
            <span v-if="plugin.version">{{ plugin.version }}</span>
            <el-tag v-if="canUpdate(byPlugin.get(plugin.id))" size="small">→ {{ byPlugin.get(plugin.id)!.update }}</el-tag>
            <el-tag v-else-if="byPlugin.get(plugin.id)?.pinned" size="small" type="info">已锁定</el-tag>
            <el-tag v-else-if="byPlugin.get(plugin.id)?.source" size="small" type="info">本地源码</el-tag>
          </span>
          <span v-if="plugin.enabled && statusTone(plugin) !== 'active' || statusTone(plugin) === 'error'" class="plugin-state" :data-tone="statusTone(plugin)">
            <i aria-hidden="true" />{{ statusLabel(plugin) }}
          </span>
          <span class="plugin-row-actions">
            <el-button v-if="canUpdate(byPlugin.get(plugin.id))" size="small" type="primary" plain :disabled="!editable || busy"
              @click="plan?.preview({ [packageName(plugin)]: 'latest' })">更新</el-button>
            <el-button v-if="plugin.settingsHref" text circle :icon="Setting" :aria-label="`${pluginTitle(plugin)}设置`" title="设置" @click="emit('navigate', plugin.settingsHref)" />
            <el-button text circle :icon="MoreFilled" aria-haspopup="menu" :aria-label="`${pluginTitle(plugin)}更多操作`" title="更多操作" @click="openMenu($event, plugin)" />
            <el-switch :model-value="plugin.enabled" :loading="activeId === plugin.id" :disabled="busy || plugin.required"
              :aria-label="`启用${pluginTitle(plugin)}`" :title="plugin.required ? '必需插件，不能停用' : undefined" @change="toggle(plugin)" />
          </span>
        </li>
      </ul>
    </section>
    <section v-if="orphans.length && filter === 'all' && !search" class="plugin-card" data-mas-surface="panel" aria-label="未能载入">
      <h2><Box aria-hidden="true" />未能载入</h2>
      <ul>
        <li v-for="row in orphans" :key="row.name" class="plugin-row">
          <span class="plugin-row-name"><strong>{{ row.title }}</strong><small>已安装，但没有载入为插件。可以更新或卸载。</small></span>
          <span class="plugin-row-version">{{ row.version }}</span>
          <span class="plugin-row-actions">
            <el-button v-if="canUpdate(row)" size="small" type="primary" plain :disabled="!editable || busy" @click="plan?.preview({ [row.name]: 'latest' })">更新</el-button>
            <el-button v-if="row.canUninstall && !row.pinned" size="small" type="danger" plain :disabled="!editable || busy" @click="plan?.preview({ [row.name]: null })">卸载</el-button>
          </span>
        </li>
      </ul>
    </section>

    <PluginDetailDialog v-if="selected" :id="selected.id" :key="selected.id" :refresh="version" :busy="busy" :compact-tables="compactTables"
      :action-error="actionError" :row="byPlugin.get(selected.id)" :versions-editable="editable && !busy"
      @close="close" @navigate="emit('navigate', $event)" @toggle="toggle" @inspect="run(selected, 'inspect', {})" @pin="togglePin"
      @preview="plan?.preview($event)" @changed="loadList(); emit('changed')" @auth-changed="emit('authChanged')" />
    <PluginContextMenu v-if="menu" :anchor="menu.anchor" :items="menuItems" @close="closeMenu" @action="menuAction" />
    <PluginLoader v-model="loaderOpen" @loaded="loadList(); emit('changed'); open({ id: $event })" @changed="loadList(); emit('changed')" />
    <ElDialog :model-value="!!moveTarget" title="移至分组" width="min(400px, calc(100% - 32px))" append-to-body
      @update:model-value="value => { if (!value) moveTarget = undefined }">
      <el-select v-model="chosenGroup" aria-label="目标分组" :empty-values="[null, undefined]" style="width: 100%">
        <el-option value="" label="其他（不分组）" />
        <el-option v-for="name in groupNames" :key="name" :value="name" :label="groupTitles[name] ?? name" />
      </el-select>
      <template #footer>
        <el-button v-if="moveTarget?.groupOverridden" :disabled="layoutBusy" @click="move(true)">恢复默认分组</el-button>
        <el-button type="primary" :loading="layoutBusy" @click="move()">移动</el-button>
      </template>
    </ElDialog>
  </section>
</template>

<style scoped>
.plugin-manager { container-type: inline-size; display: grid; gap: 14px; min-width: 0; }
.plugin-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 12px 16px; border: 1px solid var(--line); border-radius: 13px; background: var(--mas-surface); }
.plugin-toolbar > .el-input { flex: 1 1 200px; width: auto; }
.plugin-filter { flex: 0 1 150px; }
.plugin-toolbar-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-left: auto; }
.plugin-toolbar-actions .el-button, .plugin-row-actions .el-button { margin-left: 0; }
.plugin-card { min-width: 0; overflow: hidden; border: 1px solid var(--line); border-radius: 13px; background: var(--mas-surface); }
.plugin-card h2, .plugin-group-toggle { display: flex; width: 100%; align-items: center; gap: 8px; margin: 0; padding: 12px 16px; font-size: 14px; }
.plugin-card h2 svg, .plugin-group-toggle svg { width: 14px; height: 14px; color: var(--mas-muted); }
.plugin-group-toggle { border: 0; background: none; color: var(--mas-text); font-family: inherit; text-align: left; cursor: pointer; }
.plugin-group-toggle:hover, .plugin-group-toggle:focus-visible { background: var(--mas-hover); }
.plugin-group-toggle small, .plugin-row-name small { color: var(--mas-muted); font-size: 12px; }
.plugin-card ul { margin: 0; padding: 0; list-style: none; }
.plugin-row { display: flex; align-items: center; gap: 8px 16px; min-height: 56px; padding: 8px 16px; }
li.plugin-row { border-top: 1px solid var(--mas-border); }
.plugin-row-name { display: grid; flex: 1 1 0; gap: 2px; min-width: 0; padding: 0; border: 0; background: none; color: var(--mas-text); font: inherit; text-align: left; }
.plugin-row-name strong { font-size: 14px; font-weight: 600; overflow-wrap: anywhere; }
.plugin-row-name small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
button.plugin-row-name { cursor: pointer; }
button.plugin-row-name:hover strong, button.plugin-row-name:focus-visible strong { color: var(--mas-primary); }
.plugin-row-version { display: flex; flex: none; align-items: center; gap: 8px; color: var(--mas-muted); font-size: 12px; }
.plugin-row-actions { display: flex; flex: none; align-items: center; justify-content: flex-end; gap: 6px; min-width: 124px; }
.plugin-row-actions .el-switch { margin-left: 6px; }
.plugin-empty { display: flex; align-items: center; justify-content: center; gap: 8px; margin: 0; padding: 40px 16px; color: var(--mas-muted); font-size: 13px; }
@container (min-width: 1000px) {
  .plugin-card ul { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .plugin-card li.plugin-row:nth-child(even) { border-left: 1px solid var(--mas-border); }
}
@container (max-width: 640px) {
  .plugin-row { flex-wrap: wrap; }
  .plugin-row-name { flex-basis: 100%; }
  .plugin-row-name small { white-space: normal; }
  .plugin-row-actions { margin-left: auto; }
  .plugin-toolbar-actions { margin-left: 0; }
}
</style>
