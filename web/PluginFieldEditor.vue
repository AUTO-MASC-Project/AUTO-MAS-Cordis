<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { FieldValue } from './api'

const props = defineProps<{
  entry: string; scriptId?: string; accountId?: string; businessOnly: boolean; modelValue: string
  inputs: Record<string, FieldValue>
}>()
const emit = defineEmits<{ change: [value: string] }>()
const host = ref<HTMLElement>()
const error = ref('')
let disposed = false
const context = () => ({
  scriptId: props.scriptId, accountId: props.accountId, businessOnly: props.businessOnly, modelValue: props.modelValue,
  inputs: props.inputs,
  onChange: (value: string) => { if (!disposed) emit('change', value) },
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
watch(() => [props.scriptId, props.accountId, props.businessOnly, props.modelValue, props.inputs], () => editor?.update(context()))
onBeforeUnmount(() => {
  disposed = true
  editor?.dispose()
})
</script>

<template>
  <el-alert v-if="error" :title="error" type="error" :closable="false" />
  <div ref="host" class="plugin-field-host" />
</template>

<style scoped>
.plugin-field-host { width: 100%; min-width: 0; }
</style>
