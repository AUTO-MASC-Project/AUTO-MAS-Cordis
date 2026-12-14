<script setup lang="ts">
import { ref, watch } from 'vue'
import type { ThemeMode } from '../theme'
import type { SetupStepEvents, SetupStepProps } from './setup-wizard'

const props = defineProps<SetupStepProps>()
const emit = defineEmits<SetupStepEvents>()
const themeId = ref(props.appearance?.preference.themeId ?? 'default')
const mode = ref<ThemeMode>(props.appearance?.preference.mode ?? 'light')
const collapsed = ref(props.railCollapsed)
watch([themeId, mode], () => emit('themePreview', { themeId: themeId.value, mode: mode.value }))
</script>

<template>
  <h2 class="step-title">设置主题与界面</h2>
  <el-form label-position="top" @submit.prevent="emit('advance', { step: 'appearance', themeId, mode, railCollapsed: collapsed })">
    <div class="appearance-controls">
      <el-form-item label="主题">
        <el-select v-model="themeId" aria-label="主题" :disabled="advancing">
          <el-option v-for="theme in appearance?.themes ?? [{ id: 'default', label: '默认主题' }]" :key="theme.id" :label="theme.label" :value="theme.id" />
        </el-select>
      </el-form-item>
      <el-form-item label="显示模式">
        <el-select v-model="mode" aria-label="显示模式" :disabled="advancing">
          <el-option value="light" label="浅色" />
          <el-option value="dark" label="深色" />
          <el-option value="system" label="跟随系统" />
        </el-select>
      </el-form-item>
      <el-form-item label="侧栏布局">
        <el-select v-model="collapsed" aria-label="侧栏布局" :disabled="advancing">
          <el-option :value="true" label="悬停展开" />
          <el-option :value="false" label="固定展开" />
        </el-select>
      </el-form-item>
    </div>
    <div class="step-actions"><el-button type="primary" native-type="submit" :loading="advancing">继续</el-button></div>
  </el-form>
</template>

<style scoped>
.step-title { font-size: 18px; }
.appearance-controls { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: 0 12px; }
.step-actions { display: flex; justify-content: flex-end; }
</style>
