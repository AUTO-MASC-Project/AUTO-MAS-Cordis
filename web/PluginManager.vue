<script setup lang="ts">
import { ArrowDown, ArrowLeft, ArrowRight, Box, CopyDocument, Delete, EditPen, FolderOpened, FolderAdd, List, Plus, Refresh, Search, SwitchButton } from '@element-plus/icons-vue'
import { ElDialog, ElMessage, ElMessageBox } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import 'element-plus/es/components/message-box/style/css'
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { canonicalBuiltinPackageName, shortBuiltinPackageName } from '../server/builtin-sources'
import { act, ApiError, errorMessage, query } from './api'
import type { PluginConfigProfile, PluginDetail, PluginSummary } from './api'
import { internalHref } from './navigation'
import PathPicker from './PathPicker.vue'
import SchemaEditor from './SchemaEditor.vue'
import PluginContextMenu from './PluginContextMenu.vue'
import PluginLevels from './PluginLevels.vue'
import WidgetSection from './WidgetSection.vue'
import type { AppearanceSnapshot, ThemePreference, ThemePreview } from './theme'

interface Draft {
  value: unknown
  baseline?: string
  profileId?: string
  valid: boolean
}

type PluginOperation = 'save' | 'toggle' | 'inspect' | 'reload'
type LoadOption = {
  kind: 'installed' | 'workspace' | 'development'
  id: string
  label: string
  packageName?: string
  enabled?: boolean
  available?: boolean
}

const collapsedGroupsKey = 'masc.plugin-collapsed-groups'
const loadSourceLabels = { installed: '已安装', workspace: '源码工作区', development: '开发目录' }
const moduleExtensions = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts']

const props = defineProps<{ refresh: number; selectedPlugin?: string; compactTables: boolean; appearancePreference?: ThemePreference }>()
const emit = defineEmits<{
  changed: []
  navigate: [href: string]
  authChanged: []
  themePreview: [preview?: ThemePreview]
  themeSaved: [snapshot: AppearanceSnapshot]
}>()

const plugins = ref<PluginSummary[]>([])
const customGroups = ref<string[]>([])
const preferenceActionsAvailable = ref(false)
const selectedId = ref('')
const detail = ref<PluginDetail>()
const drafts = reactive(new Map<string, Draft>())
const search = ref('')
const collapsed = reactive(new Set(readCollapsedGroups()))
const searchCollapsed = reactive(new Set<string>())
const mobileDetail = ref(false)
const listHeading = ref<HTMLElement>()
const detailHeading = ref<HTMLElement>()

const listLoading = ref(false)
const listError = ref('')
const detailLoading = ref(false)
const detailError = ref('')
const actionError = ref('')
const operation = ref<{ id: string; kind: PluginOperation }>()
const contextMenu = ref<{ id: string; anchor: { x: number; y: number }; origin: HTMLElement }>()
const draggingId = ref<string>()
const dropTarget = ref<string | null>()
const layoutBusy = ref(false)
const profilesOpen = ref(false)
const moveTarget = ref<PluginSummary>()
const chosenGroup = ref('')
const loader = reactive({
  open: false, manual: false, search: '', options: [] as LoadOption[], selected: '',
  trusted: false, name: '', path: '', reading: false, busy: false, error: '', lookupError: '', legacy: false,
})
const selectedLoadOption = computed(() => loader.options.find(option => loadKey(option) === loader.selected))
const filteredLoadOptions = computed(() => {
  const keyword = loader.search.trim().toLocaleLowerCase()
  return loader.options.filter(option => !keyword || [option.label, option.packageName, loadSourceLabels[option.kind]]
    .some(text => text?.toLocaleLowerCase().includes(keyword)))
})
const needsLoadTrust = computed(() => loader.manual || !!selectedLoadOption.value && selectedLoadOption.value.kind !== 'installed')
const manualLoadName = computed(() => loader.name.trim() || loader.path.trim().split(/[/\\]/u).at(-1)?.replace(/\.[^.]+$/u, '') || '')
const canLoad = computed(() => {
  if (loader.reading || loader.busy || needsLoadTrust.value && !loader.trusted) return false
  if (loader.manual) return !!manualLoadName.value && !!loader.path.trim()
  const option = selectedLoadOption.value
  return !!option && (option.available !== false || option.enabled)
})
const activeOperation = computed(() => {
  const active = operation.value
  return active?.id === selectedId.value ? active.kind : undefined
})

