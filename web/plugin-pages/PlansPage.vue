<script setup lang="ts">
import { CopyDocument, Delete, Plus } from '@element-plus/icons-vue'
import { ElDialog, ElMessage, ElMessageBox, ElRadio, ElRadioGroup } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import 'element-plus/es/components/message-box/style/css'
import 'element-plus/es/components/radio/style/css'
import 'element-plus/es/components/radio-group/style/css'
import { computed, ref } from 'vue'
import { act, errorMessage, query, type Page } from '../api'
import { tr } from '../locale'
import { usePageList } from './usePageList'
import './management.css'

type PlanCard = { id: string; name: string; description?: string; owner?: string; cycle: string; today: string; accounts: number; scripts: number; queues: number }
type Group = { adapter: string; title: string; icon?: string; clock?: string; plans: PlanCard[] }
type AdapterChoice = { id: string; title: string; icon?: string; description: string; clock: string }

const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: []; navigate: [path: string] }>()
const { rows: groups, loading, error, load } = usePageList<Group>(() => 'plans.list', () => props.refresh)
const total = computed(() => groups.value.reduce((sum, group) => sum + group.plans.length, 0))

const creating = ref(false)
const adapters = ref<AdapterChoice[]>([])
const draft = ref({ adapter: '', name: '新计划' })
const busy = ref(false)
const actionError = ref('')

async function openCreate() {
  actionError.value = ''
  try {
    adapters.value = await query('plans.adapters') as AdapterChoice[]
  } catch (cause) {
    ElMessage.error(errorMessage(cause))
    return
  }
  draft.value = { adapter: adapters.value[0]?.id ?? '', name: '新计划' }
  creating.value = true
}

async function create() {
  if (busy.value || !draft.value.adapter) return
  busy.value = true
  actionError.value = ''
  try {
    const result = await act('plans.save', { name: draft.value.name, adapter: draft.value.adapter, cycle: { kind: 'weekly' }, base: {}, days: {}, dates: {} }) as { id: string }
    creating.value = false
    emit('changed')
    emit('navigate', `/plans/${encodeURIComponent(result.id)}`)
  } catch (cause) {
    actionError.value = errorMessage(cause)
  } finally {
    busy.value = false
  }
}

async function copy(plan: PlanCard) {
  try {
    await act('plans.copy', { id: plan.id })
    ElMessage.success(tr('已复制计划'))
    emit('changed')
    void load()
  } catch (cause) { ElMessage.error(errorMessage(cause)) }
}

async function remove(plan: PlanCard) {
  const used = plan.accounts || plan.scripts || plan.queues
  const message = used ? `计划「${plan.name}」正被 ${bindings(plan)}使用。仍然删除后，它们不再使用这个计划，按下一级的可用配置运行。此操作不能撤销。`
    : `删除计划「${plan.name}」？此操作不能撤销。`
  try {
    await ElMessageBox.confirm(message, tr('删除计划'), { type: 'warning', confirmButtonText: used ? '仍然删除' : '删除', cancelButtonText: '取消' })
  } catch { return }
  try {
    await act('plans.delete', { id: plan.id, ...used ? { force: true } : {} })
    emit('changed')
  } catch (cause) { ElMessage.error(errorMessage(cause)) }
  // Also after a refusal: the plan may have been bound since the list was loaded.
  void load()
}

const bindings = (plan: PlanCard) => [plan.accounts && `${plan.accounts} 个账号`, plan.scripts && `${plan.scripts} 个托管`, plan.queues && `${plan.queues} 个队列`]
  .filter(Boolean).join('、') || tr('未绑定')
</script>

