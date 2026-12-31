<script setup lang="ts">
import { computed, onScopeDispose, reactive, ref, watch } from 'vue'
import { ArrowDown, ArrowRight, ArrowUp, Collection, Plus, Search, VideoPlay } from '@element-plus/icons-vue'
import { act, errorMessage, type Page } from '../api'
import type { AccountTag } from '../../server/adapters'
import ThemeIcon from '../ThemeIcon.vue'
import { usePageList } from './usePageList'
import { formatRunDate } from './historyPresentation'
import './management.css'

type AccountEntry = { id: string; name: string; enabled: boolean; plan?: string; tags?: AccountTag[]; lastStatus?: string; lastRunAt?: string }
type ScriptEntry = {
  id: string
  name: string
  adapter: string
  adapterIcon?: string
  enabled: boolean
  accounts: number
  canEdit: boolean
  canReconfigure: boolean
  runnable: boolean
  accountRows: AccountEntry[]
}
type ScriptState = { label: string; tone: 'info' | 'success' | 'warning'; runnable?: true }
type ScriptGroup = { script: ScriptEntry; accounts: AccountEntry[]; enabledCount: number; matchesAccount: boolean; state: ScriptState }

const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: [] }>()
const { rows, loading, error, load } = usePageList<ScriptEntry>(() => 'scripts.workbench', () => props.refresh)
const keyword = ref('')
const term = computed(() => keyword.value.trim().toLowerCase())
const expanded = reactive(new Set<string>())
const searchExpansion = reactive(new Map<string, boolean>())
const saving = reactive(new Set<string>())
const accountErrors = reactive(new Map<string, string>())
let initialized = false
let disposed = false

watch(rows, ([first]) => {
  if (initialized || !first) return
  expanded.add(first.id)
  initialized = true
}, { immediate: true })
watch(term, () => searchExpansion.clear())
onScopeDispose(() => { disposed = true })

const groups = computed<ScriptGroup[]>(() => {
  const search = term.value
  const includes = (value?: string) => value?.toLowerCase().includes(search)
  return rows.value.flatMap(script => {
    const accounts = script.accountRows ?? []
    const enabledCount = accounts.filter(isParticipating).length
    const group = { script, enabledCount, state: scriptState(script, enabledCount) }
    if (!search) return [{ ...group, accounts, matchesAccount: false }]
    const matches = accounts.filter(account => includes(account.name) || includes(account.id))
    const matchesScript = includes(script.name) || includes(script.adapter)
    if (!matchesScript && !matches.length) return []
    return [{ ...group, accounts: matchesScript ? accounts : matches, matchesAccount: matches.length > 0 }]
  })
})

const scriptHref = (id: string) => `/scripts/${encodeURIComponent(id)}`
const accountsId = (id: string) => `script-accounts-${encodeURIComponent(id)}`
const accountHref = (scriptId: string, accountId: string) => `${scriptHref(scriptId)}/accounts/${encodeURIComponent(accountId)}/edit`

function isParticipating(account: AccountEntry) {
  return account.enabled !== false
}

const statusTones: Record<string, string> = { 成功: 'success', 失败: 'danger', 运行中: 'warning' }

function isExpanded(group: ScriptGroup) {
  const id = group.script.id
  return term.value ? searchExpansion.get(id) ?? (group.matchesAccount || expanded.has(id)) : expanded.has(id)
}

function setExpanded(group: ScriptGroup, open: boolean) {
  const id = group.script.id
  if (term.value) searchExpansion.set(id, open)
  else if (open) expanded.add(id)
  else expanded.delete(id)
}

const allExpanded = computed(() => groups.value.length > 0 && groups.value.every(isExpanded))
const expandLabel = computed(() => allExpanded.value ? '一键收起' : '一键展开')

function expandAll(open: boolean) {
  for (const group of groups.value) setExpanded(group, open)
}

function scriptState(script: ScriptEntry, enabledCount: number): ScriptState {
  if (!script.enabled) return { label: '已停用', tone: 'info' }
  if (script.runnable) {
    if (script.accountRows?.length && enabledCount === 0) return { label: '未启用账号', tone: 'warning' }
    return { label: '可运行', tone: 'success', runnable: true }
  }
  return { label: script.canReconfigure ? '待配置' : '执行暂不可用', tone: 'warning' }
}

