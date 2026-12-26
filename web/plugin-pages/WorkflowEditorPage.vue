<script setup lang="ts">
import { computed, onMounted, onScopeDispose, reactive, ref, shallowRef, watch } from 'vue'
import { Coin, Delete, Files, FullScreen, Plus, Setting, VideoPlay, ZoomIn, ZoomOut } from '@element-plus/icons-vue'
import { act, errorMessage, query, type Page } from '../api'
import { defineNodeBlocks, type WorkspaceState } from './workflow-editor/node-workspace'
import WorkflowList from './workflow-editor/WorkflowList.vue'
import WorkspaceSide, { type SidePanel } from './workflow-editor/WorkspaceSide.vue'
import WorkspaceSwitch from './workflow-editor/WorkspaceSwitch.vue'
import { createWorkflowWorkspace, variableTypes, type VariableType, type WorkflowSources, type WorkflowVariable } from './workflow-editor/workflow-workspace'
import './management.css'
import './workflow-editor/editor.css'

type Overdue = 'continue' | 'fail' | 'pause'
type Options = { stopOnThreadFailure?: boolean; retrigger?: 'skip' | 'queue'; busyWaitMinutes?: number; overdue?: Overdue }
type Saved = { id: string; name: string; revision: number; enabled: boolean; options?: Options; workspace?: WorkspaceState }
type Operation = 'load' | 'save' | 'run'

const listHref = '/workflows'
const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: []; navigate: [href: string] }>()
const workflowId = computed(() => {
  const id = props.page.path?.split('/').filter(Boolean)[2]
  return id && id !== 'new' ? decodeURIComponent(id) : undefined
})
const host = ref<HTMLElement>()
const editor = shallowRef<ReturnType<typeof createWorkflowWorkspace>>()
const current = shallowRef<Saved>()
const name = ref('新工作流')
// An empty wait limit means a script step waits until the script, directory or device is free.
const options = reactive<{ retrigger: 'skip' | 'queue'; stopOnThreadFailure: boolean; busyWait: string; overdue: Overdue }>(
  { retrigger: 'skip', stopOnThreadFailure: false, busyWait: '', overdue: 'continue' })
const variables = shallowRef<WorkflowVariable[]>([])
/** Initial values as typed in the panel. They are parsed by type when saving. */
const initials = reactive<Record<string, string | boolean>>({})
const draft = reactive<{ name: string; type: VariableType }>({ name: '', type: 'number' })
const counts = reactive({ blocks: 0, threads: 0, orphans: 0 })
const workspace = shallowRef<WorkspaceState>({})
// Blockly reports changes after the fact, so "unsaved" compares content instead of counting events.
const key = computed(() => JSON.stringify([name.value.trim(), options, initials, workspace.value]))
const savedKey = ref('')
const dirty = computed(() => key.value !== savedKey.value)
const busy = ref<Operation>()
const failure = ref('')
const notice = ref('')
const unsupported = ref(false)
const lifetime = new AbortController()
const side = ref('')
const panels = computed<SidePanel[]>(() => [
  { key: 'workflows', label: '工作流', title: '已保存的工作流', icon: Files },
  { key: 'variables', label: '变量', icon: Coin, badge: variables.value.length },
  { key: 'options', label: '设置', title: '运行设置', icon: Setting },
])

const starter = (): WorkspaceState => ({ blocks: { languageVersion: 0, blocks: [{ type: 'mas_wf_start_manual', x: 36, y: 36 }] } })

function sync() {
  const instance = editor.value
  if (!instance) return
  variables.value = instance.variables()
  for (const variable of variables.value) {
    if (!(variable.id in initials)) initials[variable.id] = variable.type === 'boolean' ? false : variable.type === 'number' ? '0' : variable.type === 'json' ? 'null' : ''
  }
  for (const id of Object.keys(initials)) if (!variables.value.some(variable => variable.id === id)) delete initials[id]
  workspace.value = instance.state()
  counts.blocks = instance.size()
  counts.threads = instance.threads()
  counts.orphans = instance.orphans()
}

function parsedInitials() {
  const result: Record<string, unknown> = {}
  for (const variable of variables.value) {
    const raw = initials[variable.id]
    if (variable.type === 'boolean') result[variable.id] = raw === true
    else if (variable.type === 'string') result[variable.id] = String(raw ?? '')
    else if (variable.type === 'number') {
      const value = Number(raw)
      if (String(raw).trim() === '' || !Number.isFinite(value)) throw new Error(`变量「${variable.name}」的初值需要数字`)
      result[variable.id] = value
    } else {
      try { result[variable.id] = JSON.parse(String(raw)) } catch { throw new Error(`变量「${variable.name}」的初值不是有效的 JSON`) }
    }
  }
  return result
}

