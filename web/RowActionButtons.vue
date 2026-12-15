<script setup lang="ts">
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
const emit = defineEmits<{ execute: [action: RowAction] }>()

const actions = computed(() => props.actions.flatMap(action => {
  if (action.visibleWhen && !evaluateCondition(action.visibleWhen, key => props.row[key])) return []
  if (action.href) {
    const href = expandHref(action.href, props.row)
    return href ? [{ ...action, href }] : []
  }
  return action.id ? [action] : []
}))
</script>

<template>
  <div v-if="actions.length" class="action-buttons">
    <template v-for="action in actions" :key="action.href ?? action.id">
      <el-button v-if="action.href" tag="a" size="small" :href="action.href">{{ tr(action.label) }}</el-button>
      <el-button v-else type="primary" plain size="small" :loading="busy === action.id" :disabled="disabled" @click="emit('execute', action)">
        {{ tr(action.label) }}
      </el-button>
    </template>
  </div>
</template>
