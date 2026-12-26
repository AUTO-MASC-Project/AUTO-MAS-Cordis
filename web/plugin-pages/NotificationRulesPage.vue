<script setup lang="ts">
/**
 * Notification rules (docs/contracts/notifications.md §2.6, §2.9): a matrix of notice kinds × channels filling the content
 * area, with the explanation and pruning in a right sidebar that starts collapsed.
 */
import { Check, EditPen, Expand, InfoFilled, Promotion, RefreshLeft } from '@element-plus/icons-vue'
import { ElCheckbox, ElDialog, ElEmpty, ElMessage, ElMessageBox, ElSkeleton } from 'element-plus'
import 'element-plus/es/components/checkbox/style/css'
import 'element-plus/es/components/dialog/style/css'
import 'element-plus/es/components/empty/style/css'
import 'element-plus/es/components/skeleton/style/css'
import 'element-plus/es/components/skeleton-item/style/css'
import 'element-plus/es/components/message-box/style/css'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, toRaw, useTemplateRef, watch } from 'vue'
import { act, errorMessage, query, type Page } from '../api'
import { tr, trf } from '../locale'
import { registerLeaveGuard } from '../navigation'

type Level = 'info' | 'success' | 'warning' | 'error'
type Route = { enabled: boolean; minLevel: Level; overrides: Record<string, 'always' | 'never'>; queueDigest: boolean; template?: Template }
type Template = { title?: string; body?: string }
type Rules = { kinds: Record<string, boolean>; channels: Record<string, Route>; cooldowns: Record<string, number> }
type Kind = { kind: string; key: string; source: string; sourceLabel: string; title: string; level: Level; description?: string; enabled?: boolean; freeform?: boolean }
type Channel = { id: string; label: string; capabilities: { format: string; images?: boolean }; recipient?: { label: string; secret?: boolean; placeholder?: string }
  unavailable?: string; last?: { time: string; status: string; error?: string } }
type State = { rules: Rules; kinds: Kind[]; channels: Channel[]; defaultRoute: Route; cooldownMax: number
  template: { limits: { title: number; body: number }; placeholders: { name: string; label: string }[] }; stale: { kinds: string[]; channels: string[] } }

const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: []; navigate: [path: string] }>()

const state = shallowRef<State>()
const draft = ref<Rules>()
const saved = ref('')
const loadError = ref('')
const saving = ref(false)
const sidebar = ref(false)
const testing = ref<Channel>()
const testRecipient = ref('')
const testResult = ref('')
const testBusy = ref(false)
const templating = ref<Channel>()
const templateDraft = ref({ title: '', body: '' })
const preview = ref<{ title: string; text: string; markdown?: string }>()
const previewError = ref('')
const bodyInput = useTemplateRef<{ textarea?: HTMLTextAreaElement }>('bodyInput')

const levelOptions: { value: Level; label: string }[] = [
  { value: 'info', label: '信息及以上' }, { value: 'success', label: '成功及以上' }, { value: 'warning', label: '警告及以上' }, { value: 'error', label: '仅错误' },
]
const levelLabels: Record<Level, string> = { info: '信息', success: '成功', warning: '警告', error: '错误' }
const levelTones = { info: 'info', success: 'success', warning: 'warning', error: 'danger' } as const

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item)
}
const dirty = computed(() => !!draft.value && canonical(draft.value) !== saved.value)

async function load(force = false) {
  if (dirty.value && !force) return
  try {
    const result = await query('notification-center.rules') as State
    state.value = result
    draft.value = structuredClone(result.rules)
    saved.value = canonical(result.rules)
    loadError.value = ''
  } catch (error) {
    loadError.value = errorMessage(error)
  }
}

const groups = computed(() => {
  const result: { label: string; kinds: Kind[] }[] = []
  for (const kind of state.value?.kinds ?? []) {
    const group = result.find(item => item.label === kind.sourceLabel)
    if (group) group.kinds.push(kind)
    else result.push({ label: kind.sourceLabel, kinds: [kind] })
  }
  return result
})