function show(saved?: Saved) {
  const state = saved?.workspace ?? starter()
  for (const id of Object.keys(initials)) delete initials[id]
  editor.value?.load(state)
  const stored = (state.masInitials ?? {}) as Record<string, unknown>
  for (const variable of editor.value?.variables() ?? []) {
    const value = stored[variable.id]
    if (value === undefined) continue
    initials[variable.id] = variable.type === 'boolean' ? value === true : variable.type === 'string' ? String(value) : JSON.stringify(value)
  }
  current.value = saved
  name.value = saved?.name ?? '新工作流'
  options.retrigger = saved?.options?.retrigger === 'queue' ? 'queue' : 'skip'
  options.stopOnThreadFailure = saved?.options?.stopOnThreadFailure === true
  options.busyWait = saved?.options?.busyWaitMinutes === undefined ? '' : String(saved.options.busyWaitMinutes)
  options.overdue = saved?.options?.overdue ?? 'continue'
  sync()
  savedKey.value = key.value
}

async function perform(operation: Operation, task: () => Promise<void>) {
  if (busy.value) return
  busy.value = operation
  failure.value = ''
  notice.value = ''
  try { await task() } catch (cause) {
    if (!lifetime.signal.aborted) failure.value = cause instanceof Error && !('status' in cause) ? cause.message : errorMessage(cause)
  } finally { busy.value = undefined }
}

async function loadSources() {
  try {
    const result = await query('workflows.sources', undefined, lifetime.signal) as WorkflowSources
    if (!lifetime.signal.aborted) editor.value?.setSources(result)
  } catch (cause) {
    if (!lifetime.signal.aborted) failure.value = errorMessage(cause)
  }
}

async function open() {
  await loadSources()
  const id = workflowId.value
  if (!id) return show()
  await perform('load', async () => {
    const saved = await query('workflows.get', { id }, lifetime.signal) as Saved
    if (lifetime.signal.aborted) return
    if (!saved.workspace) {
      unsupported.value = true
      current.value = saved
      name.value = saved.name
      return
    }
    show(saved)
  })
}

async function save() {
  const instance = editor.value
  if (!instance || !name.value.trim()) return
  await perform('save', async () => {
    sync()
    const state = { ...instance.state(), masInitials: parsedInitials() }
    const snapshot = key.value
    const saved = await act('workflows.workspace.save', {
      id: current.value?.id, revision: current.value?.revision ?? 0, name: name.value.trim(), enabled: current.value?.enabled === true,
      options: { retrigger: options.retrigger, stopOnThreadFailure: options.stopOnThreadFailure, overdue: options.overdue,
        ...(String(options.busyWait).trim() === '' ? {} : { busyWaitMinutes: Number(options.busyWait) }) }, workspace: state,
    }) as Saved
    if (lifetime.signal.aborted) return
    const created = !current.value
    current.value = { ...saved, workspace: state }
    savedKey.value = snapshot
    notice.value = `已保存，版本 ${saved.revision}`
    emit('changed')
    if (created) emit('navigate', `/workflows/edit/${encodeURIComponent(saved.id)}`)
  })
}

async function run() {
  const id = current.value?.id
  if (!id || dirty.value) return
  await perform('run', async () => {
    const result = await act('workflows.start', { id }) as { id: string }
    if (lifetime.signal.aborted) return
    emit('changed')
    emit('navigate', `${listHref}/runs/${encodeURIComponent(result.id)}`)
  })
}

function addVariable() {
  const title = draft.name.trim()
  if (!editor.value || !title) return
  failure.value = ''
  try {
    editor.value.createVariable(title, draft.type)
    draft.name = ''
    sync()
  } catch (cause) { failure.value = (cause as Error).message }
}

function removeVariable(variable: WorkflowVariable) {
  if (!window.confirm(`删除变量「${variable.name}」？使用它的积木会一并删除。`)) return
  editor.value?.removeVariable(variable.id)
  sync()
}

const typeLabel = (type: VariableType) => variableTypes.find(item => item.value === type)?.label ?? type

onMounted(() => {
  if (!host.value) return
  try {
    editor.value = createWorkflowWorkspace(host.value, defineNodeBlocks, sync)
  } catch (cause) {
    failure.value = cause instanceof Error ? cause.message : '无法打开积木工作区。'
    return
  }
  void open()
})
watch(() => props.refresh, loadSources)
onScopeDispose(() => {
  lifetime.abort()
  editor.value?.dispose()
})
</script>

