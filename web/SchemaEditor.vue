<script setup lang="ts">
import { computed, provide, reactive, watch } from 'vue'
import type { SchemaNode } from '../server/schema'
import { schemaSecrets, type SecretPath } from './saved-secret'
import SchemaField from './SchemaField.vue'

const props = defineProps<{
  schema: SchemaNode; modelValue: unknown; disabled?: boolean
  /** The plugin these settings belong to and its saved settings, so that saved secrets can be viewed. */
  saved?: { plugin: string; config: unknown }
}>()
const emit = defineEmits<{ 'update:modelValue': [value: unknown]; validity: [valid: boolean] }>()
const invalid = reactive(new Set<symbol>())
provide<(item: symbol, invalid: boolean) => void>('schema-validity', (item, error) => {
  if (error) invalid.add(item)
  else invalid.delete(item)
})
watch(() => invalid.size === 0, valid => emit('validity', valid), { immediate: true })
/** A list position names a saved secret only while that row is still the saved one: rows can be moved, added and removed. */
function unchangedRows(path: SecretPath) {
  let draft: any = props.modelValue
  let config: any = props.saved?.config
  for (const key of path) {
    draft = draft?.[key]
    config = config?.[key]
    if (typeof key === 'number' && (config === undefined || JSON.stringify(draft) !== JSON.stringify(config))) return false
  }
  return true
}
provide(schemaSecrets, path => props.saved && unchangedRows(path) ? { source: 'plugins.secret', input: { id: props.saved.plugin, path } } : undefined)
const references = computed(() => {
  const found = new Map<string | number, SchemaNode>()
  const visit = (node?: SchemaNode) => {
    if (!node || (node.id !== undefined && found.has(node.id))) return
    if (node.id !== undefined) found.set(node.id, node)
    visit(node.inner)
    visit(node.key)
    node.list?.forEach(visit)
    Object.values(node.dict ?? {}).forEach(visit)
  }
  visit(props.schema)
  return found
})
</script>

<template>
  <div class="masc-schema" :aria-disabled="disabled ? 'true' : undefined">
    <SchemaField :node="schema" :model-value="modelValue" :references="references" :depth="0" :disabled="disabled"
      @update:model-value="emit('update:modelValue', $event)" />
  </div>
</template>

<style>
.masc-schema { --schema-border: var(--mas-border); --schema-muted: var(--mas-muted); --schema-accent: var(--mas-primary); color: var(--mas-text); min-width: 0; container-type: inline-size; }
.masc-schema button:not(.el-button) { font: inherit; }
</style>
