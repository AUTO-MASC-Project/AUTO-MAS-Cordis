<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElDialog, ElMessageBox } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import 'element-plus/es/components/message-box/style/css'
import { act, errorMessage, query } from '../api'

type Field = { key: string; label: string; kind?: string; default?: unknown; options?: { label: string; value: string }[] }
type Action = { id: string; label: string; target: 'instance' | 'manager'; readonly?: boolean; confirm?: string; showResult?: boolean; removesInstance?: boolean }
type Maintenance = { actions: Action[]; settings: Field[]; create: boolean; installApk: boolean; screenshot: boolean }
type Instance = { index: string; name: string; running: boolean; booted: boolean; address?: string }

const props = defineProps<{ profile?: { id: string; name: string; instanceIndex?: number } }>()
const emit = defineEmits<{ close: [] }>()
const open = computed({ get: () => !!props.profile, set: value => { if (!value) emit('close') } })
const maintenance = ref<Maintenance>()
const instances = ref<Instance[]>([])
const selected = ref('')
const multiple = ref<string[]>([])
const settings = ref<Record<string, unknown>>({})
const apk = ref('')
const busy = ref(false)
const error = ref('')
const result = ref('')
const preview = ref('')
const instanceActions = computed(() => maintenance.value?.actions.filter(action => action.target === 'instance') ?? [])
const managerActions = computed(() => maintenance.value?.actions.filter(action => action.target === 'manager') ?? [])

async function load() {
  const profile = props.profile
  if (!profile) return
  instances.value = await act('emulators.inspect', { emulatorId: profile.id }) as Instance[]
  if (!instances.value.some(row => row.index === selected.value)) {
    selected.value = instances.value.find(row => row.index === String(profile.instanceIndex))?.index ?? instances.value[0]?.index ?? ''
  }
  multiple.value = multiple.value.filter(index => instances.value.some(row => row.index === index))
}

async function run(task: () => Promise<void>) {
  if (!props.profile || busy.value) return
  busy.value = true
  error.value = result.value = preview.value = ''
  try { await task() } catch (cause) { error.value = errorMessage(cause) }
  finally { busy.value = false }
}

function refresh() { return run(load) }

function screenshot() {
  return run(async () => {
    const response = await query('emulators.screenshot', { emulatorId: props.profile!.id, index: selected.value }) as { png: string }
    preview.value = response.png
  })
}

async function operate(operation: string, options: { confirm?: string; showResult?: boolean; input?: Record<string, unknown> } = {}) {
  if (options.confirm) {
    try { await ElMessageBox.confirm(options.confirm, props.profile?.name ?? '', { type: 'warning' }) }
    catch { return }
  }
  await run(async () => {
    const response = await act('emulators.operate', { emulatorId: props.profile!.id, operation, ...options.input })
    result.value = options.showResult ? JSON.stringify(response, null, 2) : '操作已完成'
    await load()
  })
}

function action(item: Action) {
  return operate(item.id, { confirm: item.confirm, showResult: item.showResult,
    input: item.target === 'instance' ? { index: selected.value, confirmed: !!item.confirm } : {} })
}

watch(() => props.profile?.id, async id => {
  if (!id) return
  selected.value = apk.value = ''
  instances.value = []
  multiple.value = []
  maintenance.value = undefined
  await run(async () => {
    maintenance.value = await query('emulators.maintenance', { emulatorId: id }) as Maintenance
    settings.value = Object.fromEntries(maintenance.value.settings.map(field => [field.key, field.default ?? field.options?.[0]?.value ?? '']))
    await load()
  })
})
</script>

<template>
  <ElDialog v-model="open" :title="profile?.name ? `管理实例 · ${profile.name}` : '管理实例'"
    width="min(680px, calc(100% - 32px))" append-to-body :close-on-click-modal="!busy" :show-close="!busy" :close-on-press-escape="!busy">
    <el-alert v-if="error" :title="error" type="error" :closable="false" />
    <div class="instance-actions">
      <el-select v-model="selected" aria-label="模拟器实例" placeholder="选择实例">
        <el-option v-for="instance in instances" :key="instance.index" :value="instance.index"
          :label="`${instance.name} · ${instance.running ? instance.booted ? '已就绪' : '启动中' : '已关机'}`" />
      </el-select>
      <el-button :loading="busy" @click="refresh">刷新</el-button>
      <el-button v-for="item in instanceActions" :key="item.id" :type="item.removesInstance ? 'danger' : undefined" :plain="item.removesInstance"
        :disabled="busy || !selected" @click="action(item)">{{ item.label }}</el-button>
      <el-button v-if="maintenance?.screenshot" :disabled="busy || !selected" @click="screenshot">测试截图</el-button>
    </div>
    <div v-if="managerActions.length" class="instance-actions">
      <el-button v-for="item in managerActions" :key="item.id" :disabled="busy" @click="action(item)">{{ item.label }}</el-button>
    </div>
    <template v-if="maintenance?.settings.length">
      <div class="instance-settings">
        <label v-for="field in maintenance.settings" :key="field.key">{{ field.label }}
          <el-select v-if="field.options" v-model="settings[field.key]">
            <el-option v-for="option in field.options" :key="option.value" :label="option.label" :value="option.value" />
          </el-select>
          <el-input v-else v-model="settings[field.key]" />
        </label>
      </div>
      <div class="instance-actions">
        <el-button v-if="maintenance.create" :disabled="busy" @click="operate('create', { input: settings })">新建实例</el-button>
        <el-button :disabled="busy || !selected" @click="operate('set', { input: { ...settings, index: selected } })">保存实例设置</el-button>
      </div>
      <div class="instance-actions">
        <el-select v-model="multiple" multiple collapse-tags placeholder="选中多个实例" aria-label="批量设置的模拟器实例">
          <el-option v-for="instance in instances" :key="instance.index" :value="instance.index" :label="instance.name" />
        </el-select>
        <el-button :disabled="busy || !multiple.length" @click="operate('set', { showResult: true, input: { ...settings, indices: multiple } })">批量保存设置</el-button>
      </div>
    </template>
    <div v-if="maintenance?.installApk" class="instance-actions"><el-input v-model="apk" aria-label="主机上的 APK 路径" placeholder="输入主机上的 APK 绝对路径" />
      <el-button :disabled="busy || !selected || !apk.trim()" @click="operate('install', { input: { index: selected, apk } })">安装 APK</el-button></div>
    <img v-if="preview" class="instance-preview" :src="preview" alt="所选模拟器的当前画面" />
    <pre v-if="result" class="instance-result">{{ result }}</pre>
  </ElDialog>
</template>

<style scoped>
.instance-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 12px 0; }
.instance-actions :deep(.el-button) { margin: 0; }
.instance-actions :deep(.el-select), .instance-actions :deep(.el-input) { flex: 1 1 200px; }
.instance-settings { display: grid; grid-template-columns: repeat(auto-fit, minmax(100px, 1fr)); gap: 8px; }
.instance-result { max-height: 240px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
.instance-preview { display: block; max-width: 100%; max-height: 42vh; margin: 12px auto; }
</style>