const filterText = computed(() => canonicalBuiltinPackageName(search.value.trim().toLocaleLowerCase()))
const groupNames = computed(() => [...new Set([
  ...plugins.value.map(plugin => plugin.defaultGroup ?? (!preferenceActionsAvailable.value ? plugin.group : undefined))
    .filter((name): name is string => !!name),
  ...customGroups.value,
])])
const groups = computed(() => {
  const grouped = new Map(groupNames.value.map(name => [name, [] as PluginSummary[]]))
  const ungrouped: PluginSummary[] = []
  for (const plugin of plugins.value) {
    const group = plugin.group
    if (filterText.value && ![canonicalBuiltinPackageName(packageName(plugin)), displayName(plugin), plugin.name, group, plugin.description]
      .some(text => text?.toLocaleLowerCase().includes(filterText.value))) continue
    if (!group) {
      ungrouped.push(plugin)
      continue
    }
    if (!grouped.has(group)) grouped.set(group, [])
    grouped.get(group)!.push(plugin)
  }
  const sections: { name?: string; items: PluginSummary[] }[] = [...grouped]
    .filter(([, items]) => !filterText.value || items.length).map(([name, items]) => ({ name, items }))
  if (ungrouped.length) sections.push({ items: ungrouped })
  if (filterText.value && draggingId.value) {
    for (const [name, items] of grouped) if (!items.length) sections.push({ name, items })
  }
  return sections
})
const currentDraft = computed(() => drafts.get(selectedId.value))
const dirty = computed(() => hasChanges(currentDraft.value))
const relatedPage = computed(() => detail.value?.href ? internalHref(detail.value.href) : undefined)
const activeProfileName = computed(() => detail.value?.profiles?.items.find(profile => profile.id === detail.value?.profiles?.active)?.name)
const contextPlugin = computed(() => plugins.value.find(plugin => plugin.id === contextMenu.value?.id))
const contextActions = computed(() => {
  const plugin = contextPlugin.value
  if (!plugin) return []
  const busy = !!operation.value || layoutBusy.value
  const preferencesDisabled = busy || !preferenceActionsAvailable.value
  return [
    { id: 'toggle', label: plugin.enabled ? '停用插件' : '启用插件', icon: SwitchButton,
      disabled: busy || plugin.required || !plugin.enabled && detail.value?.id === plugin.id && detail.value.credentialConfigured === false },
    // 停用的插件没有可重载的实例。
    ...plugin.enabled ? [{ id: 'reload', label: '重载配置', icon: Refresh, disabled: preferencesDisabled }] : [],
    { id: 'rename', label: '重命名', icon: EditPen, separator: true, disabled: preferencesDisabled },
    { id: 'uninstall', label: '移除插件', icon: Delete, disabled: busy || !plugin.canUninstall, danger: true },
    { id: 'clone', label: '克隆配置', icon: CopyDocument, separator: true, disabled: preferencesDisabled || !plugin.canManageProfiles },
    { id: 'profiles', label: '管理多份配置', icon: List, disabled: preferencesDisabled || !plugin.canManageProfiles },
    { id: 'move', label: '移至分组', icon: FolderOpened, separator: true, disabled: preferencesDisabled },
  ]
})

let listRequest: AbortController | undefined
let detailRequest: AbortController | undefined
let loadRequest: AbortController | undefined
let disposed = false

function packageName(plugin: PluginSummary) {
  return plugin.packageName || plugin.id
}

function displayName(plugin: PluginSummary) {
  return plugin.label || shortBuiltinPackageName(packageName(plugin))
}

function findPlugin(identifier?: string) {
  if (!identifier) return undefined
  const canonical = canonicalBuiltinPackageName(identifier)
  return plugins.value.find(plugin => plugin.id === identifier || canonicalBuiltinPackageName(packageName(plugin)) === canonical ||
    shortBuiltinPackageName(packageName(plugin)) === identifier || plugin.label === identifier)
}

function statusLabel(plugin: PluginSummary) {
  return plugin.status || (plugin.enabled ? '已启用' : '已停用')
}

function statusTone(plugin: PluginSummary) {
  const status = statusLabel(plugin)
  if (/失败|错误|不可读|fail|error/i.test(status)) return 'error'
  if (/等待|启动中|wait|pending|starting/i.test(status)) return 'pending'
  if (/停用|禁用|未启用|未加载|disabled|inactive|unloaded/i.test(status)) return 'disabled'
  return plugin.enabled ? 'active' : 'disabled'
}

function setDraft(value: unknown) {
  if (currentDraft.value && detail.value?.id === selectedId.value && detail.value.editable !== false) currentDraft.value.value = value
}

function setValidity(valid: boolean) {
  if (currentDraft.value && detail.value?.id === selectedId.value) currentDraft.value.valid = valid
}

function hasChanges(draft?: Draft) {
  return !!draft && JSON.stringify(draft.value) !== draft.baseline
}

function readCollapsedGroups(): string[] {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(collapsedGroupsKey) ?? '[]')
    return Array.isArray(saved) ? saved.filter((name): name is string => typeof name === 'string') : []
  } catch {
    return []
  }
}

function collapsedGroups() {
  return filterText.value ? searchCollapsed : collapsed
}

function toggleGroup(name: string) {
  const targets = collapsedGroups()
  if (targets.has(name)) targets.delete(name)
  else targets.add(name)
}

function groupId(name: string) {
  return `plugin-group-${encodeURIComponent(name)}`
}

function setSelection(id: string) {
  if (id === selectedId.value) return
  selectedId.value = id
  detail.value = undefined
  detailError.value = ''
  actionError.value = ''
  void loadDetail()
}

function focusDetail() {
  void nextTick(() => {
    detailHeading.value?.focus({ preventScroll: true })
    detailHeading.value?.scrollIntoView({ block: 'nearest' })
  })
}

