<script setup lang="ts">
import { ArrowRight, CirclePlus, Connection, VideoPlay } from '@element-plus/icons-vue'
import { ElDialog } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { act, errorMessage, query, type Page } from '../api'
import WorkflowRunPage from './WorkflowRunPage.vue'
import { formatRunDate } from './historyPresentation'
import { usePageList } from './usePageList'
import { describeTrigger, threadName, triggerNames, workflowEditorHref, workflowEditorRoot, workflowRoot, workflowRunHref, workflowStates,
  type Workflow, type WorkflowRun } from './workflow-model'
import './management.css'
import './workflow.css'

const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: []; navigate: [href: string] }>()
const suffix = computed(() => props.page.path?.slice(workflowRoot.length).split('/').filter(Boolean) ?? [])
const runId = computed(() => suffix.value[0] === 'runs' ? suffix.value[1] : undefined)
const refresh = () => props.refresh
const definitions = usePageList<Workflow>(() => runId.value ? undefined : 'workflows.list', refresh)
const history = usePageList<WorkflowRun>(() => runId.value ? undefined : 'workflows.runs', refresh)
const editor = shallowRef({ available: false })
const failure = ref('')
const busyId = ref('')
const testing = shallowRef<Workflow>()
const testThread = ref('')
const testPayload = ref('{}')
let disposed = false

watch([runId, refresh], async ([open], _, onCleanup) => {
  if (open) return
  const request = new AbortController()
  onCleanup(() => request.abort())
  try {
    const result = await query('workflows.editor', undefined, request.signal) as { available: boolean }
    if (!request.signal.aborted) editor.value = result
  } catch { /* The list stays usable without the editor. */ }
}, { immediate: true })

onScopeDispose(() => { disposed = true })

async function perform(id: string, task: () => Promise<unknown>) {
  if (busyId.value) return
  failure.value = ''
  busyId.value = id
  try {
    const result = await task()
    if (!disposed) emit('changed')
    return result
  } catch (error) {
    failure.value = errorMessage(error)
  } finally {
    busyId.value = ''
  }
}

async function startWorkflow(item: Workflow, threadId?: string, payload?: unknown) {
  const result = await perform(item.id, () => act('workflows.start', { id: item.id, threadId, payload })) as { id: string } | undefined
  if (result && !disposed) emit('navigate', workflowRunHref(result.id))
}

const toggle = (item: Workflow, enabled: boolean) => perform(item.id, () => act('workflows.enable', { id: item.id, enabled }))

function remove(item: Workflow) {
  if (!window.confirm(`删除工作流「${item.name}」？运行记录会保留。`)) return
  void perform(item.id, () => act('workflows.remove', { id: item.id }))
}

function openTest(item: Workflow) {
  testing.value = item
  testThread.value = item.program.threads[0]?.id ?? ''
  testPayload.value = '{}'
}

async function runTest() {
  const item = testing.value
  if (!item) return
  let payload: unknown
  try { payload = JSON.parse(testPayload.value || 'null') } catch {
    failure.value = '载荷不是有效的 JSON'
    return
  }
  testing.value = undefined
  await startWorkflow(item, testThread.value, payload)
}

const hasManual = (item: Workflow) => item.program.threads.some(thread => thread.trigger.kind === 'manual')
const summary = (item: Workflow) => [...new Set(item.program.threads.map(thread => describeTrigger(thread.trigger)))].join(' · ')
</script>

