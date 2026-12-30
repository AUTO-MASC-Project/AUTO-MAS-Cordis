<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { ArrowRight, Setting } from '@element-plus/icons-vue'
import { ElDialog } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import { errorMessage, query, type PluginDetail } from '../api'
import { internalHref, mayLeavePage } from '../navigation'
import PluginLevels from '../PluginLevels.vue'
import SettingsPluginConfig from '../SettingsPluginConfig.vue'
import WidgetSection from '../WidgetSection.vue'
import { packageName, pluginTitle, statusLabel, statusTone } from './presentation'
import type { Changes, VersionRow } from './versions'

/** Everything about one plugin except its settings, which have a page of their own once the plugin is switched on. */
const props = defineProps<{
  id: string; refresh: number; busy: boolean; compactTables: boolean; actionError: string
  row?: VersionRow; versionsEditable: boolean
}>()
const emit = defineEmits<{
  close: []; changed: []; authChanged: []; navigate: [href: string]
  toggle: [detail: PluginDetail]; inspect: []; pin: [row: VersionRow]; preview: [changes: Changes]
}>()
const detail = shallowRef<PluginDetail>()
const error = ref('')
const picking = ref(false)
const version = ref('')
const versions = ref<string[]>([])
const versionsError = ref('')
let request: AbortController | undefined
let versionRequest: AbortController | undefined

const services = computed(() => [
  ['提供服务', detail.value?.provides], ['依赖服务', detail.value?.dependsOn], ['可选依赖', detail.value?.want],
] as const)
const relatedPage = computed(() => detail.value?.href ? internalHref(detail.value.href) : undefined)
const settingsPage = computed(() => detail.value?.settingsHref ? internalHref(detail.value.settingsHref) : undefined)
const ownForm = computed(() => !settingsPage.value && !!detail.value?.configurable && !!detail.value.schema)
/** The form below reports what is wrong with the configuration itself. */
const problem = computed(() => {
  const invalid = detail.value?.configError || detail.value?.configValidationError
  if (props.actionError && !(ownForm.value && props.actionError === invalid)) return props.actionError
  return error.value || (ownForm.value ? '' : invalid)
})

async function load() {
  request?.abort()
  const active = request = new AbortController()
  try {
    const result = await query('plugins.detail', { id: props.id }, active.signal) as PluginDetail
    if (active.signal.aborted) return
    detail.value = result
    error.value = ''
  } catch (cause) {
    if (!active.signal.aborted) error.value = errorMessage(cause)
  }
}

async function pickVersion() {
  const { row } = props
  if (!row) return
  versionRequest?.abort()
  const active = versionRequest = new AbortController()
  picking.value = true
  version.value = row.update ?? ''
  versions.value = []
  versionsError.value = ''
  try {
    const published = await query('market.versions', { name: row.name }, active.signal) as { versions: { version: string; deprecated?: boolean }[] }
    if (!active.signal.aborted) versions.value = published.versions.filter(item => !item.deprecated && item.version !== row.version).map(item => item.version)
  } catch (cause) {
    if (!active.signal.aborted) versionsError.value = errorMessage(cause)
  }
}

function close(done?: () => void) {
  if (!mayLeavePage()) return
  done?.()
  emit('close')
}

watch(() => props.refresh, load, { immediate: true })
onUnmounted(() => { request?.abort(); versionRequest?.abort() })
</script>

