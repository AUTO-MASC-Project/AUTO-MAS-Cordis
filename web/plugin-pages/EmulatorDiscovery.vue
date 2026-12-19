<script setup lang="ts">
import { ref } from 'vue'
import { ElCheckbox, ElCheckboxGroup, ElDialog, ElMessage } from 'element-plus'
import 'element-plus/es/components/checkbox/style/css'
import 'element-plus/es/components/checkbox-group/style/css'
import 'element-plus/es/components/dialog/style/css'
import { act, errorMessage, query } from '../api'

type Discovery = { id: string; name: string; kind: string; label: string; command?: string; address?: string;
  instanceIndex?: number; version?: string; source: string; status: string; imported?: boolean }
const emit = defineEmits<{ changed: [] }>()
const open = ref(false)
const busy = ref(false)
const rows = ref<Discovery[]>([])
const picked = ref<string[]>([])
const warnings = ref<string[]>([])
const error = ref('')

async function scan() {
  if (busy.value) return
  open.value = true
  busy.value = true
  error.value = ''
  picked.value = []
  try {
    const result = await query('emulators.discovery') as { rows: Discovery[]; warnings: string[] }
    rows.value = result.rows
    warnings.value = result.warnings
  } catch (cause) { error.value = errorMessage(cause) }
  finally { busy.value = false }
}

async function add() {
  if (!picked.value.length || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const result = await act('emulators.import', { ids: [...picked.value] }) as { count: number }
    ElMessage.success(`已导入 ${result.count} 项模拟器配置`)
    open.value = false
    emit('changed')
  } catch (cause) { error.value = errorMessage(cause) }
  finally { busy.value = false }
}
</script>

<template>
  <el-button :loading="busy && !open" @click="scan">自动发现</el-button>
  <ElDialog v-model="open" title="发现模拟器" width="min(720px, calc(100% - 32px))" append-to-body :close-on-click-modal="!busy">
    <el-alert v-if="error" :title="error" type="error" :closable="false" />
    <p v-if="busy && !rows.length">正在检查已安装的模拟器和 ADB 设备…</p>
    <p v-else-if="!rows.length && !error">没有发现模拟器。可以手动选择模拟器管理程序，或在插件市场启用对应的模拟器插件。</p>
    <ElCheckboxGroup v-model="picked" class="discovery-list" aria-label="要导入的模拟器">
      <ElCheckbox v-for="row in rows" :key="row.id" :value="row.id" :disabled="row.imported || busy">
        <strong>{{ row.name }}</strong>
        <span>{{ row.kind === 'adb' ? 'ADB' : row.label }} · {{ row.status }} · {{ row.source }}{{ row.version ? ` · ${row.version}` : '' }}{{ row.imported ? ' · 已导入' : '' }}</span>
        <small>{{ row.command || row.address }}{{ row.instanceIndex === undefined ? '' : ` · 实例 ${row.instanceIndex}` }}</small>
      </ElCheckbox>
    </ElCheckboxGroup>
    <details v-if="warnings.length" class="discovery-warnings">
      <summary>发现提示</summary>
      <ul><li v-for="warning in warnings" :key="warning">{{ warning }}</li></ul>
    </details>
    <template #footer>
      <el-button :disabled="busy" @click="scan">重新扫描</el-button>
      <el-button type="primary" :disabled="!picked.length" :loading="busy" @click="add">导入选中</el-button>
    </template>
  </ElDialog>
</template>

<style scoped>
.discovery-list { display: grid; gap: 10px; max-height: 48vh; overflow: auto; }
.discovery-list :deep(.el-checkbox) { height: auto; margin: 0; align-items: flex-start; overflow-wrap: anywhere; white-space: normal; }
.discovery-list span, .discovery-list small { display: block; color: var(--muted); }
.discovery-warnings { margin-top: 12px; color: var(--muted); overflow-wrap: anywhere; }
</style>