<template>
  <WorkflowRunPage v-if="runId" :id="runId" :refresh="props.refresh" :editor="editor.available" @changed="emit('changed')" />
  <div v-else class="workflow-page">
    <el-alert v-if="failure" :title="failure" type="error" :closable="false" show-icon />
    <section class="management-panel" aria-label="工作流列表">
      <header class="management-heading">
        <div class="management-heading-actions">
          <h2>工作流列表</h2>
          <span v-if="definitions.rows.value.length" class="management-count">{{ definitions.rows.value.length }} 项</span>
        </div>
        <div v-if="editor.available" class="management-actions">
          <el-button tag="a" href="/blockly">节点工作区</el-button>
          <el-button tag="a" type="primary" :icon="CirclePlus" :href="`${workflowEditorRoot}/new`">新建工作流</el-button>
        </div>
      </header>
      <div v-if="!editor.available" class="workflow-hint workflow-hint-action" role="note">
        <p>新建和编辑工作流在「Blockly 节点编辑器」插件里进行，它现在没有启用。已有的工作流仍可运行、启停和查看。</p>
        <el-button tag="a" type="primary" href="/plugins?plugin=blockly">去启用 Blockly 插件</el-button>
      </div>
      <el-alert v-if="definitions.error.value" :title="definitions.error.value" type="error" :closable="false" class="management-error" />
      <ul v-if="definitions.rows.value.length" class="workflow-list">
        <li v-for="item in definitions.rows.value" :key="item.id">
          <div class="workflow-item-copy">
            <span class="management-icon" aria-hidden="true"><Connection /></span>
            <div>
              <h3>
                <a v-if="editor.available && item.editable" :href="workflowEditorHref(item.id)">{{ item.name }}</a>
                <template v-else>{{ item.name }}</template>
              </h3>
              <p>{{ item.program.threads.length }} 个线程 · 版本 {{ item.revision }} · {{ summary(item) }}</p>
              <p v-for="hook in item.hooks" :key="hook">POST <code>{{ hook }}</code></p>
            </div>
          </div>
          <div class="management-actions">
            <el-switch :model-value="item.enabled" :disabled="busyId === item.id" active-text="待命" :aria-label="`${item.name} 的自动触发`"
              @update:model-value="toggle(item, $event === true)" />
            <el-button v-if="editor.available && item.editable" tag="a" size="small" :href="workflowEditorHref(item.id)">编辑</el-button>
            <el-button size="small" :disabled="busyId === item.id" @click="openTest(item)">触发测试</el-button>
            <el-button size="small" type="primary" plain :icon="VideoPlay" :loading="busyId === item.id" :disabled="item.running || !hasManual(item)"
              :title="hasManual(item) ? undefined : '没有「手动启动」积木，可使用触发测试'" @click="startWorkflow(item)">
              {{ item.running ? '运行中' : '运行' }}
            </el-button>
            <el-button size="small" type="danger" plain :disabled="item.running || busyId === item.id" @click="remove(item)">删除</el-button>
          </div>
        </li>
      </ul>
      <div v-else-if="!definitions.error.value" class="management-empty workflow-empty">
        <p>{{ definitions.loading.value ? '正在读取工作流…' : '暂无工作流。' }}</p>
        <template v-if="editor.available && !definitions.loading.value">
          <p>在工作流工作区里用积木把托管、节点和等待编排起来。</p>
          <el-button tag="a" type="primary" :icon="CirclePlus" :href="`${workflowEditorRoot}/new`">新建工作流</el-button>
        </template>
      </div>
    </section>

    <section class="management-panel" aria-label="工作流运行历史">
      <header class="management-heading"><h2>工作流运行历史</h2></header>
      <el-alert v-if="history.error.value" :title="history.error.value" type="error" :closable="false" class="management-error" />
      <ul v-if="history.rows.value.length" class="workflow-list workflow-history-list">
        <li v-for="run in history.rows.value" :key="run.id">
          <div>
            <h3><a :href="workflowRunHref(run.id)">{{ run.name }}</a></h3>
            <p>
              <time :datetime="run.started">{{ formatRunDate(run.started) }}</time> · 版本 {{ run.revision }} · {{ triggerNames[run.trigger] }}
              <template v-if="run.error"> · {{ run.error }}</template>
            </p>
          </div>
          <div class="management-actions">
            <el-tag :type="workflowStates[run.status].type" size="small">{{ workflowStates[run.status].label }}</el-tag>
            <el-button tag="a" size="small" :icon="ArrowRight" :href="workflowRunHref(run.id)">查看运行</el-button>
          </div>
        </li>
      </ul>
      <p v-else-if="!history.error.value" class="management-empty">{{ history.loading.value ? '正在读取历史…' : '暂无工作流运行记录。' }}</p>
    </section>

    <el-dialog :model-value="!!testing" title="触发测试" width="min(92vw, 480px)" @close="testing = undefined">
      <template v-if="testing">
        <label class="workflow-field">
          <span>开始积木</span>
          <select v-model="testThread">
            <option v-for="(thread, index) in testing.program.threads" :key="thread.id" :value="thread.id">
              {{ threadName(thread, index) }}（{{ describeTrigger(thread.trigger) }}）
            </option>
          </select>
        </label>
        <label class="workflow-field">
          <span>载荷（JSON）</span>
          <textarea v-model="testPayload" rows="6" spellcheck="false" />
        </label>
      </template>
      <template #footer>
        <el-button @click="testing = undefined">取消</el-button>
        <el-button type="primary" :icon="VideoPlay" @click="runTest">运行这个线程</el-button>
      </template>
    </el-dialog>
  </div>
</template>