function selectPlugin(id: string, navigate = false) {
  setSelection(id)
  mobileDetail.value = true
  if (navigate) emit('navigate', `/plugins?plugin=${encodeURIComponent(id)}`)
  if (window.matchMedia('(max-width: 920px)').matches && detail.value) focusDetail()
}

function showList(navigate = false) {
  mobileDetail.value = false
  if (navigate) emit('navigate', '/plugins')
  void nextTick(() => {
    listHeading.value?.focus({ preventScroll: true })
    listHeading.value?.scrollIntoView({ block: 'nearest' })
  })
}

async function loadList() {
  listRequest?.abort()
  const request = new AbortController()
  listRequest = request
  listLoading.value = true
  listError.value = ''
  try {
    const [response, names] = await Promise.all([
      query('plugins.list', undefined, request.signal),
      query('plugins.groups', undefined, request.signal).catch(error => {
        if (error instanceof ApiError && error.status === 404) return undefined
        throw error
      }),
    ])
    if (request.signal.aborted) return
    if (!Array.isArray(response)) throw new Error('服务器返回了无效的插件列表。')
    plugins.value = response as PluginSummary[]
    preferenceActionsAvailable.value = Array.isArray(names)
    customGroups.value = Array.isArray(names) ? names as string[] : []
    const selected = findPlugin(props.selectedPlugin)
    if (selected) {
      selectPlugin(selected.id)
      return
    }
    if (!plugins.value.some(plugin => plugin.id === selectedId.value)) {
      const first = plugins.value.find(plugin => plugin.configurable) ?? plugins.value[0]
      setSelection(first?.id ?? '')
    }
  } catch (error) {
    if (!request.signal.aborted) {
      listError.value = error instanceof Error && error.name !== 'TypeError' ? error.message : errorMessage(error)
    }
  } finally {
    if (listRequest === request) {
      listRequest = undefined
      listLoading.value = false
    }
  }
}

async function loadDetail() {
  detailRequest?.abort()
  const id = selectedId.value
  if (!id) {
    detailLoading.value = false
    return
  }
  const request = new AbortController()
  detailRequest = request
  detailLoading.value = true
  detailError.value = ''
  try {
    const response = await query('plugins.detail', { id }, request.signal) as PluginDetail
    if (request.signal.aborted) return
    const firstLoad = !detail.value
    detail.value = response
    const previous = drafts.get(id)
    const profileId = response.profiles?.active
    if (response.configurable && (profileId !== previous?.profileId || previous?.valid !== false && !hasChanges(previous))) {
      const baseline = JSON.stringify(response.config)
      drafts.set(id, { baseline, profileId, valid: true, value: baseline === undefined ? undefined : JSON.parse(baseline) })
    }
    if (firstLoad && mobileDetail.value && window.matchMedia('(max-width: 920px)').matches) focusDetail()
  } catch (error) {
    if (!request.signal.aborted) detailError.value = errorMessage(error)
  } finally {
    if (detailRequest === request) {
      detailRequest = undefined
      detailLoading.value = false
    }
  }
}

function reload() {
  void loadList()
  if (selectedId.value) void loadDetail()
}

function loadKey(option: Pick<LoadOption, 'kind' | 'id'>) {
  return `${option.kind}:${option.id}`
}

function loadStatus(option: LoadOption) {
  if (option.enabled) return '已启用'
  if (option.available === false) return '不可用'
  return option.kind === 'installed' ? '未启用' : '待加载'
}

function loadError(error: unknown) {
  return error instanceof Error && error.name !== 'TypeError' ? error.message : errorMessage(error)
}

async function loadPluginOptions() {
  loadRequest?.abort()
  const request = new AbortController()
  loadRequest = request
  loader.reading = true
  loader.lookupError = ''
  try {
    const response = await query('plugins.load-options', undefined, request.signal)
    if (request.signal.aborted) return
    if (!Array.isArray(response)) throw new Error('服务器返回了无效的加载列表。')
    loader.options = response
    loader.legacy = false
  } catch (error) {
    if (request.signal.aborted) return
    if (error instanceof ApiError && error.status === 404) {
      loader.legacy = true
      loader.options = plugins.value.map(plugin => ({
        kind: 'installed', id: plugin.id, label: displayName(plugin), packageName: packageName(plugin),
        enabled: plugin.enabled, available: plugin.enabled || !plugin.required,
      }))
    } else loader.lookupError = loadError(error)
  } finally {
    if (loadRequest === request) {
      loadRequest = undefined
      loader.reading = false
    }
  }
}

function openPluginLoader() {
  Object.assign(loader, { open: true, manual: false, search: '', options: [], selected: '', trusted: false, name: '', path: '', error: '', legacy: false })
  void loadPluginOptions()
}

function chooseLoadOption(option: LoadOption) {
  const key = loadKey(option)
  if (loader.selected === key) return
  loader.selected = key
  loader.trusted = false
  loader.error = ''
}

function showManualLoad(manual: boolean) {
  loader.manual = manual
  loader.trusted = false
  loader.error = ''
}

function chooseManualPath(path: string) {
  loader.path = path
  loader.trusted = false
}

function openLoadedPlugin(id: string) {
  loader.open = false
  search.value = ''
  selectPlugin(id, true)
}

