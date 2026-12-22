<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { act, options, query, type FieldValue, type OptionQuery } from './api'
import { session } from './session'
import PluginFieldKit from './PluginFieldKit.vue'
import { isKitSpec, type KitSpec } from './plugin-field-kit'

const props = defineProps<{
  entry: string; scriptId?: string; accountId?: string; readonly: boolean; modelValue: string
  inputs: Record<string, FieldValue>
}>()
const emit = defineEmits<{ change: [value: string] }>()
const host = ref<HTMLElement>()
const error = ref('')
const kit = shallowRef<KitSpec>()
let disposed = false
const context = () => ({
  scriptId: props.scriptId, accountId: props.accountId, modelValue: props.modelValue,
  /** Level of the account looking at the form, and whether it may change this field (docs/contracts/access.md). */
  level: session.level, readonly: props.readonly,
  inputs: props.inputs,
  onChange: (value: string) => { if (!disposed && !props.readonly) emit('change', value) },
  /** Same as the console's own query and act, including the sign-in prompt when the session expired. */
  query: (id: string, input?: unknown, signal?: AbortSignal) => query(id, input, signal),
  act: (id: string, input?: unknown) => act(id, input),
  /** Queries a registered option source (docs/contracts/options.md §2.7). */
  options: (source: string, input?: OptionQuery, signal?: AbortSignal) => options(source, input, signal),
  /** Draws console components below the editor's own element. Passing `undefined` clears them. */
  render: (spec?: KitSpec) => {
    if (disposed) return
    if (spec !== undefined && !isKitSpec(spec)) throw new TypeError('render 需要 { blocks: [...] }')
    kit.value = spec
  },
})
type Editor = { update(context: ReturnType<typeof context>): void; dispose(): void }
let editor: Editor | undefined

onMounted(async () => {
  try {
    const url = new URL(props.entry, window.location.origin)
    if (url.origin !== window.location.origin || !url.pathname.startsWith('/api/ui/v1/views/')) throw new Error('字段组件地址无效')
    const { mount } = await import(/* @vite-ignore */ url.href)
    if (disposed || !host.value) return
    if (typeof mount !== 'function') throw new Error('字段组件缺少 mount 入口')
    editor = await mount(host.value, context())
    if (disposed) editor?.dispose()
    else editor?.update(context())
  } catch (cause) {
    if (!disposed) error.value = cause instanceof Error ? cause.message : '无法加载字段组件'
  }
})
watch(() => [props.scriptId, props.accountId, props.readonly, session.level, props.modelValue, props.inputs], () => editor?.update(context()))
onBeforeUnmount(() => {
  disposed = true
  editor?.dispose()
})
</script>

<template>
  <el-alert v-if="error" :title="error" type="error" :closable="false" />
  <div ref="host" class="plugin-field-host" />
  <PluginFieldKit v-if="kit" :spec="kit" />
</template>

<style scoped>
.plugin-field-host { width: 100%; min-width: 0; }
</style>
