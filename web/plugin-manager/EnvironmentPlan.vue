<script setup lang="ts">
import { ref, shallowRef } from 'vue'
import { ElDialog } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import { act, errorMessage } from '../api'
import type { Changes } from './versions'

type Plan = {
  id: string; changes: { name: string; before?: string; after?: string; reason?: string }[]; warnings: string[]; errors: string[]
}

/** Shows what a version change does to the whole environment before it is applied, and brings back the previous one. */
const emit = defineEmits<{ applied: [] }>()
const opened = ref(false)
const busy = ref(false)
const plan = shallowRef<Plan>()
const error = ref('')
const result = ref('')
const rollback = ref(false)

async function preview(changes: Changes) {
  if (busy.value) return
  plan.value = undefined
  rollback.value = false
  error.value = result.value = ''
  opened.value = busy.value = true
  try { plan.value = await act('market.preview', { changes }) as Plan }
  catch (cause) { error.value = errorMessage(cause) }
  finally { busy.value = false }
}

function restore() {
  if (busy.value) return
  plan.value = undefined
  error.value = result.value = ''
  opened.value = rollback.value = true
}

async function confirm() {
  const current = plan.value
  if (busy.value || result.value || error.value) return
  if (!rollback.value && (!current?.id || !current.changes.length || current.errors.length)) return
  busy.value = true
  try {
    const response = await act(rollback.value ? 'market.rollback-environment' : 'market.apply', { id: current?.id, confirmed: true }) as { message?: string }
    result.value = response?.message || '环境已更新'
    emit('applied')
  } catch (cause) { error.value = errorMessage(cause) }
  finally { busy.value = false }
}

defineExpose({ preview, restore })
</script>

<template>
  <ElDialog v-model="opened" :title="rollback ? '恢复上一套环境' : '确认更改'" width="min(680px, calc(100% - 32px))"
    append-to-body :show-close="!busy" :close-on-click-modal="!busy" :close-on-press-escape="!busy">
    <div class="environment-plan" aria-live="polite" :aria-busy="busy">
      <el-alert v-if="result" :title="result" type="success" :closable="false" show-icon />
      <el-alert v-else-if="error" :title="error" type="error" :closable="false" show-icon />
      <el-alert v-else-if="rollback" type="warning" title="将一起恢复上一套 Runtime 和插件。此操作不会恢复业务数据库，请先确认数据与旧版兼容。"
        :closable="false" show-icon />
      <template v-else-if="plan">
        <el-alert v-for="(item, index) in plan.errors" :key="`error-${index}`" type="error" :title="item" :closable="false" show-icon />
        <el-alert v-for="(item, index) in plan.warnings" :key="`warning-${index}`" type="warning" :title="item" :closable="false" show-icon />
        <p v-if="!plan.changes.length && !plan.errors.length">没有需要应用的变更。</p>
        <template v-if="plan.changes.length">
          <div class="environment-changes">
            <table aria-label="变更清单">
              <thead><tr><th>软件包</th><th>当前版本</th><th>目标版本</th></tr></thead>
              <tbody>
                <tr v-for="change in plan.changes" :key="change.name">
                  <td>{{ change.name }}<small v-if="change.reason">{{ change.reason }}</small></td>
                  <td>{{ change.before ?? '未安装' }}</td>
                  <td :class="{ removal: !change.after }">{{ change.after ?? '卸载' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-if="!plan.errors.length">请确认信任所列软件包。应用后 Runtime 会在空闲时重启，启动失败自动恢复原环境。</p>
        </template>
      </template>
      <p v-if="busy" role="status">{{ plan || rollback ? '正在准备并校验运行环境…' : '正在检查目标版本与已安装插件的依赖…' }}</p>
    </div>
    <template #footer>
      <el-button :disabled="busy" @click="opened = false">{{ result || error || plan?.errors.length ? '关闭' : '取消' }}</el-button>
      <el-button v-if="!result && !error && (rollback || plan?.id && plan.changes.length && !plan.errors.length)"
        :type="rollback ? 'warning' : 'primary'" :loading="busy" @click="confirm">{{ rollback ? '确认恢复' : '确认应用' }}</el-button>
    </template>
  </ElDialog>
</template>

<style scoped>
.environment-plan { display: grid; gap: 12px; min-width: 0; overflow-wrap: anywhere; }
.environment-plan p { margin: 0; }
.environment-changes { max-height: 42vh; overflow: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; }
td, th { padding: 9px 6px; border-bottom: 1px solid var(--mas-border); }
th { position: sticky; top: 0; background: var(--el-dialog-bg-color, var(--mas-surface)); white-space: nowrap; }
small { display: block; margin-top: 4px; color: var(--mas-muted); }
.removal { color: var(--mas-danger); }
</style>
