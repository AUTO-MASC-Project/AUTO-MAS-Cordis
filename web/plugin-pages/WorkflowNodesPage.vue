<script setup lang="ts">
import { computed, onMounted, onScopeDispose, reactive, ref, shallowRef, watch } from 'vue'
import { Delete, Files, FullScreen, Plus, SetUp, VideoPlay, ZoomIn, ZoomOut } from '@element-plus/icons-vue'
import { ElMessageBox } from 'element-plus'
import 'element-plus/es/components/message-box/style/css'
import { act, errorMessage, query, type Page } from '../api'
import WorkspaceSide, { type SidePanel } from './workflow-editor/WorkspaceSide.vue'
import WorkspaceSwitch from './workflow-editor/WorkspaceSwitch.vue'
import { createBlocklyWorkspace, exampleState, type WorkspaceState } from './workflow-editor/node-workspace'
import './management.css'
import './workflow-editor/editor.css'

type Port = { key: string; type: 'number' | 'string' | 'boolean' | 'json'; label: string }
type Project = { id: string; name: string; revision: number; versions: number[] }
type Draft = Project & { workspace: WorkspaceState; inputs?: Port[]; outputs?: Port[] }
type Operation = 'open' | 'save' | 'preview' | 'publish'

const defaultName = '新节点'
const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: [] }>()
const host = ref<HTMLElement>()
const editor = shallowRef<ReturnType<typeof createBlocklyWorkspace>>()
const projects = shallowRef<Project[]>([])
const current = shallowRef<Project>()
const name = ref(defaultName)
const workspace = shallowRef<WorkspaceState>({})
const blocks = ref(0)
// Named fields of the node's input and output objects. A workflow offers them as sockets and as a field list.
const ports = reactive<{ inputs: Port[]; outputs: Port[] }>({ inputs: [], outputs: [] })
const declared = () => ({
  inputs: ports.inputs.filter(port => port.key.trim()).map(port => ({ ...port, key: port.key.trim() })),
  outputs: ports.outputs.filter(port => port.key.trim()).map(port => ({ ...port, key: port.key.trim() })),
})
const snapshotKey = (title: string, state: WorkspaceState, fields = declared()) => JSON.stringify([title.trim(), state, fields])
const key = computed(() => snapshotKey(name.value, workspace.value, declared()))
const savedKey = ref(key.value)
const dirty = computed(() => key.value !== savedKey.value)
const busy = ref<Operation>()
const actionError = ref('')
const notice = ref('')
const loadingProjects = ref(false)
const libraryError = ref('')
type Trial = { output: unknown; logs: string[]; error?: string }
const trialInput = ref('{}')
const trialInputError = ref('')
const preview = shallowRef<{ key: string; result: Trial }>()
// A result belongs to the blocks it was computed from. Once they change it is hidden instead of going stale.
const trial = computed(() => preview.value?.key === key.value ? preview.value.result : undefined)
const latestVersion = computed(() => current.value?.versions.at(-1))
const lifetime = new AbortController()
const side = ref('')
const panels = computed<SidePanel[]>(() => [
  { key: 'drafts', label: '草稿', title: '节点草稿', icon: Files, badge: projects.value.length },
  { key: 'ports', label: '字段', title: '输入与输出字段', icon: SetUp, badge: ports.inputs.length + ports.outputs.length, width: 400 },
  { key: 'trial', label: '试运行', title: '试运行', icon: VideoPlay, width: 440 },
])
let libraryRequest: AbortController | undefined

function syncWorkspace() {
  if (!editor.value) return
  workspace.value = editor.value.state()
  blocks.value = editor.value.size()
}

function loadDraft(draft?: Draft) {
  editor.value?.load(draft?.workspace ?? {})
  current.value = draft
  name.value = draft?.name ?? defaultName
  ports.inputs = (draft?.inputs ?? []).map(port => ({ ...port }))
  ports.outputs = (draft?.outputs ?? []).map(port => ({ ...port }))
  preview.value = undefined
  syncWorkspace()
  savedKey.value = key.value
}

async function loadLibrary() {
  libraryRequest?.abort()
  const request = new AbortController()
  libraryRequest = request
  loadingProjects.value = true
  try {
    const result = await query('workflows.nodes.list', {}, request.signal) as Project[]
    if (request.signal.aborted) return
    projects.value = result
    libraryError.value = ''
  } catch (cause) {
    if (!request.signal.aborted) libraryError.value = errorMessage(cause)
  } finally {
    if (libraryRequest === request) {
      libraryRequest = undefined
      loadingProjects.value = false
    }
  }
}

async function perform(operation: Operation, task: () => Promise<void>) {
  busy.value = operation
  actionError.value = ''
  notice.value = ''
  try {
    await task()
  } catch (cause) {
    if (!lifetime.signal.aborted) actionError.value = errorMessage(cause)
  } finally {
    busy.value = undefined
  }
}

