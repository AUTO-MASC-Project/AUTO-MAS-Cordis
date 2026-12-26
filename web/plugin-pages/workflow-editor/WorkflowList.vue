<script setup lang="ts">
import { onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { CirclePlus } from '@element-plus/icons-vue'
import { errorMessage, query } from '../../api'

type Workflow = { id: string; name: string; enabled: boolean; editable?: boolean }

/** The saved workflows that this editor can open, for the side panel of the workflow workspace. */
const props = defineProps<{ currentId?: string; refresh: number }>()
const workflows = shallowRef<Workflow[]>([])
const loading = ref(true)
const failure = ref('')
const lifetime = new AbortController()
onScopeDispose(() => lifetime.abort())

async function load() {
  try {
    const rows = await query('workflows.list', undefined, lifetime.signal) as Workflow[]
    if (lifetime.signal.aborted) return
    workflows.value = rows.filter(row => row.editable !== false)
    failure.value = ''
  } catch (cause) {
    if (!lifetime.signal.aborted) failure.value = errorMessage(cause)
  } finally { loading.value = false }
}
onMounted(load)
watch(() => props.refresh, load)
const href = (id: string) => `/workflows/edit/${encodeURIComponent(id)}`
</script>

<template>
  <div class="blockly-side-actions">
    <el-button tag="a" href="/workflows/edit/new" :icon="CirclePlus">新建工作流</el-button>
    <a href="/workflows" class="blockly-side-link">运行与历史</a>
  </div>
  <el-alert v-if="failure" :title="failure" type="error" :closable="false" class="blockly-library-error" />
  <ul v-else-if="workflows.length" class="blockly-project-list">
    <li v-for="item in workflows" :key="item.id">
      <a :href="href(item.id)" class="blockly-project" :aria-current="item.id === props.currentId ? 'page' : undefined">
        <strong>{{ item.name }}</strong>
        <span>{{ item.enabled ? '已启用' : '未启用' }}</span>
      </a>
    </li>
  </ul>
  <p v-else class="blockly-library-empty">{{ loading ? '正在读取工作流…' : '还没有保存的工作流。' }}</p>
</template>
