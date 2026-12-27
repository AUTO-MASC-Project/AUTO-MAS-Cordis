import { workspace } from '../workspace.ts'
import type { Feature } from '../features.ts'

export default function createFeature(): Feature {
  return { id: 'scripts', name: '托管与账号', description: '按游戏专项管理托管和账号配置', component: { inject: ['mas.ui', 'mas.database', 'mas.runner', 'mas.adapters', 'mas.scripts'],
    want: ['mas.notifications', 'mas.field-secrets', 'mas.managed-files'], apply: workspace } }
}