async function openDraft(id?: string) {
  if (busy.value || !editor.value) return
  syncWorkspace()
  if (id === current.value?.id && !dirty.value) return
  await perform('open', async () => {
    if (dirty.value) {
      try {
        await ElMessageBox.confirm('切换后将丢失当前未保存的修改。', '切换草稿', {
          confirmButtonText: '放弃修改', cancelButtonText: '继续编辑', type: 'warning',
        })
      } catch { return }
    }
    if (lifetime.signal.aborted) return
    const draft = id ? await query('workflows.nodes.get', { id }, lifetime.signal) as Draft : undefined
    if (!lifetime.signal.aborted) loadDraft(draft)
  })
}

function insertExample() {
  if (busy.value || !editor.value || editor.value.size()) return
  editor.value.load(exampleState(), true)
  syncWorkspace()
}

function updateProject(project: Project) {
  current.value = project
  projects.value = projects.value.some(item => item.id === project.id)
    ? projects.value.map(item => item.id === project.id ? project : item)
    : [...projects.value, project]
  emit('changed')
}

async function saveDraft() {
  if (busy.value || !editor.value || !name.value.trim()) return
  syncWorkspace()
  const title = name.value.trim()
  const state = workspace.value
  const project = current.value
  const fields = declared()
  await perform('save', async () => {
    const saved = await act('workflows.nodes.save', {
      id: project?.id, revision: project?.revision, name: title, workspace: state, ...fields,
    }) as Draft
    if (lifetime.signal.aborted) return
    savedKey.value = snapshotKey(saved.name, state, fields)
    if (name.value.trim() === title) name.value = saved.name
    updateProject(saved)
    notice.value = '草稿已保存'
  })
}

/** Runs the blocks on the canvas as a workflow would, without saving or publishing them. */
async function runTrial() {
  if (busy.value || !editor.value?.size()) return
  side.value = 'trial'
  let input: unknown
  try { input = JSON.parse(trialInput.value.trim() || '{}') } catch {
    trialInputError.value = '输入不是有效的 JSON'
    return
  }
  trialInputError.value = ''
  syncWorkspace()
  const snapshot = key.value
  const state = workspace.value
  preview.value = undefined
  await perform('preview', async () => {
    const result = await query('workflows.nodes.preview', { workspace: state, input }, lifetime.signal) as Trial
    if (lifetime.signal.aborted) return
    preview.value = { key: snapshot, result }
  })
}

async function publishDraft() {
  if (busy.value || !editor.value?.size() || !current.value) return
  syncWorkspace()
  if (dirty.value) return
  const project = current.value
  await perform('publish', async () => {
    const { version } = await act('workflows.nodes.publish', { id: project.id, revision: project.revision }) as { version: number }
    if (lifetime.signal.aborted) return
    updateProject({ ...project, versions: [...new Set([...project.versions, version])].sort((a, b) => a - b) })
    notice.value = `已发布 v${version}，可在流程编辑器中选择。`
  })
}

onMounted(() => {
  if (!host.value) return
  try {
    editor.value = createBlocklyWorkspace(host.value, syncWorkspace)
    syncWorkspace()
    savedKey.value = key.value
  } catch (cause) {
    actionError.value = cause instanceof Error ? cause.message : '无法打开积木工作区。'
  }
  void loadLibrary()
})
watch(() => props.refresh, loadLibrary)
onScopeDispose(() => {
  lifetime.abort()
  libraryRequest?.abort()
  editor.value?.dispose()
})
</script>

