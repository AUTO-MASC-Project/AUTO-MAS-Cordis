<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { act, errorMessage, query, type PluginDetail } from './api'
import { tr } from './locale'
import SchemaEditor from './SchemaEditor.vue'
import { session } from './session'

const props = defineProps<{ id: string; refresh: number }>()
const emit = defineEmits<{ changed: [] }>()
const detail = shallowRef<PluginDetail>()
const draft = ref<unknown>()
const dirty = ref(false)
const valid = ref(true)
const saving = ref(false)
const error = ref('')
const profile = computed(() => detail.value?.profiles?.items.find(item => item.id === detail.value?.profiles?.active))
let request: AbortController | undefined
let disposed = false

async function load(discard = false) {
  if (dirty.value && !discard || saving.value || disposed) return
  request?.abort()
  const controller = request = new AbortController()
  error.value = ''
  try {
    const result = await query<PluginDetail>('plugins.detail', { id: props.id }, controller.signal)
    if (controller.signal.aborted || dirty.value && !discard) return
    detail.value = result
    draft.value = result.config
    dirty.value = false
  } catch (cause) {
    if (!controller.signal.aborted) error.value = errorMessage(cause)
  }
}

async function save() {
  if (saving.value || !valid.value || !dirty.value || !detail.value?.editable) return
  request?.abort()
  saving.value = true
  error.value = ''
  try {
    const saved = await act('plugins.save', { id: props.id, config: draft.value, profileId: profile.value?.id })
    if (disposed) return
    draft.value = saved
    detail.value = { ...detail.value, config: saved }
    dirty.value = false
    emit('changed')
  } catch (cause) {
    if (!disposed) error.value = errorMessage(cause)
  } finally { saving.value = false }
}

watch(() => props.refresh, () => void load(), { immediate: true })
onBeforeUnmount(() => { disposed = true; request?.abort() })
</script>

<template>
  <form class="settings-plugin-config" @submit.prevent="save">
    <el-alert v-if="error || detail?.configError || detail?.configValidationError"
      :title="error || detail?.configError || detail?.configValidationError" type="error" :closable="false" show-icon />
    <SchemaEditor v-if="detail?.schema" :key="profile?.id" :schema="detail.schema" :model-value="draft"
      :disabled="saving || detail.editable === false" :saved="id === 'auth' ? undefined : { plugin: id, config: detail.config }" @validity="valid = $event" @update:model-value="draft = $event; dirty = true" />
    <div class="settings-plugin-actions">
      <el-button v-if="session.level >= 4" tag="a" :href="`/plugins?plugin=${encodeURIComponent(id)}`">{{ tr('插件详情') }}</el-button>
      <span v-if="detail?.profiles && detail.profiles.items.length > 1">{{ profile?.name }}</span>
      <el-button v-if="dirty" native-type="button" :disabled="saving" @click="load(true)">{{ tr('重新读取配置') }}</el-button>
      <el-button v-if="detail?.editable" type="primary" native-type="submit" :loading="saving" :disabled="!dirty || !valid">{{ tr('保存配置') }}</el-button>
    </div>
  </form>
</template>

<style scoped>
.settings-plugin-config { display: grid; gap: 12px; padding: 0 20px 16px; }
.settings-plugin-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; }
.settings-plugin-actions .el-button + .el-button { margin-left: 0; }
</style>
