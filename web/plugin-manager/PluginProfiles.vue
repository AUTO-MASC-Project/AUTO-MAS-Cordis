<script setup lang="ts">
import { ref } from 'vue'
import { Plus } from '@element-plus/icons-vue'
import { ElDialog, ElMessage } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import { act, errorMessage, type PluginConfigProfile, type PluginDetail } from '../api'
import { confirmAction, promptName } from './prompts'

/** Several saved configurations of one plugin, one of them in use. */
const props = defineProps<{ id: string; profiles: NonNullable<PluginDetail['profiles']>; dirty: boolean }>()
const open = defineModel<boolean>({ required: true })
const emit = defineEmits<{ changed: [switched: boolean] }>()
const busy = ref(false)

async function run(action: string, input: object, message: string) {
  if (busy.value) return
  busy.value = true
  try {
    await act(`plugins.profile-${action}`, { id: props.id, ...input })
    ElMessage.success(message)
    emit('changed', action === 'switch')
  } catch (cause) { ElMessage.error(errorMessage(cause)) }
  finally { busy.value = false }
}

async function clone() {
  const { items, active } = props.profiles
  const base = `${(items.find(item => item.id === active)?.name || '配置').slice(0, 67)}副本`
  let name = base
  for (let index = 2; items.some(item => item.name === name); index++) name = `${base} ${index}`
  const chosen = await promptName('克隆配置', name, 80, false, '为当前已保存配置的副本命名。')
  if (chosen !== undefined) await run('clone', { name: chosen }, '配置已克隆')
}

async function change(action: 'switch' | 'rename' | 'remove', profile: PluginConfigProfile) {
  const profileId = profile.id
  if (action === 'rename') {
    const name = await promptName('重命名配置', profile.name)
    if (name !== undefined) await run('rename', { profileId, name }, '配置已重命名')
  } else if (action === 'remove') {
    if (await confirmAction(`确定删除「${profile.name}」吗？`, '删除配置', '删除')) await run('remove', { profileId }, '配置已删除')
  } else if (!props.dirty || await confirmAction('切换后会丢弃当前未保存的修改。', '切换配置', '切换')) {
    await run('switch', { profileId }, '已切换生效配置')
  }
}
</script>

<template>
  <ElDialog v-model="open" title="管理多份配置" width="min(570px, calc(100% - 32px))" append-to-body>
    <p class="plugin-profile-note">同一时间使用一份配置，表单里编辑的是当前这一份。</p>
    <ul class="plugin-profile-list">
      <li v-for="profile in profiles.items" :key="profile.id">
        <strong>{{ profile.name }}</strong>
        <el-tag v-if="profile.id === profiles.active" size="small">当前配置</el-tag>
        <div class="plugin-profile-actions">
          <el-button v-if="profile.id !== profiles.active" size="small" type="primary" plain :disabled="busy" @click="change('switch', profile)">使用此配置</el-button>
          <el-button size="small" :disabled="busy" @click="change('rename', profile)">重命名</el-button>
          <el-button v-if="profile.id !== profiles.active" size="small" type="danger" plain :disabled="busy" @click="change('remove', profile)">删除</el-button>
        </div>
      </li>
    </ul>
    <template #footer>
      <el-button :icon="Plus" :disabled="busy" @click="clone">克隆当前配置</el-button>
      <el-button type="primary" @click="open = false">完成</el-button>
    </template>
  </ElDialog>
</template>

<style scoped>
.plugin-profile-note { margin: 0 0 12px; color: var(--mas-muted); }
.plugin-profile-list { margin: 0; padding: 0; list-style: none; }
.plugin-profile-list li { display: flex; flex-wrap: wrap; align-items: center; gap: 9px; padding: 10px 0; border-bottom: 1px solid var(--mas-border); }
.plugin-profile-list strong { min-width: 0; overflow-wrap: anywhere; }
.plugin-profile-actions { display: flex; flex-wrap: wrap; margin-left: auto; }
</style>