async function setParticipation(account: AccountEntry, value: unknown) {
  const { id } = account
  if (typeof value !== 'boolean' || saving.has(id) || isParticipating(account) === value) return
  saving.add(id)
  accountErrors.delete(id)
  try {
    const result = await act('accounts.toggle', { id, enabled: value }) as { id: string; enabled: boolean }
    if (disposed) return
    rows.value = rows.value.map(script => script.accountRows?.some(entry => entry.id === id)
      ? { ...script, accountRows: script.accountRows.map(entry => entry.id === id ? { ...entry, enabled: result.enabled } : entry) }
      : script)
    emit('changed')
    void load()
  } catch (cause) {
    if (!disposed) accountErrors.set(id, errorMessage(cause))
  } finally {
    saving.delete(id)
  }
}
</script>

<template>
  <section class="management-panel scripts-panel" aria-label="托管列表" :aria-busy="loading && !rows.length">
    <header class="management-heading scripts-heading">
      <div class="management-heading-actions">
        <h2>托管列表</h2>
        <span class="management-count">{{ groups.length }} 项</span>
      </div>
      <div v-if="rows.length" class="script-list-controls">
        <el-input v-model="keyword" :prefix-icon="Search" clearable aria-label="筛选托管" placeholder="搜索托管、专项或账号备注" />
        <el-button :icon="allExpanded ? ArrowUp : ArrowDown" :aria-label="expandLabel" :title="expandLabel"
          :disabled="!groups.length" @click="expandAll(!allExpanded)" />
      </div>
    </header>
    <el-alert v-if="error" :title="error" type="error" :closable="false" class="management-error" />
    <div v-if="groups.length" class="script-groups">
      <article v-for="group in groups" :key="group.script.id" class="script-group">
        <header class="script-group-heading">
          <div class="script-group-identity">
            <button class="script-expand" type="button" :aria-expanded="isExpanded(group)" :aria-controls="accountsId(group.script.id)"
              :aria-label="`${isExpanded(group) ? '收起' : '展开'} ${group.script.name} 的账号`" @click="setExpanded(group, !isExpanded(group))">
              <ArrowRight aria-hidden="true" />
            </button>
            <span class="script-adapter-icon" aria-hidden="true">
              <ThemeIcon :src="group.script.adapterIcon" class="script-adapter-image">
                <Collection />
              </ThemeIcon>
            </span>
            <div class="script-group-name">
              <div class="script-title">
                <h3>{{ group.script.name }}</h3>
                <span>{{ group.script.adapter }}</span>
              </div>
              <div class="script-counts">
                <span>{{ group.script.accounts }} 个账号</span>
                <span v-if="group.script.accounts">已启用 {{ group.enabledCount }} 个</span>
              </div>
            </div>
          </div>
          <el-tag class="management-status" :type="group.state.tone" size="small">{{ group.state.label }}</el-tag>
          <div class="management-actions script-group-actions">
            <el-button tag="a" size="small" :href="scriptHref(group.script.id)">打开</el-button>
            <el-button v-if="group.script.canEdit" tag="a" size="small" :href="`${scriptHref(group.script.id)}/edit`">配置</el-button>
            <el-button v-if="group.script.canReconfigure" tag="a" size="small" :href="`${scriptHref(group.script.id)}/reconfigure`">配置执行插件</el-button>
            <el-button v-if="group.state.runnable" tag="a" size="small" type="primary" :icon="VideoPlay"
              :href="`/queues/new-run/script/${encodeURIComponent(group.script.id)}`">运行</el-button>
          </div>
        </header>
        <div v-show="isExpanded(group)" :id="accountsId(group.script.id)" class="script-accounts">
          <ul v-if="isExpanded(group)" class="account-list">
            <li v-for="account in group.accounts" :key="account.id" class="script-account">
              <div class="account-participation">
                <el-switch :model-value="isParticipating(account)" :loading="saving.has(account.id)"
                  :aria-label="`参与调度 ${account.name}`" @change="setParticipation(account, $event)" />
              </div>
              <a class="account-edit" :href="accountHref(group.script.id, account.id)" :aria-label="`编辑 ${account.name}`"
                :aria-describedby="account.tags?.length ? `tags-${account.id}` : undefined">
                <strong>{{ account.name }}</strong>
                <span class="account-meta">
                  <template v-if="account.lastRunAt">
                    <span :class="statusTones[account.lastStatus ?? '']">上次{{ account.lastStatus }}</span>
                    <span>{{ formatRunDate(account.lastRunAt) }}</span>
                  </template>
                  <span v-else>尚未运行</span>
                  <span v-if="account.plan">计划 · {{ account.plan }}</span>
                </span>
                <span v-if="account.tags?.length" :id="`tags-${account.id}`" class="account-tags">
                  <el-tag v-for="(tag, index) in account.tags" :key="index" size="small" disable-transitions
                    :type="tag.tone ?? 'info'">{{ tag.text }}</el-tag>
                </span>
              </a>
              <p v-if="accountErrors.has(account.id)" class="account-error" role="alert">{{ accountErrors.get(account.id) }}</p>
            </li>
            <li class="account-add">
              <a :href="`${scriptHref(group.script.id)}/accounts/new`"><Plus aria-hidden="true" />添加账号</a>
            </li>
          </ul>
        </div>
      </article>
    </div>
    <p v-else-if="!error" class="management-empty">{{ loading ? '正在加载托管…' : term ? '没有符合条件的托管。' : '尚未添加托管。' }}</p>
  </section>
