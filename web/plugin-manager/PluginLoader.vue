<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { ArrowLeft, FolderOpened, Refresh, Search } from '@element-plus/icons-vue'
import { ElDialog, ElMessage } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import { act, errorMessage, query } from '../api'
import PathPicker from '../PathPicker.vue'

type LoadOption = {
  kind: 'installed' | 'workspace' | 'development'
  id: string
  label: string
  packageName?: string
  enabled?: boolean
  available?: boolean
}

const loadSourceLabels = { installed: '已安装', workspace: '源码工作区', development: '开发目录' }
const moduleExtensions = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts']

/** Switches on an installed plugin or registers one from a workspace, the development folder or a local module. */
const open = defineModel<boolean>({ required: true })
const emit = defineEmits<{ loaded: [id: string]; changed: [] }>()
const loader = reactive({
  manual: false, search: '', options: [] as LoadOption[], selected: '',
  trusted: false, name: '', path: '', reading: false, busy: false, error: '', lookupError: '',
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
  return !!option && (option.available !== false || !!option.enabled)
})
const loadRequest = ref<AbortController>()

function loadKey(option: Pick<LoadOption, 'kind' | 'id'>) {
  return `${option.kind}:${option.id}`
}

function loadStatus(option: LoadOption) {
  if (option.enabled) return '已启用'
  if (option.available === false) return '不可用'
  return option.kind === 'installed' ? '未启用' : '待加载'
}

async function loadPluginOptions() {
  loadRequest.value?.abort()
  const request = loadRequest.value = new AbortController()
  loader.reading = true
  loader.lookupError = ''
  try {
    const response = await query('plugins.load-options', undefined, request.signal)
    if (!request.signal.aborted) loader.options = response as LoadOption[]
  } catch (cause) {
    if (!request.signal.aborted) loader.lookupError = errorMessage(cause)
  } finally {
    if (loadRequest.value === request) loader.reading = false
  }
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

async function loadPlugin() {
  if (!canLoad.value) return
  const option = loader.manual ? undefined : selectedLoadOption.value
  loader.busy = true
  loader.error = ''
  let installedId: string | undefined
  try {
    if (loader.manual) {
      installedId = (await act('plugins.install', { name: manualLoadName.value, source: loader.path.trim(), trusted: true }) as { id: string }).id
    }
    const target = installedId ? { kind: 'installed', id: installedId } as const : option
    if (!target) return
    let { id } = target
    if (!option?.enabled) {
      id = (await act('plugins.load', { kind: target.kind, id, ...(target.kind !== 'installed' && { trusted: true }) }) as { id: string }).id
      ElMessage.success('插件已启用')
    }
    open.value = false
    emit('loaded', id)
  } catch (cause) {
    // The plugin may be registered already even though it could not start.
    if (installedId || option && option.kind !== 'installed') {
      showManualLoad(false)
      loader.search = ''
      await loadPluginOptions()
      if (installedId) loader.selected = loadKey({ kind: 'installed', id: installedId })
      emit('changed')
    }
    loader.error = errorMessage(cause)
  } finally { loader.busy = false }
}

watch(() => loader.search, () => {
  loader.selected = ''
  loader.trusted = false
})
watch(open, opened => {
  if (!opened) return loadRequest.value?.abort()
  Object.assign(loader, { manual: false, search: '', options: [], selected: '', trusted: false, name: '', path: '', error: '' })
  void loadPluginOptions()
}, { immediate: true })
</script>

<template>
  <ElDialog v-model="open" title="加载插件" width="min(560px, calc(100% - 32px))" append-to-body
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
    <el-alert v-if="loader.error" class="plugin-load-error" type="error" :title="loader.error" :closable="false" show-icon />
    <template #footer>
      <div class="plugin-load-actions">
        <el-button :icon="loader.manual ? ArrowLeft : FolderOpened" :disabled="loader.busy" @click="showManualLoad(!loader.manual)">
          {{ loader.manual ? '返回插件列表' : '选择本地文件' }}
        </el-button>
        <div>
          <el-button :disabled="loader.busy" @click="open = false">取消</el-button>
          <el-button type="primary" :loading="loader.busy" :disabled="!canLoad" @click="loadPlugin">
            {{ !loader.manual && selectedLoadOption?.enabled ? '查看插件' : '加载' }}
          </el-button>
        </div>
      </div>
    </template>
  </ElDialog>
</template>

<style scoped>
.plugin-load-options { display: grid; gap: 5px; max-height: min(45vh, 350px); margin: 12px 0 0; padding: 0; overflow: auto; list-style: none; }
.plugin-load-option { display: flex; width: 100%; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border: 1px solid var(--mas-border); border-radius: 7px; background: var(--mas-surface); color: var(--mas-text); text-align: left; cursor: pointer; }
.plugin-load-option:hover:not(:disabled), .plugin-load-option:focus-visible { background: var(--mas-hover); }
.plugin-load-option[aria-pressed="true"], .plugin-load-option[aria-pressed="true"]:hover { border-color: var(--mas-primary); background: var(--mas-selected); }
.plugin-load-option:disabled { color: var(--mas-muted); cursor: default; }
.plugin-load-option-name, .plugin-load-option-meta { display: grid; gap: 3px; }
.plugin-load-option-name { min-width: 0; overflow-wrap: anywhere; }
.plugin-load-option-meta { flex: none; justify-items: end; white-space: nowrap; }
.plugin-load-option small, .plugin-load-state { color: var(--mas-muted); }
.plugin-load-state { padding: 12px 0; text-align: center; }
.plugin-load-trust { display: flex; align-items: center; gap: 7px; margin-top: 13px; color: var(--mas-text); }
.plugin-load-trust input { accent-color: var(--mas-primary); }
.plugin-load-manual { display: grid; gap: 8px; }
.plugin-load-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; }
.plugin-load-error { margin-top: 12px; }
</style>
