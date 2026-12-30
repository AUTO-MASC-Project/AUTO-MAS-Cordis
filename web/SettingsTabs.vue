<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { internalHref } from './navigation'
import { tr } from './locale'

type SettingsTab = { id: string; label: string; href: string }

const props = defineProps<{ tabs: SettingsTab[]; active?: string; label?: string }>()
const links = computed(() => props.tabs.flatMap(tab => {
  const href = internalHref(tab.href)
  return href ? [{ ...tab, href }] : []
}))
const focused = ref<string>()
const tabStop = computed(() => {
  return links.value.find(tab => tab.id === focused.value)?.id
    ?? links.value.find(tab => tab.id === props.active)?.id
    ?? links.value[0]?.id
})

const list = ref<HTMLElement>()
/** Brings the open tab into a row that is wider than the window, without moving the page. */
async function showActive() {
  await nextTick()
  const row = list.value
  const tab = row?.querySelector<HTMLElement>('[aria-selected="true"]')
  if (row && tab) row.scrollLeft = tab.offsetLeft - (row.clientWidth - tab.offsetWidth) / 2
}
watch(() => props.active, showActive)
onMounted(showActive)

function resetFocus(event: FocusEvent) {
  const tablist = event.currentTarget as HTMLElement
  if (!(event.relatedTarget instanceof Node) || !tablist.contains(event.relatedTarget)) focused.value = undefined
}

function navigateTabs(event: KeyboardEvent, position: number) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const tab = event.currentTarget as HTMLAnchorElement
  if (event.key === ' ') {
    event.preventDefault()
    if (!event.repeat) tab.click()
    return
  }
  const count = links.value.length
  let next: number
  switch (event.key) {
    case 'ArrowLeft': next = (position - 1 + count) % count; break
    case 'ArrowRight': next = (position + 1) % count; break
    case 'Home': next = 0; break
    case 'End': next = count - 1; break
    default: return
  }
  event.preventDefault()
  tab.parentElement?.querySelectorAll<HTMLAnchorElement>('[role="tab"]')[next]?.focus()
}
</script>

<template>
  <div v-if="links.length" ref="list" class="settings-tabs" role="tablist" :aria-label="label ?? '设置分类'" @focusout="resetFocus">
    <a
      v-for="(tab, index) in links" :id="`settings-tab-${tab.id}`" :key="tab.id" :href="tab.href"
      class="settings-tab" role="tab" :aria-selected="tab.id === active" aria-controls="settings-tabpanel"
      :tabindex="tab.id === tabStop ? 0 : -1" @focus="focused = tab.id" @keydown="navigateTabs($event, index)"
    >{{ tr(tab.label) }}</a>
  </div>
</template>

<style scoped>
.settings-tabs {
  position: relative;
  display: flex;
  flex: 1 1 100%;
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
/* Every plugin adds a tab, so a narrow window keeps them in one row that scrolls. */
@media (max-width: 800px) {
  .settings-tabs { flex-wrap: nowrap; overflow-x: auto; scrollbar-width: thin; scrollbar-color: var(--mas-accent-border) transparent; }
  .settings-tab { flex: none; max-width: none; white-space: nowrap; }
}
@media (max-width: 480px) {
  .settings-tabs { gap: 4px; padding-inline: 7px; }
  .settings-tab { min-height: 44px; padding-inline: 10px; }
}
</style>
