<script setup lang="ts">
import { ref } from 'vue'
import { errorMessage } from './api'
import { consoleLocale, consoleLocales, setConsoleLocale, tr } from './locale'

defineProps<{ collapsed: boolean }>()
const emit = defineEmits<{ layout: [collapsed: boolean] }>()
const saving = ref(false)
const error = ref('')

async function changeLanguage(value: unknown) {
  if (saving.value) return
  saving.value = true
  error.value = ''
  try { await setConsoleLocale(value) }
  catch (cause) { error.value = errorMessage(cause) }
  finally { saving.value = false }
}
</script>

<template>
  <section class="widget" data-mas-surface="panel" :aria-label="tr('界面语言')">
    <header class="widget-heading"><h2>{{ tr('界面语言') }}</h2></header>
    <el-alert v-if="error" class="widget-action-error" :title="error" type="error" :closable="false" show-icon />
    <el-form label-position="top" class="schema-form" @submit.prevent>
      <div class="form-fields">
        <el-form-item :label="tr('界面语言')">
          <el-select :model-value="consoleLocale" :aria-label="tr('界面语言')" :disabled="saving" @update:model-value="changeLanguage">
            <el-option v-for="option in consoleLocales" :key="option.value" :value="option.value" :label="option.label" />
          </el-select>
          <p class="field-hint">{{ tr('此设置保存在当前浏览器或桌面客户端。') }}</p>
        </el-form-item>
        <el-form-item :label="tr('侧栏布局')">
          <el-switch :model-value="collapsed" :aria-label="tr('收起侧栏')" @update:model-value="emit('layout', $event === true)" />
          <p class="field-hint">{{ tr('收起后鼠标悬停在侧栏上会自动展开。') }}</p>
        </el-form-item>
      </div>
    </el-form>
  </section>
</template>