<template>
  <div class="blockly-shell">
    <div class="blockly-bar">
      <WorkspaceSwitch active="workflow" />
      <el-input id="workflow-name" v-model="name" class="blockly-bar-name" maxlength="100" placeholder="工作流名称" aria-label="工作流名称"
        :disabled="!editor || unsupported" />
      <el-tag v-if="dirty && !unsupported" type="warning" size="small">未保存</el-tag>
      <el-tag v-else-if="current" type="info" size="small">版本 {{ current.revision }}</el-tag>
      <span v-if="notice" role="status" class="blockly-notice">{{ notice }}</span>
      <div class="blockly-actions">
        <el-button type="primary" :disabled="!editor || unsupported || !name.trim() || !dirty || !!busy" :loading="busy === 'save'" @click="save">保存工作流</el-button>
        <el-button :icon="VideoPlay" :disabled="!current || dirty || unsupported || !!busy" :loading="busy === 'run'" @click="run">运行</el-button>
      </div>
    </div>

    <div class="blockly-stage">
      <section class="blockly-stage-canvas" aria-label="工作流工作区">
        <div ref="host" class="blockly-canvas" aria-label="工作流画布" />
        <div class="blockly-float">
          <el-alert v-if="failure" :title="failure" type="error" show-icon @close="failure = ''" />
          <el-alert v-if="unsupported" title="这个工作流不是用积木编辑器保存的（例如由接口导入），没有可编辑的工作区。它仍然可以在工作流列表里运行和查看。"
            type="warning" show-icon :closable="false" />
          <p v-if="counts.orphans" class="blockly-float-warning">{{ counts.orphans }} 串积木没有接在开始积木下面，不会执行</p>
        </div>
        <div class="blockly-dock">
          <span>{{ counts.threads }} 个线程 · {{ counts.blocks }} 个积木</span>
          <div class="blockly-zoom" role="group" aria-label="画布缩放">
            <el-button :icon="ZoomOut" text :disabled="!editor" title="缩小视图" aria-label="缩小视图" @click="editor?.zoom(-1)" />
            <el-button :icon="FullScreen" text :disabled="!editor || !counts.blocks" title="适合视图" aria-label="适合视图" @click="editor?.fit()" />
            <el-button :icon="ZoomIn" text :disabled="!editor" title="放大视图" aria-label="放大视图" @click="editor?.zoom(1)" />
          </div>
        </div>
      </section>

      <WorkspaceSide v-model:open="side" name="workflow" :panels="panels">
        <template #workflows>
          <WorkflowList :current-id="current?.id" :refresh="props.refresh" />
        </template>
        <template #variables>
          <p class="workflow-side-note">变量属于一次运行，各线程共享。先在这里声明，再从工具箱的「变量」里取用。</p>
          <ul v-if="variables.length" class="workflow-variable-list">
            <li v-for="variable in variables" :key="variable.id">
              <div class="workflow-variable-name"><strong>{{ variable.name }}</strong><span>{{ typeLabel(variable.type) }}</span></div>
              <el-checkbox v-if="variable.type === 'boolean'" v-model="initials[variable.id]" :aria-label="`${variable.name} 的初值`">初值为真</el-checkbox>
              <el-input v-else v-model="(initials[variable.id] as string)" size="small" :aria-label="`${variable.name} 的初值`"
                :placeholder="variable.type === 'json' ? 'JSON 初值' : '初值'" />
              <el-button :icon="Delete" size="small" text :aria-label="`删除变量 ${variable.name}`" @click="removeVariable(variable)" />
            </li>
          </ul>
          <form class="workflow-variable-form" @submit.prevent="addVariable">
            <el-input v-model="draft.name" size="small" maxlength="64" placeholder="变量名称" aria-label="新变量名称" :disabled="!editor || unsupported" />
            <select v-model="draft.type" class="workflow-select" aria-label="新变量类型" :disabled="!editor || unsupported">
              <option v-for="type in variableTypes" :key="type.value" :value="type.value">{{ type.label }}</option>
            </select>
            <el-button native-type="submit" size="small" :icon="Plus" :disabled="!editor || unsupported || !draft.name.trim()">新建变量</el-button>
          </form>
        </template>
        <template #options>
          <div class="workflow-options">
            <label for="workflow-retrigger">运行中再次触发</label>
            <select id="workflow-retrigger" v-model="options.retrigger" class="workflow-select" :disabled="unsupported">
              <option value="skip">跳过并记录</option>
              <option value="queue">排队（最多 20 个）</option>
            </select>
            <label for="workflow-busy-wait">资源被占用时最多等（分钟）</label>
            <input id="workflow-busy-wait" v-model="options.busyWait" class="workflow-select" type="number" min="0" step="1" placeholder="留空表示一直等" :disabled="unsupported">
            <label for="workflow-overdue">等待过期时</label>
            <select id="workflow-overdue" v-model="options.overdue" class="workflow-select" :disabled="unsupported">
              <option value="continue">继续并警告</option>
              <option value="fail">按失败处理</option>
              <option value="pause">暂停等确认</option>
            </select>
            <el-checkbox v-model="options.stopOnThreadFailure" :disabled="unsupported">任一线程失败时停止其余线程</el-checkbox>
          </div>
        </template>
      </WorkspaceSide>
    </div>
  </div>
</template>
