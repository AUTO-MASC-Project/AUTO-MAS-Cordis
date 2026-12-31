<script setup lang="ts">
import { ArrowRight } from '@element-plus/icons-vue'
import { ElDialog } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import { computed, ref } from 'vue'
import type { Widget } from './api'
import { tr } from './locale'
import WidgetSection from './WidgetSection.vue'
import type { AppearanceSnapshot, ThemePreference, ThemePreview } from './theme'

/** The components of a declarative page, arranged as docs/contracts/ui.md §2.8 says. */
const props = defineProps<{ widgets: Widget[]; refresh: number; compactTables: boolean; appearancePreference?: ThemePreference }>()
const emit = defineEmits<{
  changed: []
  authChanged: []
  navigate: [href: string]
  relocate: [href: string]
  themePreview: [preview?: ThemePreview]
  themeSaved: [snapshot: AppearanceSnapshot]
}>()

type Item = { key: string; widget: Widget }
type Entry = { key: string; kind: 'widget' | 'toolbar' | 'notice'; items: Item[] }

const items = computed<Item[]>(() => props.widgets.map((widget, index) => ({
  key: `${widget.type}:${widget.query ?? widget.action ?? widget.title}:${index}`, widget,
})))

function arrange(list: Item[]) {
  const entries: Entry[] = []
  for (const item of list) {
    const { type, dialog, collapsed } = item.widget
    const kind = type === 'form' && dialog ? 'toolbar' : type === 'text' && collapsed ? 'notice' : 'widget'
    const previous = entries.at(-1)
    if (kind !== 'widget' && previous?.kind === kind) previous.items.push(item)
    else entries.push({ key: item.key, kind, items: [item] })
  }
  return entries
}

const tabs = computed(() => [...new Set(items.value.flatMap(({ widget }) => widget.tab ? [widget.tab] : []))])
const tabbed = computed(() => tabs.value.length > 1)
const selected = ref(new URL(window.location.href).searchParams.get('section') ?? '')
const active = computed(() => tabs.value.includes(selected.value) ? selected.value : tabs.value[0])
const groups = computed(() => [
  { tab: undefined, entries: arrange(items.value.filter(({ widget }) => !tabbed.value || !widget.tab)) },
  ...tabbed.value ? tabs.value.map(tab => ({ tab, entries: arrange(items.value.filter(({ widget }) => widget.tab === tab)) })) : [],
])

// The address keeps the tab, so a reload or the back button returns to it.
function select(tab: string) {
  selected.value = tab
  const url = new URL(window.location.href)
  url.searchParams.set('section', tab)
  emit('relocate', `${url.pathname}${url.search}${url.hash}`)
}

function moveTab(event: KeyboardEvent, position: number) {
  const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
  if (!step) return
  event.preventDefault()
  const next = (position + step + tabs.value.length) % tabs.value.length
  select(tabs.value[next])
  const row = (event.currentTarget as HTMLElement).parentElement
  row?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus()
}

/** Entries marked `aside` make a second column beside the others. */
function columns(entries: Entry[]) {
  const aside = entries.filter(entry => entry.items[0].widget.aside)
  return aside.length && aside.length < entries.length ? [entries.filter(entry => !aside.includes(entry)), aside] : [entries]
}

const openKey = ref<string>()
const openItem = computed(() => items.value.find(item => item.key === openKey.value))
const openNotices = ref<string[]>([])
function toggleNotice(key: string) {
  openNotices.value = openNotices.value.includes(key) ? openNotices.value.filter(item => item !== key) : [...openNotices.value, key]
}

function submitted(widget: Widget) {
  // A result, such as a token shown only once, stays until the dialog is closed.
  if (!widget.result) openKey.value = undefined
}
</script>

<template>
  <template v-for="group in groups" :key="group.tab ?? ''">
    <div v-if="group.tab === tabs[0] && tabbed" class="section-tabs" role="tablist" :aria-label="tr('页面分区')">
      <button v-for="(tab, index) in tabs" :key="tab" type="button" class="section-tab" role="tab" :aria-selected="tab === active"
        :tabindex="tab === active ? 0 : -1" @click="select(tab)" @keydown="moveTab($event, index)">{{ tr(tab) }}</button>
    </div>
    <div v-show="!group.tab || group.tab === active" :class="group.tab ? 'section-panel' : 'section-common'" :role="group.tab ? 'tabpanel' : undefined">
      <div v-for="split in [columns(group.entries)]" :key="split.length" :class="split.length > 1 ? 'widget-columns' : 'widget-flow'">
      <div v-for="(column, side) in split" :key="side" class="widget-column">
      <template v-for="entry in column" :key="entry.key">
        <div v-if="entry.kind === 'toolbar'" class="widget-toolbar">
          <el-button v-for="(item, index) in entry.items" :key="item.key" :type="index === 0 ? 'primary' : undefined" @click="openKey = item.key">
            {{ tr(item.widget.title) }}
          </el-button>
        </div>
        <section v-else-if="entry.kind === 'notice'" class="widget widget-notice" data-mas-surface="panel">
          <button type="button" class="notice-header" :aria-expanded="openNotices.includes(entry.key)" @click="toggleNotice(entry.key)">
            <ArrowRight aria-hidden="true" />{{ tr(entry.items[0].widget.title) }}
          </button>
          <div v-if="openNotices.includes(entry.key)" class="notice-body">
            <WidgetSection v-for="item in entry.items" :key="item.key" :widget="item.widget" :refresh="refresh" :compact-tables="compactTables" />
          </div>
        </section>
        <template v-else>
          <slot v-if="entry.items[0].widget.type === 'plugin-manager'" name="plugin-manager" />
          <WidgetSection v-else :widget="entry.items[0].widget" :refresh="refresh" :compact-tables="compactTables"
            :appearance-preference="appearancePreference" @changed="emit('changed')" @navigate="emit('navigate', $event)"
            @auth-changed="emit('authChanged')" @theme-preview="emit('themePreview', $event)" @theme-saved="emit('themeSaved', $event)" />
        </template>
      </template>
      </div>
      </div>
    </div>
  </template>
  <ElDialog v-if="openItem" :model-value="true" :title="tr(openItem.widget.title)" class="widget-dialog" width="min(640px, calc(100vw - 24px))"
    @close="openKey = undefined">
    <WidgetSection :key="openItem.key" in-dialog :widget="openItem.widget" :refresh="refresh" :compact-tables="compactTables"
      @changed="emit('changed')" @navigate="emit('navigate', $event)" @auth-changed="emit('authChanged')" @submitted="submitted(openItem.widget)" />
  </ElDialog>
</template>