async function loadPlugin() {
  if (!canLoad.value) return
  const option = loader.manual ? undefined : selectedLoadOption.value
  if (option?.enabled) {
    openLoadedPlugin(option.id)
    return
  }
  loader.busy = true
  loader.error = ''
  let installedId: string | undefined
  try {
    if (loader.manual) {
      const registered = await act('plugins.install', { name: manualLoadName.value, source: loader.path.trim(), trusted: true }) as { id?: unknown }
      if (typeof registered?.id !== 'string') throw new Error('服务器未返回登记的插件。')
      installedId = registered.id
    }
    const target = installedId ? { kind: 'installed', id: installedId } as const : option
    if (!target) return
    const { kind, id } = target
    const result = await (loader.legacy ? act('plugins.toggle', { id, enabled: true })
      : act('plugins.load', { kind, id, ...(kind !== 'installed' && { trusted: true }) })) as { id?: unknown; enabled?: boolean }
    if (typeof result?.id !== 'string' || result.enabled !== true) throw new Error('服务器未确认插件已启用。')
    if (disposed) return
    openLoadedPlugin(result.id)
    ElMessage.success('插件已启用')
    if (result.id === 'auth') emit('authChanged')
    reload()
    emit('changed')
  } catch (error) {
    if (disposed) return
    if (installedId || option && option.kind !== 'installed') {
      showManualLoad(false)
      if (installedId) loader.search = ''
      await loadList()
      await loadPluginOptions()
      loader.selected = installedId ? loadKey({ kind: 'installed', id: installedId }) : ''
      emit('changed')
    }
    loader.error = loadError(error)
  } finally {
    loader.busy = false
  }
}

async function changePlugin(kind: PluginOperation, plugin: PluginSummary | undefined = detail.value) {
  if (!plugin || operation.value || layoutBusy.value) return
  const id = plugin.id
  const target = detail.value?.id === id ? detail.value : undefined
  if (kind === 'toggle' && (plugin.required || !plugin.enabled && target?.credentialConfigured === false)) return
  const draft = drafts.get(id)
  const save = kind === 'save' || kind === 'reload' && hasChanges(draft)
  if (save && (!draft?.valid || target?.editable === false || !hasChanges(draft))) {
    if (kind === 'reload') ElMessage.error('请先修正当前配置。')
    return
  }
  const input = save ? { id, config: draft?.value ?? null, profileId: draft?.profileId }
    : kind === 'toggle' ? { id, enabled: !plugin.enabled } : { id }
  operation.value = { id, kind }
  actionError.value = ''
  try {
    const result = await act(`plugins.${save ? 'save' : kind}`, input)
    if (disposed) return
    if (save && draft) {
      const saved = JSON.stringify(result)
      draft.baseline = saved
      draft.value = saved === undefined ? undefined : JSON.parse(saved)
    }
    if (kind !== 'inspect') ElMessage.success(kind === 'reload' ? '插件配置已重载'
      : kind === 'save' ? '插件配置已保存' : plugin.enabled ? '插件已停用' : '插件已启用')
    if (id === 'auth') emit('authChanged')
    reload()
    emit('changed')
  } catch (error) {
    if (!disposed) {
      if (selectedId.value === id && kind !== 'reload') actionError.value = errorMessage(error)
      else ElMessage.error(errorMessage(error))
    }
  } finally {
    operation.value = undefined
  }
}

async function updatePreferences(action: string, input: unknown, message?: string) {
  if (layoutBusy.value || operation.value) return false
  layoutBusy.value = true
  try {
    await act(`plugins.${action}`, input)
    if (disposed) return false
    if (message) ElMessage.success(message)
    await Promise.all([loadList(), loadDetail()])
    emit('changed')
    return true
  } catch (error) {
    if (!disposed) ElMessage.error(errorMessage(error))
    return false
  } finally { layoutBusy.value = false }
}

async function promptName(title: string, value = '', limit = 80, optional = false, message = '输入名称') {
  try {
    const result = await ElMessageBox.prompt(message, title, {
      inputValue: value, confirmButtonText: '确定', cancelButtonText: '取消',
      inputValidator: (input: string) => {
        if (!optional && !input.trim()) return '请输入名称'
        if (input.trim().length > limit) return `名称最多 ${limit} 个字符`
        return true
      },
    })
    return result.value.trim()
  } catch { return undefined }
}

async function confirmAction(message: string, title: string, confirmButtonText = '确定') {
  try {
    await ElMessageBox.confirm(message, title, { type: 'warning', confirmButtonText, cancelButtonText: '取消' })
    return true
  } catch { return false }
}

async function createGroup() {
  const name = await promptName('新建分组', '', 48)
  if (name === undefined) return
  const saved = await updatePreferences('group-create', { name })
  if (saved) search.value = ''
}