</template>

<style scoped>
.script-list-controls { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 9px 13px; }
.script-list-controls .el-input { width: clamp(215px, 23vw, 325px); }
.script-groups { border-top: 1px solid var(--mas-border); }
.script-group { min-width: 0; }
.script-group + .script-group { border-top: 1px solid var(--mas-border); }
.script-group-heading {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 12px 16px;
  padding: 11px 17px;
}
.script-group-identity { display: flex; align-items: center; gap: 10px; min-width: 0; }
.script-expand {
  display: grid;
  place-items: center;
  flex: none;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 1px solid var(--mas-border);
  border-radius: 7px;
  background: var(--mas-subtle);
  color: var(--mas-text);
  cursor: pointer;
}
.script-expand:hover, .script-expand[aria-expanded='true'] { color: var(--mas-primary); background: var(--mas-selected); }
.script-expand svg { transition: transform 150ms ease; }
.script-expand[aria-expanded='true'] svg { transform: rotate(90deg); }
.script-adapter-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 36px;
  height: 36px;
  overflow: hidden;
  border: 1px solid var(--mas-border);
  border-radius: 9px;
  background: var(--mas-subtle);
  color: var(--mas-primary);
}
.script-adapter-image { display: block; width: 100%; height: 100%; object-fit: contain; }
.script-group-name { min-width: 0; overflow-wrap: anywhere; }
.script-title, .script-counts { display: flex; align-items: baseline; flex-wrap: wrap; gap: 3px 10px; }
.script-title h3 { margin: 0; font-size: 15px; }
.script-title span, .script-counts { color: var(--mas-muted); font-size: 12px; }
.script-counts { margin-top: 3px; }
.script-group-actions { justify-content: flex-end; }
.script-accounts { padding: 0 17px 8px; }
.account-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 270px), 1fr));
  gap: 8px;
  margin: 0;
  padding: 10px 0 6px;
  border-top: 1px solid var(--mas-border);
  list-style: none;
}
.script-account {
  position: relative;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  align-content: center;
  gap: 2px 10px;
  min-width: 0;
  padding: 8px 12px;
  border: 1px solid var(--mas-border);
  border-radius: 8px;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.script-account:hover, .script-account:focus-within { background: var(--mas-subtle); }
.account-edit { display: grid; gap: 1px; min-width: 0; color: inherit; }
.account-meta { display: flex; flex-wrap: wrap; gap: 0 8px; color: var(--mas-muted); font-size: 12px; }
.account-meta .success { color: var(--mas-success); }
.account-meta .danger { color: var(--mas-danger); }
.account-meta .warning { color: var(--mas-warning); }
.account-add a {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 100%;
  min-height: 46px;
  border: 1px dashed var(--mas-border);
  border-radius: 8px;
  color: var(--mas-primary);
  font-size: 13px;
}
.account-add a:hover { background: var(--mas-subtle); border-color: var(--mas-primary); }
.account-add svg { width: 14px; height: 14px; }
.account-edit::after { position: absolute; inset: 0; content: ''; }
.account-edit:focus-visible::after { outline: 2px solid var(--mas-primary); outline-offset: -2px; }
.account-tags { display: flex; flex-wrap: wrap; gap: 4px 6px; padding-block: 3px; }
.account-tags .el-tag { max-width: 100%; height: auto; min-height: 20px; line-height: 1.4; white-space: normal; }
.account-participation { position: relative; z-index: 1; display: flex; }
.account-error { grid-column: 1 / -1; color: var(--mas-danger); font-size: 12px; }
@media (max-width: 900px) {
  .script-group-heading { grid-template-columns: minmax(0, 1fr) auto; }
  .script-group-actions { grid-column: 1 / -1; justify-content: flex-start; padding-left: 40px; }
}
@media (max-width: 560px) {
  .script-list-controls { width: 100%; flex-wrap: nowrap; }
  .script-list-controls .el-input { flex: 1; min-width: 0; }
  .script-group-heading { padding-inline: 12px; gap: 6px 9px; }
  .script-expand { width: 37px; height: 37px; }
  .script-adapter-icon { width: 32px; height: 32px; }
  .script-group-actions { padding-left: 0; gap: 2px 12px; }
  .script-accounts { padding-inline: 12px; }
}
</style>