function route(channel: string): Route {
  return draft.value?.channels[channel] ?? state.value?.defaultRoute ?? { enabled: true, minLevel: 'info', overrides: {}, queueDigest: false }
}

/** Edits a channel's route, creating it from the defaults on the first change. */
function editRoute(channel: string, change: (route: Route) => void) {
  if (!draft.value) return
  // The draft is reactive: structuredClone cannot copy its proxies.
  const next = structuredClone(toRaw(route(channel)))
  change(next)
  draft.value.channels[channel] = next
}

const kindOn = (kind: Kind) => draft.value?.kinds[kind.kind] ?? kind.enabled ?? true
function setKind(kind: Kind, value: boolean) {
  if (draft.value) draft.value.kinds[kind.kind] = value
}

/** Freeform kinds say what the switch does, since here it also stops the accounts' own recipients. */
const kindNote = (kind: Kind) => [kind.description, kind.freeform ? tr('内容由插件决定。关闭后不推送到任何渠道，账号勾选了也不发。') : ''].filter(Boolean).join(' ') || kind.kind

const cellValue = (channel: string, kind: string) => route(channel).overrides[kind] ?? 'level'
function setCell(channel: string, kind: string, value: 'level' | 'always' | 'never') {
  editRoute(channel, next => {
    if (value === 'level') delete next.overrides[kind]
    else next.overrides[kind] = value
  })
}

function setCooldown(kind: string, minutes: number | null | undefined) {
  if (!draft.value) return
  if (minutes) draft.value.cooldowns[kind] = minutes
  else delete draft.value.cooldowns[kind]
}

function openTemplate(channel: Channel) {
  const template = route(channel.id).template
  templateDraft.value = { title: template?.title ?? '', body: template?.body ?? '' }
  preview.value = undefined
  previewError.value = ''
  templating.value = channel
}

let previewed = 0
/** Asks the host to render the template on a sample notice, which also reports placeholders that do not exist. */
async function loadPreview() {
  const channel = templating.value
  if (!channel) return false
  const current = ++previewed
  try {
    const result = await query('notification-center.rules.preview', { channel: channel.id, template: templateDraft.value }) as { title: string; text: string; markdown?: string }
    if (current !== previewed) return false
    preview.value = result
    previewError.value = ''
    return true
  } catch (error) {
    if (current === previewed) previewError.value = errorMessage(error)
    return false
  }
}
let previewTimer: number | undefined
watch([templating, templateDraft], ([channel], [before]) => {
  window.clearTimeout(previewTimer)
  if (channel) previewTimer = window.setTimeout(() => { void loadPreview() }, channel === before ? 300 : 0)
}, { deep: true })

/** Puts a placeholder at the cursor of the body template. */
function insertPlaceholder(name: string) {
  const area = bodyInput.value?.textarea
  const text = templateDraft.value.body
  const start = area?.selectionStart ?? text.length
  const end = area?.selectionEnd ?? start
  templateDraft.value.body = `${text.slice(0, start)}{${name}}${text.slice(end)}`
  void nextTick(() => {
    area?.focus()
    area?.setSelectionRange(start + name.length + 2, start + name.length + 2)
  })
}

/** Keeps the template in the draft; it is saved with the other rules. */
async function applyTemplate() {
  const channel = templating.value
  if (!channel || !await loadPreview()) return
  const { title, body } = templateDraft.value
  editRoute(channel.id, next => {
    if (title.trim() || body.trim()) next.template = { ...title.trim() ? { title } : {}, ...body.trim() ? { body } : {} }
    else delete next.template
  })
  templating.value = undefined
}

async function save() {
  if (!draft.value) return
  saving.value = true
  try {
    const rules = await act('notification-center.rules.save', { rules: draft.value }) as Rules
    draft.value = structuredClone(rules)
    saved.value = canonical(rules)
    // Discarding later goes back to what was just saved, even before the refresh reloads the state.
    if (state.value) state.value = { ...state.value, rules }
    ElMessage.success(tr('推送规则已保存'))
    emit('changed')
  } catch (error) {
    ElMessage.error(errorMessage(error))
  } finally {
    saving.value = false
  }
}