<template>
  <ElDialog :model-value="true" width="min(780px, calc(100% - 32px))" append-to-body :title="detail ? pluginTitle(detail) : '插件详情'"
    :before-close="close">
    <p v-if="!detail" role="status">{{ error || '正在加载…' }}</p>
    <div v-else class="plugin-details">
      <p class="plugin-facts">
        <span class="plugin-state" :data-tone="statusTone(detail)"><i aria-hidden="true" />{{ statusLabel(detail) }}</span>
        <span>{{ packageName(detail) }}</span>
        <span v-if="detail.version">v{{ detail.version }}</span>
        <span v-if="detail.required">必需插件</span>
        <span v-if="row?.source">本地源码</span>
      </p>
      <p v-if="detail.description">{{ detail.description }}</p>
      <el-alert v-if="problem" :title="problem" type="error" :closable="false" show-icon />
      <el-alert v-if="detail.error" class="plugin-failure" title="上次载入出错" :description="detail.error" type="error" :closable="false" show-icon />

      <section v-if="row?.managed" aria-label="版本">
        <h3>版本</h3>
        <div class="plugin-version">
          <span>{{ row.pinned ? `已锁定在 ${row.version}` : row.update ? `可更新到 ${row.update}` : row.latest ? '已是推荐版本' : row.updateError ?? '尚未检查更新' }}</span>
          <div>
            <el-button v-if="row.update && !row.pinned" type="primary" size="small" :disabled="!versionsEditable" @click="emit('preview', { [row.name]: 'latest' })">更新</el-button>
            <el-button v-if="!row.pinned" size="small" :disabled="!versionsEditable" @click="pickVersion">指定版本</el-button>
            <el-button v-if="row.canPin" size="small" :disabled="!versionsEditable" @click="emit('pin', row)">{{ row.pinned ? '解锁版本' : '锁定版本' }}</el-button>
            <el-button v-if="row.canUninstall && !row.pinned" size="small" type="danger" plain :disabled="!versionsEditable" @click="emit('preview', { [row.name]: null })">卸载</el-button>
          </div>
        </div>
        <div v-if="picking && !row.pinned" class="plugin-version-pick">
          <el-select v-model="version" filterable allow-create aria-label="目标版本" placeholder="选择或输入完整版本号">
            <el-option v-for="value in versions" :key="value" :value="value" :label="value" />
          </el-select>
          <el-button type="primary" :disabled="!versionsEditable || !version.trim() || version.trim() === row.version"
            @click="emit('preview', { [row.name]: version.trim() })">检查此版本</el-button>
        </div>
        <p v-if="versionsError" class="plugin-hint" role="alert">{{ versionsError }}</p>
      </section>

      <section aria-label="服务">
        <h3>服务</h3>
        <dl class="plugin-services">
          <template v-for="[label, names] in services" :key="label">
            <div v-if="names?.length || label !== '可选依赖'">
              <dt>{{ label }}</dt>
              <dd v-if="names?.length"><code v-for="name in names" :key="name">{{ name }}</code></dd>
              <dd v-else>无</dd>
            </div>
          </template>
        </dl>
      </section>

      <PluginLevels v-if="detail.levels?.length" :levels="detail.levels" />

      <template v-if="!settingsPage">
        <section v-if="ownForm" aria-label="配置项">
          <h3>配置项</h3>
          <p class="plugin-hint">{{ detail.credentialConfigured === false ? '先设置并保存账号和密码，再启用认证。' : detail.enabled ? '「全局设置」不可用，暂时在这里配置。' : '启用后移到「全局设置」。' }}</p>
          <SettingsPluginConfig :id="id" embedded :refresh="refresh" @changed="emit('changed')" @auth-changed="emit('authChanged')" />
        </section>
        <WidgetSection v-for="(widget, index) in detail.panels" :key="`${widget.type}:${widget.query ?? widget.action ?? widget.title}:${index}`"
          :widget="widget" :refresh="refresh" :compact-tables="compactTables" @changed="emit('changed')" @navigate="emit('navigate', $event)" />
      </template>
      <p v-if="detail.canInspect" class="plugin-hint">
        <el-button size="small" :disabled="busy" @click="emit('inspect')">读取配置声明</el-button>
        会载入插件模块，之后可以先填写配置再启用。
      </p>
    </div>
    <template v-if="detail" #footer>
      <div class="plugin-detail-actions">
        <el-button v-if="relatedPage" :icon="ArrowRight" @click="emit('navigate', relatedPage)">打开功能页</el-button>
        <el-button v-if="settingsPage" :icon="Setting" @click="emit('navigate', settingsPage)">打开设置</el-button>
        <el-button v-if="!detail.required" :type="detail.enabled ? 'default' : 'primary'" :loading="busy"
          :disabled="!detail.enabled && detail.credentialConfigured === false" @click="emit('toggle', detail)">{{ detail.enabled ? '停用插件' : '启用插件' }}</el-button>
      </div>
    </template>
  </ElDialog>
</template>

<style scoped>
.plugin-details { display: grid; gap: 16px; min-width: 0; overflow-wrap: anywhere; }
.plugin-details p { margin: 0; }
.plugin-details h3 { margin: 0 0 8px; font-size: 14px; }
.plugin-details :deep(.plugin-levels) { margin: 0; }
.plugin-details :deep(.settings-plugin-config) { padding: 12px 0 0; }
.plugin-facts { display: flex; flex-wrap: wrap; gap: 6px 14px; color: var(--mas-muted); font-size: 12px; }
.plugin-version { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; font-size: 13px; }
.plugin-version > div { display: flex; flex-wrap: wrap; gap: 8px; }
.plugin-version .el-button, .plugin-detail-actions .el-button { margin-left: 0; }
.plugin-version-pick { display: flex; gap: 8px; margin-top: 10px; }
.plugin-services { display: grid; gap: 8px; margin: 0; font-size: 13px; }
.plugin-services > div { display: flex; align-items: baseline; gap: 12px; }
.plugin-services dt { flex: 0 0 4em; color: var(--mas-muted); }
.plugin-services dd { display: flex; flex-wrap: wrap; gap: 5px; min-width: 0; margin: 0; color: var(--mas-muted); }
.plugin-services code { padding: 1px 6px; border-radius: 5px; background: var(--mas-neutral-bg); color: var(--mas-secondary-text); }
.plugin-hint { color: var(--mas-muted); font-size: 12px; }
.plugin-detail-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
</style>
