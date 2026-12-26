<script setup lang="ts">
import { computed, type Component } from 'vue'
import { Close } from '@element-plus/icons-vue'

export type SidePanel = { key: string; label: string; title?: string; icon: Component; badge?: number; width?: number }

/**
 * The right edge of a workspace: a rail of buttons, and at most one open panel next to it.
 * Nothing is open at first, so the canvas has the page. The last choice is remembered per workspace.
 */
const props = defineProps<{ name: string; panels: SidePanel[] }>()
const open = defineModel<string>('open', { default: '' })
const storageKey = `mas.workflow.side.${props.name}`
try {
  const stored = localStorage.getItem(storageKey)
  if (stored && props.panels.some(panel => panel.key === stored)) open.value = stored
} catch { /* Storage can be unavailable. The panels then start closed. */ }

const current = computed(() => props.panels.find(panel => panel.key === open.value))
const title = (panel: SidePanel) => panel.title ?? panel.label

function show(key: string) {
  open.value = key
  try { key ? localStorage.setItem(storageKey, key) : localStorage.removeItem(storageKey) } catch { /* Not remembered. */ }
}
</script>

<template>
  <div class="blockly-side-host">
    <section v-if="current" :id="`blockly-side-${props.name}`" class="blockly-side" :aria-labelledby="`blockly-side-${props.name}-heading`"
      :style="current.width ? { '--blockly-side-width': `${current.width}px` } : undefined">
      <header class="blockly-side-heading">
        <h2 :id="`blockly-side-${props.name}-heading`">{{ title(current) }}</h2>
        <el-button :icon="Close" text size="small" title="收起侧栏" aria-label="收起侧栏" @click="show('')" />
      </header>
      <div class="blockly-side-body"><slot :name="current.key" /></div>
    </section>
    <nav class="blockly-rail" aria-label="侧栏">
      <button v-for="panel in props.panels" :key="panel.key" type="button" class="blockly-rail-button" :title="title(panel)" :aria-label="title(panel)"
        :aria-expanded="open === panel.key" :aria-controls="`blockly-side-${props.name}`" @click="show(open === panel.key ? '' : panel.key)">
        <el-icon aria-hidden="true"><component :is="panel.icon" /></el-icon>
        <span aria-hidden="true">{{ panel.label }}</span>
        <i v-if="panel.badge" class="blockly-rail-badge" aria-hidden="true">{{ panel.badge }}</i>
      </button>
    </nav>
  </div>
</template>