function openContextMenu(event: MouseEvent | KeyboardEvent, plugin: PluginSummary) {
  if (event instanceof KeyboardEvent && event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
  const origin = event.currentTarget
  if (!(origin instanceof HTMLElement)) return
  event.preventDefault()
  const rect = origin.getBoundingClientRect()
  const anchor = event instanceof MouseEvent && (event.clientX !== 0 || event.clientY !== 0)
    ? { x: event.clientX, y: event.clientY } : { x: rect.left + 8, y: rect.bottom }
  contextMenu.value = { id: plugin.id, anchor, origin }
}

function closeContextMenu(restoreFocus = false) {
  const origin = contextMenu.value?.origin
  contextMenu.value = undefined
  if (restoreFocus) origin?.focus({ preventScroll: true })
}

async function contextAction(action: string) {
  const plugin = contextPlugin.value
  if (!plugin || contextActions.value.find(item => item.id === action)?.disabled) return
  closeContextMenu(true)
  const { id } = plugin
  switch (action) {
    case 'toggle':
    case 'reload':
      await changePlugin(action, plugin)
      break
    case 'rename': {
      const name = await promptName('重命名插件', displayName(plugin), 80, true, '输入新的显示名称。留空可恢复默认名称。')
      if (name !== undefined) await updatePreferences('rename', { id, name })
      break
    }
    case 'uninstall':
      if (await confirmAction(`确定移除「${displayName(plugin)}」及其配置吗？`, '移除插件', '移除')) {
        if (await updatePreferences('uninstall', { id }, '插件已移除') && props.selectedPlugin === id) emit('navigate', '/plugins')
      }
      break
    case 'clone':
      selectPlugin(id, true)
      await loadDetail()
      if (detail.value?.id === id) await cloneProfile()
      break
    case 'profiles':
      selectPlugin(id, true)
      profilesOpen.value = true
      break
    case 'move':
      chosenGroup.value = plugin.group ?? ''
      moveTarget.value = plugin
      break
  }
}

async function movePlugin(plugin: PluginSummary, group?: string | null) {
  if (group !== undefined && plugin.group === (group ?? undefined)) return true
  if (group) collapsedGroups().delete(group)
  return updatePreferences('group-move', { id: plugin.id, group })
}

function startDragging(event: DragEvent, plugin: PluginSummary) {
  if (layoutBusy.value || operation.value || !event.dataTransfer) {
    event.preventDefault()
    return
  }
  closeContextMenu()
  event.dataTransfer.setData('text/plain', plugin.id)
  event.dataTransfer.effectAllowed = 'move'
  draggingId.value = plugin.id
}

function hoverGroup(event: DragEvent, group: string | null) {
  if (!draggingId.value) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  dropTarget.value = group
}

function endDragging() {
  draggingId.value = undefined
  dropTarget.value = undefined
}

async function dropIntoGroup(event: DragEvent, group: string | null) {
  if (!draggingId.value) return
  event.preventDefault()
  const plugin = plugins.value.find(item => item.id === draggingId.value)
  endDragging()
  if (plugin) await movePlugin(plugin, group)
}

async function applyGroupChoice(reset = false) {
  const plugin = moveTarget.value
  if (plugin && await movePlugin(plugin, reset ? undefined : chosenGroup.value || null)) moveTarget.value = undefined
}

async function cloneProfile() {
  const plugin = detail.value
  if (!plugin?.profiles) return
  const base = `${(activeProfileName.value || '配置').slice(0, 67)}副本`
  let name = base
  for (let index = 2; plugin.profiles.items.some(item => item.name === name); index++) name = `${base} ${index}`
  const chosen = await promptName('克隆配置', name, 80, false, '为当前已保存配置的副本命名。')
  if (chosen !== undefined && await updatePreferences('profile-clone', { id: plugin.id, name: chosen }, '配置已克隆')) profilesOpen.value = true
}

async function editProfile(action: 'switch' | 'rename' | 'remove', profile: PluginConfigProfile) {
  const id = detail.value?.id
  if (!id) return
  const input = { id, profileId: profile.id }
  if (action === 'rename') {
    const name = await promptName('重命名配置', profile.name)
    if (name !== undefined) await updatePreferences('profile-rename', { ...input, name })
  } else if (action === 'remove') {
    if (await confirmAction(`确定删除「${profile.name}」吗？`, '删除配置', '删除')) await updatePreferences('profile-remove', input)
  } else {
    if (dirty.value && !await confirmAction('切换后会丢弃当前未保存的修改。', '切换配置', '切换')) return
    await updatePreferences('profile-switch', input, '已切换生效配置')
  }
}

watch(() => [...collapsed], groups => {
  try {
    window.localStorage.setItem(collapsedGroupsKey, JSON.stringify(groups))
  } catch {
    // Browsers can disable storage for a session.
  }
}, { flush: 'sync' })
watch(filterText, () => searchCollapsed.clear())
watch(() => loader.search, () => {
  loader.selected = ''
  loader.trusted = false
})
watch(() => props.refresh, reload)
watch(() => props.selectedPlugin, (id, before) => {
  const selected = findPlugin(id)
  if (selected) selectPlugin(selected.id)
  else if (!id && before) showList()
})
onMounted(reload)
onUnmounted(() => {
  disposed = true
  listRequest?.abort()
  detailRequest?.abort()
  loadRequest?.abort()
})
</script>

<template>
  <section class="plugin-manager" :class="{ 'plugin-manager-detail': mobileDetail }" data-mas-surface="panel" aria-label="插件配置">
    <aside class="plugin-index" aria-label="已安装插件">
      <header class="plugin-index-header">
        <div class="plugin-index-title">
          <h2 ref="listHeading" tabindex="-1">已安装插件</h2>
          <div class="plugin-index-actions">
            <span v-if="plugins.length" class="plugin-count">{{ plugins.length }}</span>
            <el-button v-if="preferenceActionsAvailable" :icon="FolderAdd" text circle aria-label="新建分组" title="新建分组"
              :disabled="layoutBusy || !!operation" @click="createGroup" />
            <el-button :icon="Plus" text circle aria-label="加载插件" title="加载插件"
              :disabled="layoutBusy || !!operation" @click="openPluginLoader" />
          </div>
        </div>
        <el-input v-model="search" :prefix-icon="Search" clearable placeholder="搜索插件" aria-label="搜索插件" />
        <div v-if="draggingId" class="plugin-drop-root" :class="{ 'plugin-drop-active': dropTarget === null }"
          @dragover="hoverGroup($event, null)" @drop="dropIntoGroup($event, null)">拖到这里取消分组</div>
      </header>

      <div v-if="listLoading && !plugins.length" class="plugin-index-state" role="status">
        <span class="loading-spinner" />正在加载插件…
      </div>
      <div v-else class="plugin-list" :aria-busy="listLoading">
        <div v-if="listError" class="plugin-index-state plugin-list-error">
          <p>{{ listError }}</p><el-button size="small" :icon="Refresh" @click="loadList">重试</el-button>
        </div>
        <p v-else-if="!groups.length" class="plugin-index-state">{{ filterText ? '没有匹配的插件。' : '还没有安装插件。' }}</p>
        <ul v-if="groups.length" class="plugin-groups">
          <li v-for="group in groups" :key="group.name ?? ''" class="plugin-group"
            :class="{ 'plugin-drop-active': draggingId && dropTarget === (group.name ?? null) }"
            @dragover="hoverGroup($event, group.name ?? null)" @drop="dropIntoGroup($event, group.name ?? null)">
            <button v-if="group.name" class="plugin-group-toggle" type="button" :aria-expanded="!collapsedGroups().has(group.name)"
              :aria-controls="groupId(group.name)" @click="toggleGroup(group.name)">
              <ArrowRight v-if="collapsedGroups().has(group.name)" aria-hidden="true" />
              <ArrowDown v-else aria-hidden="true" />
              <span>{{ group.name }}</span><span class="plugin-group-count">{{ group.items.length }}</span>
            </button>
            <ul v-show="!group.name || !collapsedGroups().has(group.name)" :id="group.name ? groupId(group.name) : undefined" class="plugin-group-items">
              <li v-for="plugin in group.items" :key="plugin.id">
                <button class="plugin-tree-item" type="button" :aria-pressed="selectedId === plugin.id" aria-haspopup="menu" :draggable="preferenceActionsAvailable"
                  :class="{ 'plugin-dragging': draggingId === plugin.id }" @click="selectPlugin(plugin.id, true)"
                  @contextmenu="openContextMenu($event, plugin)" @keydown="openContextMenu($event, plugin)"
                  @dragstart="startDragging($event, plugin)" @dragend="endDragging">
                  <span class="plugin-tree-name" :title="packageName(plugin)">{{ displayName(plugin) }}</span>
                  <span class="plugin-tree-item-meta">
                    <span v-if="plugin.name && plugin.name !== displayName(plugin)" class="plugin-display-name">{{ plugin.name }}</span>
                    <span class="plugin-state" :data-tone="statusTone(plugin)"><i aria-hidden="true" />{{ statusLabel(plugin) }}</span>
                  </span>
                </button>
              </li>
            </ul>
          </li>
        </ul>
      </div>

    </aside>

    <div class="plugin-detail" :aria-busy="detailLoading">
      <div v-if="mobileDetail" class="plugin-mobile-back">
        <el-button :icon="ArrowLeft" size="small" @click="showList(true)">返回插件列表</el-button>
      </div>

      <div v-if="detailLoading && !detail" class="plugin-detail-state" role="status">
        <span class="loading-spinner" />正在加载配置…
      </div>
      <template v-else-if="detail">
        <header class="plugin-detail-header">
          <div class="plugin-detail-identity">
            <span class="plugin-detail-icon"><Box aria-hidden="true" /></span>
            <div class="plugin-detail-name">
              <h2 ref="detailHeading" tabindex="-1" :title="packageName(detail)">{{ displayName(detail) }}</h2>
              <p v-if="detail.name && detail.name !== displayName(detail)">{{ detail.name }}</p>
              <div class="plugin-detail-meta">
                <span class="plugin-state" :data-tone="statusTone(detail)"><i aria-hidden="true" />{{ statusLabel(detail) }}</span>
                <span v-if="detail.required" class="plugin-required">必需插件</span>
                <span v-if="detail.version">v{{ detail.version }}</span>
              </div>
            </div>
          </div>
          <div class="plugin-detail-actions">
            <el-button v-if="relatedPage" tag="a" :href="relatedPage" :icon="ArrowRight">打开功能页</el-button>
            <el-button v-if="detail.canInspect" :loading="activeOperation === 'inspect'" :disabled="Boolean(operation)"
              @click="changePlugin('inspect')">读取配置声明</el-button>
            <el-button v-if="!detail.required" :loading="activeOperation === 'toggle'"
              :disabled="Boolean(operation) || !detail.enabled && detail.credentialConfigured === false"
              @click="changePlugin('toggle')">{{ detail.enabled ? '停用插件' : '启用插件' }}</el-button>
            <el-button v-if="detail.configurable && detail.schema && detail.editable !== false" type="primary" :loading="activeOperation === 'save'"
              :disabled="Boolean(operation) || !dirty || currentDraft?.valid === false"
              @click="changePlugin('save')">保存配置</el-button>
          </div>
        </header>

        <div class="plugin-detail-body">
          <p v-if="detail.description" class="plugin-description">{{ detail.description }}</p>
          <dl class="plugin-services">
            <div>
              <dt>提供服务</dt>
              <dd v-if="detail.provides?.length"><code v-for="name in detail.provides" :key="name">{{ name }}</code></dd>
              <dd v-else>无</dd>
            </div>
            <div>
              <dt>依赖服务</dt>
              <dd v-if="detail.dependsOn?.length"><code v-for="name in detail.dependsOn" :key="name">{{ name }}</code></dd>
              <dd v-else>无</dd>
            </div>
            <div v-if="detail.want?.length">
              <dt>可选依赖</dt>
              <dd><code v-for="name in detail.want" :key="name">{{ name }}</code></dd>
            </div>
          </dl>
          <el-alert v-if="actionError || detailError || detail.configError || detail.configValidationError" class="plugin-detail-alert"
            :title="actionError || detailError || detail.configError || detail.configValidationError" type="error" :closable="false" show-icon />
          <el-alert v-if="detail.error" class="plugin-detail-alert plugin-failure" title="上次载入出错" :description="detail.error"
            type="error" :closable="false" show-icon />
          <p v-if="detail.credentialConfigured === false" class="plugin-settings-note">先设置并保存账号和密码，再启用认证。</p>
          <section v-if="detail.configurable && detail.schema" class="plugin-settings" aria-label="配置项">
            <div class="plugin-settings-heading">
              <h3>配置项</h3>
              <el-button v-if="detail.profiles && detail.profiles.items.length > 1" text size="small" @click="profilesOpen = true">
                {{ activeProfileName }}
              </el-button>
              <span v-if="dirty && detail.editable !== false" class="plugin-unsaved" role="status">有未保存的更改</span>
            </div>
            <p v-if="detail.canInspect" class="plugin-settings-note">读取声明会载入插件模块。可先填写配置，再启用插件。</p>
            <SchemaEditor :key="`${detail.id}:${detail.profiles?.active ?? ''}`" :schema="detail.schema" :model-value="currentDraft?.value" :disabled="detail.editable === false"
              :saved="detail.id === 'auth' ? undefined : { plugin: detail.id, config: detail.config }" @update:model-value="setDraft" @validity="setValidity" />
          </section>
          <p v-else-if="detail.canInspect" class="plugin-no-config">读取声明后可查看配置项。此操作会载入插件模块。</p>
          <p v-else-if="!detail.configError && !detail.panels?.length" class="plugin-no-config">此插件没有可配置项。</p>
          <PluginLevels v-if="detail.levels?.length" :key="`levels:${detail.id}`" :levels="detail.levels" />
          <section v-if="detail.panels?.length" :key="detail.id" class="plugin-panel-list widget-list" aria-label="插件工具">
            <WidgetSection v-for="(widget, index) in detail.panels" :key="`${widget.type}:${widget.query ?? widget.action ?? widget.title}:${index}`"
              :widget="widget" :refresh="refresh" :compact-tables="compactTables"
              :appearance-preference="detail.id === 'appearance' ? appearancePreference : undefined"
              @changed="emit('changed')" @navigate="emit('navigate', $event)"
              @theme-preview="emit('themePreview', $event)" @theme-saved="emit('themeSaved', $event)" />
          </section>
        </div>
      </template>
      <div v-else class="plugin-detail-state plugin-detail-empty">
        <span class="plugin-detail-icon"><Box aria-hidden="true" /></span>
        <p>{{ detailError || '从左侧选择插件以查看配置。' }}</p>
        <el-button v-if="detailError" :icon="Refresh" @click="loadDetail">重试</el-button>
      </div>
    </div>
    <PluginContextMenu v-if="contextMenu && contextPlugin" :anchor="contextMenu.anchor" :items="contextActions"
      @close="closeContextMenu" @action="contextAction" />
    <ElDialog v-model="loader.open" title="加载插件" width="min(560px, calc(100% - 32px))" append-to-body
      :show-close="!loader.busy" :close-on-press-escape="!loader.busy" :close-on-click-modal="!loader.busy"
      @close="loadRequest?.abort()">
      <template v-if="!loader.manual">
        <el-input v-model="loader.search" :prefix-icon="Search" clearable placeholder="搜索可加载插件" aria-label="搜索可加载插件" />
        <p v-if="loader.reading" class="plugin-load-state" role="status">正在读取插件…</p>
        <div v-else-if="loader.lookupError" class="plugin-load-state">
          <p role="alert">{{ loader.lookupError }}</p>
          <el-button size="small" :icon="Refresh" @click="loadPluginOptions">重试</el-button>
        </div>
        <p v-else-if="!filteredLoadOptions.length" class="plugin-load-state" role="status">
          {{ loader.search ? '没有匹配的插件。' : '没有可加载的插件。' }}
        </p>
        <ul v-else class="plugin-load-options" aria-label="可加载插件">
          <li v-for="option in filteredLoadOptions" :key="loadKey(option)">
            <button type="button" class="plugin-load-option" :aria-pressed="loader.selected === loadKey(option)"
              :disabled="loader.busy || option.available === false && !option.enabled" @click="chooseLoadOption(option)">
              <span class="plugin-load-option-name">
                <strong>{{ option.label }}</strong>
                <small v-if="option.packageName && option.packageName !== option.label">{{ option.packageName }}</small>
              </span>
              <span class="plugin-load-option-meta">
                <small>{{ loadSourceLabels[option.kind] }}</small>
                <span class="plugin-state" :data-tone="option.enabled ? 'active' : 'disabled'"><i aria-hidden="true" />{{ loadStatus(option) }}</span>
              </span>
            </button>
          </li>
        </ul>
      </template>
      <div v-else class="plugin-load-manual">
        <label for="plugin-load-name">显示名称</label>
        <el-input id="plugin-load-name" v-model="loader.name" placeholder="默认使用文件名" :disabled="loader.busy" />
        <PathPicker :model-value="loader.path" label="插件模块" :filters="moduleExtensions" :disabled="loader.busy"
          @update:model-value="chooseManualPath" />
      </div>
      <label v-if="needsLoadTrust" class="plugin-load-trust">
        <input v-model="loader.trusted" type="checkbox" :disabled="loader.busy" />
        信任此插件在后端执行
      </label>
      <el-alert v-if="loader.error" class="plugin-detail-alert" type="error" :title="loader.error" :closable="false" show-icon />
      <template #footer>
        <div class="plugin-load-actions">
          <el-button :icon="loader.manual ? ArrowLeft : FolderOpened" :disabled="loader.busy" @click="showManualLoad(!loader.manual)">
            {{ loader.manual ? '返回插件列表' : '选择本地文件' }}
          </el-button>
          <div>
            <el-button :disabled="loader.busy" @click="loader.open = false">取消</el-button>
            <el-button type="primary" :loading="loader.busy" :disabled="!canLoad" @click="loadPlugin">
              {{ !loader.manual && selectedLoadOption?.enabled ? '查看配置' : '加载' }}
            </el-button>
          </div>
        </div>
      </template>
    </ElDialog>
    <ElDialog :model-value="!!moveTarget" title="移至分组" width="min(400px, calc(100% - 32px))" append-to-body
      @update:model-value="value => { if (!value) moveTarget = undefined }">
      <el-select v-model="chosenGroup" aria-label="目标分组" :empty-values="[null, undefined]" style="width: 100%">
        <el-option value="" label="未分组" />
        <el-option v-for="name in groupNames" :key="name" :value="name" :label="name" />
      </el-select>
      <template #footer>
        <el-button v-if="moveTarget?.groupOverridden" :disabled="layoutBusy" @click="applyGroupChoice(true)">恢复默认分组</el-button>
        <el-button type="primary" :loading="layoutBusy" @click="applyGroupChoice()">移动</el-button>
      </template>
    </ElDialog>
    <ElDialog v-model="profilesOpen" title="管理多份配置" width="min(570px, calc(100% - 32px))" append-to-body>
      <template v-if="detail?.profiles">
        <p class="plugin-profile-note">同一时间使用一份配置。切换后可在插件详情中编辑当前配置。</p>
        <ul class="plugin-profile-list">
          <li v-for="profile in detail.profiles.items" :key="profile.id" class="plugin-profile-row">
            <strong>{{ profile.name }}</strong>
            <el-tag v-if="profile.id === detail.profiles.active" size="small">当前配置</el-tag>
            <div class="plugin-profile-actions">
              <el-button v-if="profile.id !== detail.profiles.active" size="small" type="primary" plain :disabled="layoutBusy" @click="editProfile('switch', profile)">使用此配置</el-button>
              <el-button size="small" :disabled="layoutBusy" @click="editProfile('rename', profile)">重命名</el-button>
              <el-button v-if="profile.id !== detail.profiles.active" size="small" type="danger" plain :disabled="layoutBusy" @click="editProfile('remove', profile)">删除</el-button>
            </div>
          </li>
        </ul>
      </template>
      <p v-else-if="detailError" role="alert">{{ detailError }}</p>
      <p v-else role="status">正在加载配置…</p>
      <template #footer>
        <el-button :icon="Plus" :disabled="!detail?.profiles || layoutBusy" @click="cloneProfile">克隆当前配置</el-button>
        <el-button type="primary" @click="profilesOpen = false">完成</el-button>
      </template>
    </ElDialog>
  </section>
</template>
