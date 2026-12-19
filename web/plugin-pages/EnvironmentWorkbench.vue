<script setup lang="ts">
import { computed } from 'vue'
import type { Page } from '../api'
import SettingsTabs from '../SettingsTabs.vue'
import InstallationList from './InstallationList.vue'
import TargetList from './TargetList.vue'

type Tab = 'emulators' | 'games' | 'installations'

const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: [] }>()
const tabs: { id: Tab; label: string; href: string }[] = [
  { id: 'emulators', label: '模拟器', href: '/environment?tab=emulators' },
  { id: 'games', label: '游戏', href: '/environment?tab=games' },
  { id: 'installations', label: '脚本程序', href: '/environment?tab=installations' },
]
// The page object is replaced on every navigation, so reading it re-evaluates the tab from the address.
const active = computed<Tab>(() => {
  void props.page
  const tab = new URLSearchParams(window.location.search).get('tab')
  return tabs.find(item => item.id === tab)?.id ?? 'emulators'
})
</script>

<template>
  <div class="environment-workbench">
    <SettingsTabs :tabs="tabs" :active="active" label="运行环境分类" />
    <div id="settings-tabpanel" role="tabpanel" :aria-labelledby="`settings-tab-${active}`">
      <InstallationList v-if="active === 'installations'" :refresh="refresh" @changed="emit('changed')" />
      <TargetList v-else :key="active" :section="active" :refresh="refresh" @changed="emit('changed')" />
    </div>
  </div>
</template>

<style scoped>
.environment-workbench { display: flex; flex-direction: column; gap: 14px; }
</style>