<template>
  <div class="blockly-shell">
    <div class="blockly-bar">
      <WorkspaceSwitch active="node" />
      <el-input id="blockly-node-name" v-model="name" class="blockly-bar-name" placeholder="节点名称" aria-label="节点名称" maxlength="100"
        :disabled="!editor || busy === 'open'" />
      <el-tag v-if="dirty" type="warning" size="small">未保存</el-tag>
      <el-tag v-if="latestVersion !== undefined" type="success" size="small">已发布 v{{ latestVersion }}</el-tag>
      <span v-if="notice" role="status" class="blockly-notice">{{ notice }}</span>
      <div class="blockly-actions">
        <el-button :disabled="!editor || !name.trim() || !!busy || !dirty" :loading="busy === 'save'" @click="saveDraft">保存草稿</el-button>
        <el-button :disabled="!blocks || !!busy" :loading="busy === 'preview'" @click="runTrial">试运行</el-button>
        <el-button type="primary" :disabled="!current || dirty || !blocks || !!busy" :loading="busy === 'publish'" @click="publishDraft">发布节点</el-button>
      </div>
    </div>

    <div class="blockly-stage">
      <section class="blockly-stage-canvas" aria-label="积木工作区">
        <div ref="host" class="blockly-canvas" aria-label="节点画布" />
        <div class="blockly-float">
          <el-alert v-if="actionError" :title="actionError" type="error" show-icon @close="actionError = ''" />
        </div>
        <div class="blockly-dock">
          <el-button v-if="editor && !blocks" size="small" :disabled="!!busy" @click="insertExample">插入示例</el-button>
          <span>{{ blocks }} 个积木</span>
          <div class="blockly-zoom" role="group" aria-label="画布缩放">
            <el-button :icon="ZoomOut" text :disabled="!editor" title="缩小视图" aria-label="缩小视图" @click="editor?.zoom(-1)" />
            <el-button :icon="FullScreen" text :disabled="!editor || !blocks" title="适合视图" aria-label="适合视图" @click="editor?.fit()" />
            <el-button :icon="ZoomIn" text :disabled="!editor" title="放大视图" aria-label="放大视图" @click="editor?.zoom(1)" />
          </div>
        </div>
      </section>

      <WorkspaceSide v-model:open="side" name="node" :panels="panels">
        <template #drafts>
          <div class="blockly-side-actions">
            <el-button :icon="Plus" :disabled="!!busy || !editor" @click="openDraft()">新建草稿</el-button>
          </div>
          <el-alert v-if="libraryError" :title="libraryError" type="error" :closable="false" class="blockly-library-error">
            <el-button type="danger" plain size="small" @click="loadLibrary">重新加载</el-button>
          </el-alert>
          <ul v-else-if="projects.length" class="blockly-project-list">
            <li v-for="project in projects" :key="project.id">
              <button type="button" class="blockly-project" :aria-pressed="project.id === current?.id" :disabled="!!busy || !editor"
                @click="openDraft(project.id)">
                <strong>{{ project.name }}</strong>
                <span>{{ project.versions.length ? `已发布 v${project.versions.at(-1)}` : '尚未发布' }}</span>
              </button>
            </li>
          </ul>
          <p v-else class="blockly-library-empty">{{ loadingProjects ? '正在读取草稿…' : '暂无节点草稿。' }}</p>
        </template>
        <template #ports>
          <div class="blockly-ports">
            <p class="blockly-ports-note">可选。声明后，工作流里的「调用节点」积木为每个输入字段给出一个插槽，输出字段可以按名称读取。修改后需要保存并重新发布。</p>
            <template v-for="group in [{ key: 'inputs', title: '输入字段' }, { key: 'outputs', title: '输出字段' }] as const" :key="group.key">
              <h3>{{ group.title }}</h3>
              <div v-for="(port, index) in ports[group.key]" :key="index" class="blockly-port-row">
                <el-input v-model="port.key" size="small" placeholder="键名" :aria-label="`${group.title}键名`" maxlength="64" />
                <el-input v-model="port.label" size="small" placeholder="显示名称" :aria-label="`${group.title}显示名称`" maxlength="64" />
                <el-select v-model="port.type" size="small" :aria-label="`${group.title}类型`">
                  <el-option label="数字" value="number" /><el-option label="文本" value="string" />
                  <el-option label="布尔" value="boolean" /><el-option label="JSON" value="json" />
                </el-select>
                <el-button :icon="Delete" size="small" text :aria-label="`删除${group.title}`" @click="ports[group.key].splice(index, 1)" />
              </div>
              <div><el-button size="small" :icon="Plus" :disabled="ports[group.key].length >= 24" @click="ports[group.key].push({ key: '', label: '', type: 'json' })">添加{{ group.title }}</el-button></div>
            </template>
          </div>
        </template>
        <template #trial>
          <div class="blockly-trial">
            <p class="blockly-ports-note">用画布上现在的积木算一次，不需要先保存或发布。工作流调用这个节点时走的是同一套执行方式。</p>
            <label for="blockly-trial-input">节点输入（JSON）</label>
            <el-input id="blockly-trial-input" v-model="trialInput" type="textarea" :autosize="{ minRows: 3, maxRows: 10 }" spellcheck="false" />
            <p v-if="trialInputError" role="alert" class="blockly-trial-error">{{ trialInputError }}</p>
            <div><el-button type="primary" :icon="VideoPlay" :disabled="!blocks || !!busy" :loading="busy === 'preview'" @click="runTrial">运行</el-button></div>
            <template v-if="trial">
              <p v-if="trial.error" role="alert" class="blockly-trial-error">以错误结束：{{ trial.error }}</p>
              <template v-else>
                <h3>输出</h3>
                <pre class="management-log" tabindex="0" aria-label="节点输出"><code>{{ JSON.stringify(trial.output, null, 2) }}</code></pre>
              </template>
              <h3>日志</h3>
              <pre v-if="trial.logs.length" class="management-log" tabindex="0" aria-label="节点日志"><code>{{ trial.logs.join('\n') }}</code></pre>
              <p v-else class="blockly-ports-note">没有写日志。</p>
            </template>
            <p v-else-if="preview" class="blockly-ports-note">积木已经改动，重新运行查看结果。</p>
          </div>
        </template>
      </WorkspaceSide>
    </div>
  </div>
</template>
