import { defineAsyncComponent, type Component } from 'vue'

export const pluginViews = new Map<string, Component>([
  ['builtin:scheduler', defineAsyncComponent(() => import('./plugin-pages/SchedulerPage.vue'))],
  ['builtin:queue-editor', defineAsyncComponent(() => import('./plugin-pages/QueueEditorPage.vue'))],
  ['builtin:workflows', defineAsyncComponent(() => import('./plugin-pages/WorkflowPage.vue'))],
  ['builtin:workflow-editor', defineAsyncComponent(() => import('./plugin-pages/WorkflowEditorPage.vue'))],
  ['builtin:workflow-nodes', defineAsyncComponent(() => import('./plugin-pages/WorkflowNodesPage.vue'))],
  ['builtin:scripts', defineAsyncComponent(() => import('./plugin-pages/ScriptsPage.vue'))],
  ['builtin:environment', defineAsyncComponent(() => import('./plugin-pages/EnvironmentWorkbench.vue'))],
  ['builtin:plans', defineAsyncComponent(() => import('./plugin-pages/PlansPage.vue'))],
  ['builtin:plan-editor', defineAsyncComponent(() => import('./plugin-pages/PlanEditorPage.vue'))],
  ['builtin:history', defineAsyncComponent(() => import('./plugin-pages/HistoryPage.vue'))],
  ['builtin:history-run', defineAsyncComponent(() => import('./plugin-pages/HistoryRunPage.vue'))],
  ['builtin:notifications', defineAsyncComponent(() => import('./plugin-pages/NotificationsPage.vue'))],
  ['builtin:notification-rules', defineAsyncComponent(() => import('./plugin-pages/NotificationRulesPage.vue'))],
])