<template>
  <section class="plans-page" :aria-busy="loading && !groups.length">
    <header class="plans-toolbar">
      <div>
        <h1>{{ tr('计划') }}</h1>
        <p>{{ tr('按游戏日覆盖托管和账号的设置，绑定到账号、托管或队列后在运行时生效。') }}</p>
      </div>
      <span class="management-count">{{ total }} 项</span>
      <el-button type="primary" :icon="Plus" @click="openCreate">{{ tr('新建计划') }}</el-button>
    </header>
    <el-alert v-if="error" :title="error" type="error" :closable="false" class="management-error" />
    <p v-if="!groups.length && !error" class="management-empty">{{ loading ? tr('正在加载计划…') : tr('尚未保存计划。') }}</p>
    <section v-for="group in groups" :key="group.adapter" class="plans-group" :aria-label="group.title">
      <header class="plans-group-heading">
        <img v-if="group.icon" :src="group.icon" alt="" class="plans-group-icon" />
        <h2>{{ group.title }}</h2>
        <small v-if="group.clock">{{ group.clock }} 换日</small>
      </header>
      <ul class="plans-grid">
        <li v-for="plan in group.plans" :key="plan.id" class="plan-card" data-mas-surface="card">
          <a class="plan-card-main" :href="`/plans/${encodeURIComponent(plan.id)}`">
            <h3>{{ plan.name }}</h3>
            <p v-if="plan.description" class="plan-card-description">{{ plan.description }}</p>
            <dl>
              <div><dt>{{ tr('周期') }}</dt><dd>{{ plan.cycle }}</dd></div>
              <div><dt>{{ tr('今天') }}</dt><dd>{{ plan.today }}</dd></div>
              <div v-if="plan.owner"><dt>{{ tr('专属') }}</dt><dd>{{ plan.owner }}</dd></div>
              <div v-else><dt>{{ tr('绑定') }}</dt><dd>{{ bindings(plan) }}</dd></div>
            </dl>
          </a>
          <div class="plan-card-actions">
            <el-button size="small" :icon="CopyDocument" @click="copy(plan)">{{ tr('复制') }}</el-button>
            <el-button size="small" :icon="Delete" type="danger" plain @click="remove(plan)">{{ tr('删除') }}</el-button>
          </div>
        </li>
      </ul>
    </section>

    <el-dialog v-model="creating" :title="tr('新建计划')" width="min(520px, 92vw)">
      <el-alert v-if="actionError" :title="actionError" type="error" :closable="false" show-icon />
      <p v-if="!adapters.length" class="management-empty">{{ tr('当前没有可使用计划的专项。') }}</p>
      <el-form v-else label-position="top" @submit.prevent="create">
        <el-form-item :label="tr('专项')" required>
          <el-radio-group v-model="draft.adapter" class="plan-adapter-choices">
            <el-radio v-for="adapter in adapters" :key="adapter.id" :value="adapter.id" border>
              {{ adapter.title }} <small>{{ adapter.clock }} 换日</small>
            </el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item :label="tr('计划名称')" required>
          <el-input v-model="draft.name" maxlength="60" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="creating = false">{{ tr('取消') }}</el-button>
        <el-button type="primary" :loading="busy" :disabled="!draft.adapter || !draft.name.trim()" @click="create">{{ tr('创建并编辑') }}</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.plans-page { display: grid; align-content: start; gap: 18px; min-height: 100%; padding: 20px 24px; box-sizing: border-box; }
.plans-toolbar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.plans-toolbar > div { flex: 1 1 320px; min-width: 0; }
.plans-toolbar h1 { margin: 0 0 4px; font-size: 20px; }
.plans-toolbar p { margin: 0; color: var(--muted); font-size: 13px; }
.plans-group { display: grid; gap: 10px; }
.plans-group-heading { display: flex; align-items: center; gap: 8px; }
.plans-group-heading h2 { margin: 0; font-size: 15px; }
.plans-group-heading small { color: var(--muted); }
.plans-group-icon { width: 22px; height: 22px; border-radius: 5px; }
.plans-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; margin: 0; padding: 0; list-style: none; }
.plan-card { display: grid; grid-template-rows: 1fr auto; border: 1px solid var(--line); border-radius: 11px; background: var(--mas-surface); overflow: hidden; }
.plan-card-main { display: grid; align-content: start; gap: 6px; padding: 14px 16px; color: inherit; text-decoration: none; }
.plan-card-main:hover h3 { color: var(--el-color-primary); }
.plan-card h3 { margin: 0; font-size: 14px; overflow-wrap: anywhere; }
.plan-card-description { margin: 0; color: var(--muted); font-size: 12px; white-space: pre-line; }
.plan-card dl { display: grid; gap: 3px; margin: 4px 0 0; font-size: 12px; }
.plan-card dl div { display: flex; gap: 8px; }
.plan-card dt { flex: none; width: 3em; color: var(--muted); }
.plan-card dd { margin: 0; overflow-wrap: anywhere; }
.plan-card-actions { display: flex; gap: 6px; padding: 8px 12px; border-top: 1px solid var(--line); }
.plan-card-actions .el-button { margin: 0; }
.plan-adapter-choices { display: grid; gap: 8px; width: 100%; }
.plan-adapter-choices .el-radio { margin: 0; height: auto; padding: 8px 12px; }
.plan-adapter-choices small { margin-left: 6px; color: var(--muted); }
</style>
