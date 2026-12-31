<script setup lang="ts">
import { ArrowDown } from '@element-plus/icons-vue'
import { ElDropdown, ElDropdownItem, ElDropdownMenu } from 'element-plus'
import 'element-plus/es/components/dropdown/style/css'
import 'element-plus/es/components/dropdown-menu/style/css'
import 'element-plus/es/components/dropdown-item/style/css'
import { computed } from 'vue'
import type { RowAction } from './api'
import { evaluateCondition } from '../server/fields'
import { expandHref } from './navigation'
import { tr } from './locale'

const props = defineProps<{
  actions: RowAction[]
  row: Record<string, unknown>
  disabled?: boolean
  busy?: string
}>()
const emit = defineEmits<{ execute: [action: RowAction]; navigate: [href: string] }>()

const actions = computed(() => props.actions.flatMap(action => {
  if (action.visibleWhen && !evaluateCondition(action.visibleWhen, key => props.row[key])) return []
  if (action.href) {
    const href = expandHref(action.href, props.row)
    return href ? [{ ...action, href }] : []
  }
  return action.id ? [action] : []
}))
// More than three buttons would widen the table, so the rest go into a menu, like the actions declared for it.
const shown = computed(() => {
  const buttons = actions.value.filter(action => !action.menu)
  return buttons.length > 3 ? buttons.slice(0, 2) : buttons
})
const rest = computed(() => actions.value.filter(action => !shown.value.includes(action)))

function choose(action: RowAction) {
  if (action.href) emit('navigate', action.href)
  else emit('execute', action)
}
</script>

<template>
  <div v-if="actions.length" class="action-buttons">
    <template v-for="action in shown" :key="action.href ?? action.id">
      <el-button v-if="action.href" tag="a" size="small" :href="action.href">{{ tr(action.label) }}</el-button>
      <el-button v-else type="primary" plain size="small" :loading="busy === action.id" :disabled="disabled" @click="emit('execute', action)">
        {{ tr(action.label) }}
      </el-button>
    </template>
    <ElDropdown v-if="rest.length" trigger="click" @command="choose">
      <el-button size="small" :loading="rest.some(action => busy === action.id)" :disabled="disabled">
        {{ tr('更多') }}<ArrowDown class="action-more" aria-hidden="true" />
      </el-button>
      <template #dropdown>
        <ElDropdownMenu>
          <ElDropdownItem v-for="action in rest" :key="action.href ?? action.id" :command="action">{{ tr(action.label) }}</ElDropdownItem>
        </ElDropdownMenu>
      </template>
    </ElDropdown>
  </div>
</template>
