<script setup lang="ts">
import { computed, ref } from 'vue'
import { errorMessage, registerSuperadmin, type AuthStatus } from '../api'

const props = defineProps<{ registration: { tokenRequired: boolean } }>()
const emit = defineEmits<{ registered: [status: AuthStatus] }>()
const username = ref('')
const password = ref('')
const confirmation = ref('')
const token = ref('')
const submitting = ref(false)
const error = ref('')
const canSubmit = computed(() => !!username.value.trim() && !!password.value && !!confirmation.value
  && (!props.registration.tokenRequired || !!token.value.trim()))

async function register() {
  if (!canSubmit.value || submitting.value) return
  if (password.value !== confirmation.value) {
    error.value = '两次输入的密码不一致'
    return
  }
  submitting.value = true
  error.value = ''
  try {
    const status = await registerSuperadmin({ username: username.value.trim(), password: password.value,
      ...(props.registration.tokenRequired && { token: token.value.trim() }) })
    password.value = confirmation.value = token.value = ''
    emit('registered', status)
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally { submitting.value = false }
}
</script>

<template>
  <main class="auth-shell">
    <section class="auth-panel" aria-labelledby="register-heading">
      <div class="brand auth-brand">
        <img class="brand-icon" src="/masc-avatar.jpg" alt="" />
        <div class="brand-label"><strong>MASuzuran</strong><span>自动化控制台</span></div>
      </div>
      <div class="auth-heading">
        <h1 id="register-heading">注册超级管理员</h1>
        <p>创建用于管理此控制台的账号。注册后可在「控制台认证」中修改凭据。</p>
      </div>
      <el-form label-position="top" @submit.prevent="register">
        <el-form-item label="用户名">
          <el-input v-model="username" aria-label="用户名" autocomplete="username" autocapitalize="none" maxlength="128" />
        </el-form-item>
        <el-form-item label="密码">
          <el-input v-model="password" aria-label="密码" type="password" show-password autocomplete="new-password" />
        </el-form-item>
        <el-form-item label="确认密码">
          <el-input v-model="confirmation" aria-label="确认密码" type="password" show-password autocomplete="new-password" />
        </el-form-item>
        <el-form-item v-if="registration.tokenRequired" label="主机注册码">
          <el-input v-model="token" aria-label="主机注册码" type="password" autocomplete="off" aria-describedby="registration-help" />
          <small id="registration-help">请读取 Runtime 数据目录中的 <code>admin-registration.key</code>，将文件内容填入此处。</small>
        </el-form-item>
        <el-alert v-if="error" class="auth-error" :title="error" type="error" :closable="false" show-icon />
        <el-button type="primary" native-type="submit" :loading="submitting" :disabled="!canSubmit">注册并继续</el-button>
      </el-form>
    </section>
  </main>
</template>