function discard() {
  if (!state.value) return
  draft.value = structuredClone(state.value.rules)
}

async function prune() {
  if (dirty.value) {
    ElMessage.warning(tr('请先保存或放弃修改，再清理'))
    return
  }
  try { await ElMessageBox.confirm(tr('删除已不存在的种类和渠道的设置？它们的插件以后重新启用时将使用默认设置。'), tr('清理失效项'), { type: 'warning' }) }
  catch { return }
  try {
    await act('notification-center.rules.prune')
    emit('changed')
    await load(true)
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

function openTest(channel: Channel) {
  testing.value = channel
  testRecipient.value = ''
  testResult.value = ''
}

async function sendTest() {
  const channel = testing.value
  if (!channel) return
  testBusy.value = true
  testResult.value = ''
  try {
    const result = await act('notification-center.test', { channel: channel.id, ...testRecipient.value.trim() ? { recipient: testRecipient.value.trim() } : {} }) as { 状态: string }
    testResult.value = trf('测试通知{status}', { status: result.状态 })
  } catch (error) {
    testResult.value = errorMessage(error)
  } finally {
    testBusy.value = false
  }
}

const stamp = (time: string) => new Date(time).toLocaleString()
const staleCount = computed(() => (state.value?.stale.kinds.length ?? 0) + (state.value?.stale.channels.length ?? 0))

const guardUnload = (event: BeforeUnloadEvent) => { if (dirty.value) event.preventDefault() }
let removeGuard: (() => void) | undefined
onMounted(() => {
  removeGuard = registerLeaveGuard(() => !dirty.value || window.confirm(tr('推送规则有未保存的修改，确定离开？')))
  window.addEventListener('beforeunload', guardUnload)
})
onBeforeUnmount(() => {
  removeGuard?.()
  window.clearTimeout(previewTimer)
  window.removeEventListener('beforeunload', guardUnload)
})
watch(() => props.refresh, () => { void load() })
void load(true)
</script>

<template>
  <div class="rules-page">
    <section class="rules" :class="{ 'with-sidebar': sidebar }" :aria-busy="!draft && !loadError">
      <header class="rules-toolbar">
        <el-tag v-if="dirty" class="rules-dirty" type="warning" round role="status">{{ tr('有未保存的修改') }}</el-tag>
        <div class="rules-actions">
          <el-button type="primary" :icon="Check" :loading="saving" :disabled="!dirty" @click="save">{{ tr('保存') }}</el-button>
          <el-button :icon="RefreshLeft" :disabled="!dirty || saving" @click="discard">{{ tr('放弃修改') }}</el-button>
          <el-button text :icon="sidebar ? Expand : InfoFilled" :aria-pressed="sidebar" @click="sidebar = !sidebar">{{ tr(sidebar ? '收起侧栏' : '说明') }}</el-button>
        </div>
      </header>
      <el-alert v-if="loadError" class="rules-alert" :title="loadError" type="error" :closable="false" show-icon />
      <el-skeleton v-if="!draft && !loadError" class="rules-loading" :rows="8" animated />

      <div v-if="state && draft" class="rules-body">
        <div class="rules-canvas">
          <el-empty v-if="!state.channels.length" :image-size="72" :description="tr('还没有启用通知渠道。在插件中心启用通知插件后，可以在这里设置推送规则。')" />
          <table class="rules-grid" :style="{ '--channel-count': state.channels.length }">
            <thead>
              <tr>
                <th class="rules-corner" scope="col">{{ tr('通知种类') }}</th>
                <th v-for="channel in state.channels" :key="channel.id" scope="col" class="rules-channel">
                  <div class="rules-channel-head">
                    <strong :title="channel.label">{{ channel.label }}</strong>
                    <el-tag v-if="channel.unavailable" size="small" round type="danger" :title="channel.unavailable">{{ tr('不可用') }}</el-tag>
                    <el-tag v-else size="small" round type="success">{{ tr('可用') }}</el-tag>
                  </div>
                </th>
                <td class="rules-filler" aria-hidden="true" />
              </tr>
              <tr v-if="state.channels.length" class="rules-options">
                <th scope="row">{{ tr('渠道设置') }}</th>
                <td v-for="channel in state.channels" :key="channel.id">
                  <div class="rules-controls" role="group" :aria-label="channel.label">
                    <div class="rules-line">
                      <el-switch :model-value="route(channel.id).enabled" :active-text="tr('启用')"
                        @update:model-value="value => editRoute(channel.id, next => { next.enabled = value === true })" />
                      <el-button size="small" :icon="Promotion" @click="openTest(channel)">{{ tr('测试') }}</el-button>
                    </div>
                    <div class="rules-line">
                      <span class="rules-muted">{{ tr('最低级别') }}</span>
                      <el-select :model-value="route(channel.id).minLevel" size="small" :aria-label="tr('最低级别')"
                        @update:model-value="(value: Level) => editRoute(channel.id, next => { next.minLevel = value })">
                        <el-option v-for="option in levelOptions" :key="option.value" :value="option.value" :label="tr(option.label)" />
                      </el-select>
                    </div>
                    <el-checkbox :model-value="route(channel.id).queueDigest" size="small"
                      @update:model-value="value => editRoute(channel.id, next => { next.queueDigest = value === true })">{{ tr('队列内只发汇总') }}</el-checkbox>
                    <el-button size="small" :icon="EditPen" :type="route(channel.id).template ? 'primary' : undefined" plain
                      :title="route(channel.id).template ? tr('已设置模板') : undefined" @click="openTemplate(channel)">{{ tr('模板') }}</el-button>
                    <small v-if="channel.unavailable" class="rules-error">{{ channel.unavailable }}</small>
                    <small v-if="channel.last" class="rules-muted" :title="channel.last.error">{{ channel.last.status }} · {{ stamp(channel.last.time) }}</small>
                  </div>
                </td>
                <td class="rules-filler" aria-hidden="true" />
              </tr>
            </thead>
            <tbody>
              <template v-for="group in groups" :key="group.label">
                <tr class="rules-group-row"><th :colspan="state.channels.length + 2" scope="rowgroup"><span>{{ group.label }}</span></th></tr>
                <tr v-for="kind in group.kinds" :key="kind.kind" class="rules-row">
                  <th scope="row" class="rules-kind">
                    <div class="rules-kind-head">
                      <el-switch :model-value="kindOn(kind)" size="small" :aria-label="trf('推送「{title}」', { title: kind.title })"
                        @update:model-value="value => setKind(kind, value === true)" />
                      <span class="rules-kind-title">{{ kind.title }}</span>
                      <el-tag size="small" round :type="levelTones[kind.level]">{{ tr(levelLabels[kind.level]) }}</el-tag>
                      <el-tag v-if="kind.freeform" size="small" round type="primary">{{ tr('通用消息') }}</el-tag>
                    </div>
                    <small class="rules-muted rules-kind-note" :title="kind.kind">{{ kindNote(kind) }}</small>
                    <label class="rules-cooldown rules-muted">
                      <span>{{ tr('冷却') }}</span>
                      <el-input-number :model-value="draft.cooldowns[kind.kind] || undefined" size="small" :min="0" :max="state.cooldownMax" :step="1" step-strictly
                        :controls="false" placeholder="0" :aria-label="trf('「{title}」的冷却时间（分钟）', { title: kind.title })"
                        @update:model-value="value => setCooldown(kind.kind, value)" />
                      <span>{{ tr('分钟') }}</span>
                    </label>
                  </th>
                  <td v-for="channel in state.channels" :key="channel.id" :class="{ off: !kindOn(kind) || !route(channel.id).enabled }">
                    <el-select :model-value="cellValue(channel.id, kind.kind)" size="small" :disabled="!kindOn(kind)" :class="`rules-cell-${cellValue(channel.id, kind.kind)}`"
                      :aria-label="`${kind.title} · ${channel.label}`" @update:model-value="(value: 'level' | 'always' | 'never') => setCell(channel.id, kind.kind, value)">
                      <el-option value="level" :label="tr('按级别')" />
                      <el-option value="always" :label="tr('总是')" />
                      <el-option value="never" :label="tr('从不')" />
                    </el-select>
                  </td>
                  <td class="rules-filler" aria-hidden="true" />
                </tr>
              </template>
            </tbody>
          </table>
        </div>

        <aside v-if="sidebar" class="rules-sidebar" :aria-label="tr('说明')">
          <h2>{{ tr('说明') }}</h2>
          <p>{{ tr('每条通知都会先存进通知中心，再按这里的规则推送到渠道。') }}</p>
          <p>{{ tr('左侧开关决定一种通知是否推送到共享渠道；关闭后仍保存在通知中心。托管可以在编辑页按种类单独开启或关闭。') }}</p>
          <p>{{ tr('每个渠道只推送不低于「最低级别」的通知。单元格设为「总是」时忽略级别，设为「从不」时不推送。') }}</p>
          <p>{{ tr('「队列内只发汇总」开启后，队列中每个账号的运行结束通知不再推送到这个渠道，只发队列结束汇总。') }}</p>
          <p>{{ tr('冷却时间内，相同的通知在每个渠道只推送一次，其余只存进通知中心。种类、级别、托管、账号都相同才算相同。留空表示不限制。') }}</p>
          <p>{{ tr('「模板」可以改写一个渠道推送的标题和正文，也用于账号接收方和测试通知，不影响工作流发送的通知。') }}</p>
          <p>{{ tr('账号的单独通知不受这里的渠道开关和级别影响，在账号编辑页设置。') }}</p>
          <p>{{ tr('带「通用消息」标记的种类由插件自由决定内容。默认推送到共享渠道，账号需要自己勾选才会收到；关闭左侧开关后任何渠道都不推送，只存进通知中心。宿主限制每个插件每分钟推送的条数，超出的也只存进通知中心。') }}</p>
          <h2>{{ tr('清理失效项') }}</h2>
          <p>{{ tr('插件停用后，它的种类和渠道的设置会保留，以便重新启用时沿用。') }}</p>
          <ul v-if="staleCount" class="rules-stale">
            <li v-for="kind in state.stale.kinds" :key="kind">{{ tr('种类') }} {{ kind }}</li>
            <li v-for="channel in state.stale.channels" :key="channel">{{ tr('渠道') }} {{ channel }}</li>
          </ul>
          <p v-else class="rules-muted">{{ tr('没有失效项。') }}</p>
          <el-button :disabled="!staleCount" @click="prune">{{ tr('清理失效项') }}</el-button>
        </aside>
      </div>

      <el-dialog :model-value="!!testing" :title="trf('测试 {name}', { name: testing?.label ?? '' })" width="min(480px, 94vw)"
        @update:model-value="value => { if (!value) testing = undefined }">
        <div v-if="testing" class="rules-test">
          <label v-if="testing.recipient" class="rules-field">
            <span>{{ testing.recipient.label }}{{ tr('（可选，不保存）') }}</span>
            <el-input v-model="testRecipient" :type="testing.recipient.secret ? 'password' : 'text'" show-password
              :placeholder="testing.recipient.placeholder ?? tr('留空时发给渠道自己配置的接收方')" />
          </label>
          <p v-else class="rules-muted">{{ tr('发送一条测试通知到这个渠道配置的接收方。') }}</p>
          <p v-if="testResult" role="status">{{ testResult }}</p>
        </div>
        <template #footer>
          <el-button @click="testing = undefined">{{ tr('关闭') }}</el-button>
          <el-button type="primary" :loading="testBusy" @click="sendTest">{{ tr('发送测试通知') }}</el-button>
        </template>
      </el-dialog>

      <el-dialog :model-value="!!templating" :title="trf('{name} 的通知模板', { name: templating?.label ?? '' })" width="min(760px, 94vw)"
        @update:model-value="value => { if (!value) templating = undefined }">
        <div v-if="templating && state" class="rules-template">
          <label class="rules-field">
            <span>{{ tr('标题模板') }}</span>
            <el-input v-model="templateDraft.title" :maxlength="state.template.limits.title" :placeholder="tr('留空时使用默认标题')" />
          </label>
          <label class="rules-field">
            <span>{{ tr('正文模板') }}</span>
            <el-input ref="bodyInput" v-model="templateDraft.body" type="textarea" :autosize="{ minRows: 4, maxRows: 12 }" :maxlength="state.template.limits.body"
              :placeholder="tr('留空时使用默认正文')" />
          </label>
          <div class="rules-field">
            <span>{{ tr('可用的占位符') }}</span>
            <div class="rules-placeholders">
              <button v-for="item in state.template.placeholders" :key="item.name" type="button" :title="item.label" @click="insertPlaceholder(item.name)">
                <code>{{ '{' + item.name + '}' }}</code> {{ item.label }}
              </button>
            </div>
            <small class="rules-muted">{{ tr('点击插入到正文模板。只含占位符且没有内容的行会自动去掉。') }}</small>
          </div>
          <div class="rules-field">
            <span>{{ tr('预览（示例通知）') }}</span>
            <el-alert v-if="previewError" :title="previewError" type="error" :closable="false" show-icon />
            <div v-else-if="preview" class="rules-preview">
              <strong>{{ preview.title }}</strong>
              <pre>{{ preview.markdown ?? preview.text }}</pre>
            </div>
          </div>
        </div>
        <template #footer>
          <el-button :disabled="!templateDraft.title && !templateDraft.body" @click="templateDraft = { title: '', body: '' }">{{ tr('恢复默认') }}</el-button>
          <el-button type="primary" @click="applyTemplate">{{ tr('确定') }}</el-button>
        </template>
      </el-dialog>
    </section>
  </div>
</template>

<style scoped>
/* The matrix sits on one opaque panel, so no theme wallpaper shows between the toolbar and the table. */
.rules-page { height: 100%; min-height: 0; box-sizing: border-box; padding: 14px 18px 18px; }
.rules { display: grid; grid-template-rows: auto auto 1fr; height: 100%; min-height: 0; box-sizing: border-box; overflow: hidden;
  border: 1px solid var(--line); border-radius: 12px; background: var(--mas-surface); }
.rules-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; padding: 9px 14px 9px 18px; border-bottom: 1px solid var(--line); }
.rules-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-left: auto; }
.rules-actions .el-button { margin: 0; }
.rules-alert { margin: 8px 18px 0; width: auto; }
.rules-loading { grid-row: 3; padding: 18px; box-sizing: border-box; }
.rules-body { grid-row: 3; display: grid; grid-template-columns: minmax(0, 1fr); min-height: 0; }
.with-sidebar .rules-body { grid-template-columns: minmax(0, 1fr) 320px; }
.rules-canvas { --header-height: 44px; min-width: 0; min-height: 0; overflow: auto; container-type: inline-size; scroll-padding-top: var(--header-height); }
.rules-grid {
  --kind-width: clamp(240px, 34cqi, 440px);
  --channel-width: 260px;
  table-layout: fixed;
  width: 100%;
  min-width: calc(var(--kind-width) + var(--channel-count) * var(--channel-width));
  border-collapse: separate;
  border-spacing: 0;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.rules-grid th, .rules-grid td { border-bottom: 1px solid var(--line); padding: 10px 14px; vertical-align: middle; }
.rules-grid th { background: var(--mas-surface); font-weight: 500; text-align: left; }
.rules-grid th[scope="col"], .rules-grid thead tr:first-child .rules-filler { position: sticky; top: 0; z-index: 2; height: var(--header-height); background: var(--mas-surface); }
.rules-grid th[scope="col"] { padding-block: 6px; font-weight: 600; }
.rules-grid th[scope="row"] { position: sticky; left: 0; z-index: 1; border-right: 1px solid var(--line); }
.rules-grid th.rules-corner { left: 0; z-index: 3; width: var(--kind-width); padding-left: 18px; border-right: 1px solid var(--line); }
.rules-grid th.rules-channel { width: var(--channel-width); }
.rules-grid th.rules-kind, .rules-options > th { padding-left: 18px; }
.rules-channel-head, .rules-kind-head, .rules-line { display: flex; align-items: center; gap: 8px; }
.rules-channel-head strong { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.rules-grid .rules-options > th, .rules-grid .rules-options > td { border-bottom-width: 2px; vertical-align: top; }
.rules-controls { display: grid; justify-items: start; gap: 8px; }
.rules-line { justify-self: stretch; justify-content: space-between; }
.rules-line .el-select { width: 140px; }
.rules-controls .el-checkbox { height: auto; }
.rules-grid .rules-group-row th { padding: 6px 18px; background: var(--mas-subtle); color: var(--mas-secondary-text); font-size: 12px; font-weight: 600; letter-spacing: .04em; }
.rules-group-row span { position: sticky; left: 18px; display: inline-block; }
.rules-row:hover > th, .rules-row:hover > td { background: var(--mas-hover); }
.rules-kind-head { flex-wrap: wrap; gap: 4px 9px; }
.rules-kind-title { font-weight: 550; }
.rules-kind-note { display: block; margin: 2px 0 0 39px; line-height: 1.5; }
.rules-cooldown { display: flex; align-items: center; gap: 6px; margin: 5px 0 0 39px; }
.rules-cooldown .el-input-number { width: 68px; }
.rules-template { display: grid; gap: 14px; }
.rules-placeholders { display: flex; flex-wrap: wrap; gap: 6px; }
.rules-placeholders button { padding: 3px 9px; border: 1px solid var(--line); border-radius: 7px; background: transparent; color: var(--mas-secondary-text); font: inherit; font-size: 12px; cursor: pointer; }
.rules-placeholders button:hover { background: var(--mas-hover); }
.rules-placeholders button:focus-visible { outline: 2px solid var(--mas-focus); outline-offset: 1px; }
.rules-preview { display: grid; gap: 6px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 7px; background: var(--mas-subtle); font-size: 13px; }
.rules-preview pre { margin: 0; max-height: 240px; overflow: auto; font: inherit; line-height: 1.7; white-space: pre-wrap; overflow-wrap: anywhere; }
.rules-grid tbody td .el-select { width: 120px; }
/* A cell that overrides the level rule stands out from the ones that follow it. */
.rules-cell-always :deep(.el-select__selected-item) { color: var(--el-color-success); font-weight: 600; }
.rules-cell-never :deep(.el-select__selected-item) { color: var(--el-color-danger); font-weight: 600; }
.rules-grid td.off { opacity: .55; }
.rules-muted { color: var(--muted); font-size: 12px; font-weight: 400; }
.rules-error { color: var(--el-color-danger); font-size: 12px; }
.rules-sidebar { min-height: 0; overflow: auto; border-left: 1px solid var(--line); padding: 8px 16px 18px; font-size: 13px; line-height: 1.7; }
.rules-sidebar h2 { font-size: 14px; margin: 12px 0 4px; }
.rules-sidebar p { margin: 6px 0; }
.rules-stale { padding-left: 18px; margin: 6px 0; overflow-wrap: anywhere; }
.rules-test { display: grid; gap: 8px; }
.rules-field { display: grid; gap: 4px; }
.rules-field > span { color: var(--muted); font-size: 12px; }
@container (max-width: 520px) {
  .rules-grid { --kind-width: 46cqi; --channel-width: max(200px, 54cqi); }
  .rules-grid th, .rules-grid td { padding-inline: 8px; }
  .rules-kind-note, .rules-cooldown { margin-left: 0; }
}
@media (max-width: 900px) {
  .rules-page { padding: 10px; }
  .with-sidebar .rules-body { grid-template-columns: minmax(0, 1fr); }
  .rules-sidebar { border-left: 0; border-top: 1px solid var(--line); }
}
</style>
