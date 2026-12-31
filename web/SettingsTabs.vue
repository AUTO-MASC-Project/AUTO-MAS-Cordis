<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { internalHref } from './navigation'
import { groupTitles } from './plugin-manager/presentation'
import { tr } from './locale'

type SettingsTab = { id: string; label: string; href: string; group?: string }

const props = defineProps<{ tabs: SettingsTab[]; active?: string; label?: string }>()
const emit = defineEmits<{ navigate: [href: string] }>()
const links = computed(() => props.tabs.flatMap(tab => {
  const href = internalHref(tab.href)
  return href ? [{ ...tab, href }] : []
}))
/** Tabs that name groups are listed at the side under their headings. */
const grouped = computed(() => links.value.some(tab => tab.group))
const titles: Record<string, string> = { general: '通用', other: '其他', ...groupTitles }
const groups = computed(() => {
  const found = new Map<string, typeof links.value>()
  for (const tab of links.value) found.set(tab.group ?? '', [...found.get(tab.group ?? '') ?? [], tab])
  // General settings come first and ungrouped plugins last.
  const rank = (name: string) => name === 'general' ? -1 : name === 'other' ? 1 : 0
  return [...found].sort(([a], [b]) => rank(a) - rank(b)).map(([name, tabs]) => ({ name, title: titles[name] ?? name, tabs }))
})
const ordered = computed(() => grouped.value ? groups.value.flatMap(group => group.tabs) : links.value)
const focused = ref<string>()
const tabStop = computed(() => {
  return ordered.value.find(tab => tab.id === focused.value)?.id
    ?? ordered.value.find(tab => tab.id === props.active)?.id
    ?? ordered.value[0]?.id
})

const list = ref<HTMLElement>()
/** Brings the open tab into a list longer than the window, without moving the page. */
async function showActive() {
  await nextTick()
  const box = list.value
  const tab = box?.querySelector<HTMLElement>('[aria-selected="true"]')
  if (!box || !tab) return
  if (grouped.value) box.scrollTop = tab.offsetTop - (box.clientHeight - tab.offsetHeight) / 2
  else box.scrollLeft = tab.offsetLeft - (box.clientWidth - tab.offsetWidth) / 2
}
watch(() => props.active, showActive)
onMounted(showActive)

function resetFocus(event: FocusEvent) {
  const tablist = event.currentTarget as HTMLElement
  if (!(event.relatedTarget instanceof Node) || !tablist.contains(event.relatedTarget)) focused.value = undefined
}

function choose(event: Event) {
  const tab = links.value.find(tab => tab.id === (event.target as HTMLSelectElement).value)
  if (tab) emit('navigate', tab.href)
}

function navigateTabs(event: KeyboardEvent, id: string) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const tab = event.currentTarget as HTMLAnchorElement
  if (event.key === ' ') {
    event.preventDefault()
    if (!event.repeat) tab.click()
    return
  }
  const count = ordered.value.length
  const position = ordered.value.findIndex(item => item.id === id)
  let next: number
  switch (event.key) {
    case 'ArrowLeft': case 'ArrowUp': next = (position - 1 + count) % count; break
    case 'ArrowRight': case 'ArrowDown': next = (position + 1) % count; break
    case 'Home': next = 0; break
    case 'End': next = count - 1; break
    default: return
  }
  event.preventDefault()
  list.value?.querySelectorAll<HTMLAnchorElement>('[role="tab"]')[next]?.focus()
}
</script>

<template>
  <div v-if="links.length" class="settings-nav" :class="{ 'settings-nav-grouped': grouped }">
    <select v-if="grouped" class="settings-select" :aria-label="label ?? '设置分类'" :value="active" @change="choose">
      <optgroup v-for="group in groups" :key="group.name" :label="tr(group.title)">
        <option v-for="tab in group.tabs" :key="tab.id" :value="tab.id">{{ tr(tab.label) }}</option>
      </optgroup>
    </select>
    <div ref="list" class="settings-tabs" role="tablist" :aria-label="label ?? '设置分类'" :aria-orientation="grouped ? 'vertical' : undefined" @focusout="resetFocus">
      <template v-for="group in groups" :key="group.name">
        <p v-if="grouped" class="settings-group" role="presentation">{{ tr(group.title) }}</p>
        <a
          v-for="tab in group.tabs" :id="`settings-tab-${tab.id}`" :key="tab.id" :href="tab.href"
          class="settings-tab" role="tab" :aria-selected="tab.id === active" aria-controls="settings-tabpanel"
          :tabindex="tab.id === tabStop ? 0 : -1" @focus="focused = tab.id" @keydown="navigateTabs($event, tab.id)"
        >{{ tr(tab.label) }}</a>
      </template>
    </div>
  </div>
</template>

<style scoped>
.settings-nav { flex: 1 1 100%; min-width: 0; }
.settings-select { display: none; }
.settings-tabs {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 9px;
  min-width: 0;
  padding: 5px 11px 0;
  border: 1px solid var(--mas-border);
  border-radius: 11px;
  background: var(--mas-surface);
}
.settings-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 43px;
  max-width: 100%;
  padding: 7px 13px 5px;
  border-bottom: 2px solid transparent;
  border-radius: 7px 7px 0 0;
  color: var(--mas-muted);
  font-size: 14px;
  font-weight: 550;
  text-align: center;
  overflow-wrap: anywhere;
}
.settings-tab:hover { background: var(--mas-hover); color: var(--mas-text); }
.settings-tab[aria-selected='true'] {
  border-bottom-color: var(--mas-primary);
  background: var(--mas-selected);
  color: var(--mas-text);
  font-weight: 650;
}
.settings-tab:focus-visible { outline: 2px solid var(--mas-focus); outline-offset: -3px; }
.settings-nav-grouped .settings-tabs { flex-direction: column; flex-wrap: nowrap; gap: 1px; max-height: inherit; overflow-y: auto; padding: 6px; scrollbar-width: thin; }
.settings-nav-grouped .settings-tab { justify-content: flex-start; flex: none; min-height: 32px; padding: 5px 10px; border: 0; border-left: 2px solid transparent; border-radius: 6px; font-size: 13px; text-align: left; }
.settings-nav-grouped .settings-tab[aria-selected='true'] { border-left-color: var(--mas-primary); }
.settings-group { margin: 8px 0 2px; padding: 0 10px; color: var(--mas-muted); font-size: 11px; font-weight: 700; }
.settings-group:first-child { margin-top: 2px; }
/* Every plugin adds a tab, so a narrow window keeps ungrouped ones in one row that scrolls and offers grouped ones as a list. */
@media (max-width: 800px) {
  .settings-tabs { flex-wrap: nowrap; overflow-x: auto; scrollbar-width: thin; scrollbar-color: var(--mas-accent-border) transparent; }
  .settings-tab { flex: none; max-width: none; white-space: nowrap; }
  .settings-nav-grouped .settings-tabs { display: none; }
  .settings-nav-grouped .settings-select { display: block; width: 100%; min-height: 40px; padding: 7px 10px; border: 1px solid var(--mas-border); border-radius: 9px; background: var(--mas-surface); color: var(--mas-text); font: inherit; font-size: 14px; }
}
@media (max-width: 480px) {
  .settings-tabs { gap: 4px; padding-inline: 7px; }
  .settings-tab { min-height: 44px; padding-inline: 10px; }
}
</style>
