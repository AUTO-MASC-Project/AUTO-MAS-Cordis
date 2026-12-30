<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { act, errorMessage, query, type PluginDetail } from './api'
import { tr } from './locale'
import { registerLeaveGuard } from './navigation'
import PluginProfiles from './plugin-manager/PluginProfiles.vue'
import SchemaEditor from './SchemaEditor.vue'
import { session } from './session'

const props = defineProps<{ id: string; refresh: number
  /** Inside the details of the plugin, which it does not need to link to. */
  embedded?: boolean }>()
const emit = defineEmits<{ changed: []; authChanged: [] }>()
const detail = shallowRef<PluginDetail>()
const draft = ref<unknown>()
const dirty = ref(false)
const valid = ref(true)
const saving = ref(false)
const error = ref('')
const profilesOpen = ref(false)
const administrator = computed(() => session.level >= 4)
const profile = computed(() => detail.value?.profiles?.items.find(item => item.id === detail.value?.profiles?.active))
let request: AbortController | undefined
let disposed = false
let removeGuard: (() => void) | undefined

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
    detail.value = { ...detail.value, config: saved, configValidationError: undefined }
    dirty.value = false
    ElMessage.success(tr('插件配置已保存'))
    if (props.id === 'auth') emit('authChanged')
    emit('changed')
  } catch (cause) {
    if (!disposed) error.value = errorMessage(cause)
  } finally { saving.value = false }
}

function guardUnload(event: BeforeUnloadEvent) { if (dirty.value) event.preventDefault() }

/** Other profiles can be managed next to unsaved changes; switching to one replaces the form. */
async function profilesChanged(switched: boolean) {
  if (switched || !dirty.value) await load(true)
  else {
    const { profiles } = await query<PluginDetail>('plugins.detail', { id: props.id })
    if (detail.value) detail.value = { ...detail.value, profiles }
  }
  emit('changed')
}

watch(() => props.refresh, () => void load(), { immediate: true })
onMounted(() => {
  removeGuard = registerLeaveGuard(() => !dirty.value || window.confirm(tr('插件配置有未保存的修改，确定离开？')))
  window.addEventListener('beforeunload', guardUnload)
})
onBeforeUnmount(() => {
  disposed = true
  request?.abort()
  removeGuard?.()
  window.removeEventListener('beforeunload', guardUnload)
})
</script>

<template>
  <form class="settings-plugin-config" @submit.prevent="save">
    <el-alert v-if="error || detail?.configError || detail?.configValidationError"
      :title="error || detail?.configError || detail?.configValidationError" type="error" :closable="false" show-icon />
    <SchemaEditor v-if="detail?.schema" :key="profile?.id" :schema="detail.schema" :model-value="draft"
      :disabled="saving || detail.editable === false" :saved="id === 'auth' ? undefined : { plugin: id, config: detail.config }" @validity="valid = $event" @update:model-value="draft = $event; dirty = true" />
    <div class="settings-plugin-actions">
      <el-button v-if="administrator && detail?.profiles" class="settings-plugin-profile" text native-type="button" @click="profilesOpen = true">{{
        detail.profiles.items.length > 1 ? profile?.name : tr('多份配置') }}</el-button>
      <span v-if="dirty" class="settings-plugin-unsaved" role="status">{{ tr('有未保存的更改') }}</span>
      <el-button v-if="administrator && !embedded" tag="a" :href="`/plugins?plugin=${encodeURIComponent(id)}`">{{ tr('插件详情') }}</el-button>
      <el-button v-if="dirty" native-type="button" :disabled="saving" @click="load(true)">{{ tr('重新读取配置') }}</el-button>
      <el-button v-if="detail?.editable" type="primary" native-type="submit" :loading="saving" :disabled="!dirty || !valid">{{ tr('保存配置') }}</el-button>
    </div>
    <PluginProfiles v-if="detail?.profiles" :id="id" v-model="profilesOpen" :profiles="detail.profiles" :dirty="dirty" @changed="profilesChanged" />
  </form>
</template>

<style scoped>
.settings-plugin-config { display: grid; gap: 18px; padding: 0 20px 16px; }
.settings-plugin-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; padding-top: 15px; border-top: 1px solid var(--mas-border); }
.settings-plugin-actions .el-button { margin-left: 0; }
.settings-plugin-profile { margin-right: auto; }
@media (max-width: 640px) { .settings-plugin-config { padding-inline: 14px; } }
.settings-plugin-unsaved { color: var(--mas-warning); font-size: 12px; }
</style>
