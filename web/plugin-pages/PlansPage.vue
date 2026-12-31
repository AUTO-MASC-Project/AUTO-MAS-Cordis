<script setup lang="ts">
import { CopyDocument, Delete, Plus, Search } from '@element-plus/icons-vue'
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
const plans = computed(() => groups.value.flatMap(group => group.plans.map(plan => ({ plan, group }))))

const creating = ref(false)
const adapters = ref<AdapterChoice[]>([])
const draft = ref({ adapter: '', name: '新计划' })
const busy = ref(false)
const actionError = ref('')
const adapterSearch = ref('')
const matchesSearch = (adapter: AdapterChoice) => adapter.title.toLowerCase().includes(adapterSearch.value.trim().toLowerCase())

async function openCreate() {
  actionError.value = ''
  try {
    adapters.value = await query('plans.adapters') as AdapterChoice[]
  } catch (cause) {
    ElMessage.error(errorMessage(cause))
    return
  }
  draft.value = { adapter: adapters.value[0]?.id ?? '', name: '新计划' }
  adapterSearch.value = ''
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
      <span class="management-count">{{ plans.length }} 项</span>
      <el-button type="primary" :icon="Plus" @click="openCreate">{{ tr('新建计划') }}</el-button>
    </header>
    <el-alert v-if="error" :title="error" type="error" :closable="false" class="management-error" />
    <p v-if="!groups.length && !error" class="management-empty">{{ loading ? tr('正在加载计划…') : tr('尚未保存计划。') }}</p>
    <div v-if="plans.length" class="plans-table" data-mas-surface="panel">
      <div class="plans-row plans-head" aria-hidden="true">
        <span>{{ tr('计划') }}</span><span>{{ tr('专项') }}</span><span>{{ tr('周期') }}</span><span>{{ tr('今天生效') }}</span><span>{{ tr('绑定对象') }}</span><span />
      </div>
      <ul>
        <li v-for="{ plan, group } in plans" :key="plan.id" class="plans-row">
          <div class="plans-name">
            <h3><a :href="`/plans/${encodeURIComponent(plan.id)}`">{{ plan.name }}</a></h3>
            <p v-if="plan.description">{{ plan.description }}</p>
          </div>
          <div class="plans-adapter" :data-label="tr('专项')">
            <img v-if="group.icon" :src="group.icon" alt="" />
            <span>{{ group.title }}<small v-if="group.clock">{{ group.clock }} 换日</small></span>
          </div>
          <div :data-label="tr('周期')">{{ plan.cycle }}</div>
          <div :data-label="tr('今天生效')">{{ plan.today }}</div>
          <div :data-label="tr('绑定对象')">{{ plan.owner ? `${tr('专属')} ${plan.owner}` : bindings(plan) }}</div>
          <div class="plans-actions">
            <el-button size="small" :icon="CopyDocument" @click="copy(plan)">{{ tr('复制') }}</el-button>
            <el-button size="small" :icon="Delete" type="danger" plain @click="remove(plan)">{{ tr('删除') }}</el-button>
          </div>
        </li>
      </ul>
    </div>

    <el-dialog v-model="creating" :title="tr('新建计划')" width="min(760px, 94vw)" top="8vh">
      <el-alert v-if="actionError" :title="actionError" type="error" :closable="false" show-icon />
      <p v-if="!adapters.length" class="management-empty">{{ tr('当前没有可使用计划的专项。') }}</p>
      <el-form v-else label-position="top" @submit.prevent="create">
        <el-form-item :label="tr('计划名称')" required>
          <el-input v-model="draft.name" maxlength="60" />
        </el-form-item>
        <el-form-item :label="tr('专项')" required>
          <el-input v-if="adapters.length > 8" v-model="adapterSearch" class="plan-adapter-search" clearable :prefix-icon="Search"
            :placeholder="tr('搜索专项')" :aria-label="tr('搜索专项')" />
          <el-radio-group v-model="draft.adapter" class="plan-adapter-choices">
            <el-radio v-for="adapter in adapters" v-show="matchesSearch(adapter)" :key="adapter.id" :value="adapter.id" border>
              {{ adapter.title }} <small>{{ adapter.clock }} 换日</small>
            </el-radio>
          </el-radio-group>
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
.plans-page { display: grid; align-content: start; gap: 18px; min-height: 100%; padding: 16px 20px 20px; box-sizing: border-box; }
.plans-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.plans-table { border: 1px solid var(--line); border-radius: 11px; background: var(--mas-surface); overflow: hidden; }
.plans-table ul { margin: 0; padding: 0; list-style: none; }
.plans-row { position: relative; display: grid; grid-template-columns: minmax(150px, 1.4fr) minmax(190px, 1.5fr) minmax(80px, .7fr) minmax(100px, 1fr) minmax(130px, 1.1fr) 170px; align-items: center; gap: 12px; padding: 12px 18px; font-size: 13px; overflow-wrap: anywhere; }
.plans-head { padding-block: 10px; background: var(--mas-subtle); color: var(--mas-muted); font-weight: 600; }
.plans-table li { border-top: 1px solid var(--line); }
.plans-table li:hover { background: var(--mas-subtle); }
.plans-name h3 { margin: 0; font-size: 14px; }
.plans-name a { color: inherit; text-decoration: none; }
.plans-name a::after { position: absolute; inset: 0; content: ''; }
.plans-name a:focus-visible::after { outline: 2px solid var(--mas-primary); outline-offset: -2px; }
.plans-name p { margin: 3px 0 0; color: var(--muted); font-size: 12px; white-space: pre-line; }
.plans-adapter { display: flex; align-items: center; gap: 8px; }
.plans-adapter img { width: 24px; height: 24px; border-radius: 6px; }
.plans-adapter small { display: block; color: var(--muted); }
.plans-actions { position: relative; z-index: 1; display: flex; justify-content: flex-end; gap: 6px; }
.plans-actions .el-button { margin: 0; }
@media (max-width: 1000px) {
  .plans-head { display: none; }
  .plans-row { grid-template-columns: minmax(0, 1fr); gap: 5px; }
  .plans-table li:first-child { border-top: 0; }
  .plans-row > [data-label]::before { content: attr(data-label); margin-right: 8px; color: var(--mas-muted); }
  .plans-actions { justify-content: flex-start; }
}
.plan-adapter-search { max-width: 260px; margin-bottom: 10px; }
.plan-adapter-choices { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 320px), 1fr)); gap: 8px; width: 100%; max-height: min(46vh, 420px); overflow-y: auto; align-content: start; }
.plan-adapter-choices .el-radio { margin: 0; height: auto; padding: 8px 12px; white-space: normal; }
.plan-adapter-choices :deep(.el-radio__label) { line-height: 1.45; }
.plan-adapter-choices small { display: block; color: var(--muted); }
</style>
