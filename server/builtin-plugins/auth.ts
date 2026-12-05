import { authConfig } from '../auth.ts'
import type { Feature, FeatureRuntime } from '../features.ts'

export default function createFeature({ auth }: FeatureRuntime): Feature {
  return { id: 'auth', name: '控制台认证', description: '管理超级管理员凭据与桌面自动登录', component: {
    Config: authConfig, inject: ['mas.storage-core'], provide: ['mas.auth'],
    apply(ctx) {
      ctx.provide('mas.auth', auth)
    },
  } }
}
