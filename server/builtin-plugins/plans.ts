import { randomUUID } from 'node:crypto'
import { columns, field, store, strings, text, ui } from '../features.ts'
import type { Feature, FeatureRuntime } from '../features.ts'

export default function createFeature({ orm }: FeatureRuntime): Feature {
  return { id: 'plans', name: '计划', description: '维护可复用的任务计划', component: { inject: ['mas.ui', 'mas.database', 'mas.storage-core'], apply(ctx) {
    const data = store(ctx)
    const registry = ui(ctx)
    registry.scope(ctx, { id: 'plans', view: 'builtin:plans', title: '计划管理', icon: 'plans', description: '保存可供 MaaFramework 专项账号引用的任务名称与执行顺序。',
      links: [{ label: '新建计划', href: '/plans/new', primary: true }], components: [
        { type: 'table', title: '已保存计划', query: 'plans.list', columns: columns(['name', '名称'], ['description', '说明'], ['tasks', '任务']), rowActions: [{ label: '编辑', href: '/plans/{id}/edit' }] },
    ] }, { 'plans.list': () => orm.list('plans') }, {
      'plans.save': async input => {
        const id = text(input, 'id', '计划 ID', false) || randomUUID()
        const plan = { id, name: text(input, 'name', '名称'), description: text(input, 'description', '说明', false), tasks: strings(input.tasks) }
        if (!input.id) return orm.put('plans', plan)
        return orm.transaction(async tx => {
          if (!await tx.get('plans', id)) throw new Error('计划不存在')
          return tx.put('plans', plan)
        })
      },
    }, { capability: 'workspace.manage' })
    registry.pageRoutes(ctx, path => {
      const match = /^\/plans\/([\w-]+)\/edit$/.exec(path)
      if (path !== '/plans/new' && !match) return undefined
      const plan = match ? data.get('plans', match[1]) : undefined
      if (match && !plan) return undefined
      return { id: 'plan-editor', path, nav: false, parent: '/plans', title: plan ? '编辑计划' : '新建计划', components: [
        { type: 'form', title: '计划配置', action: 'plans.save', submitLabel: '保存计划', successHref: '/plans',
          fixed: plan ? { id: plan.id } : {}, initial: plan ? { name: plan.name, description: plan.description, tasks: Array.isArray(plan.tasks) ? plan.tasks.join('\n') : '' } : { name: '新计划' },
          fields: [field('name', '名称', { required: true }), field('description', '说明'), field('tasks', '任务（每行一项）', { kind: 'textarea' })],
        },
      ] }
    }, { match: () => ({ capability: 'workspace.manage' }) })
  } } }
}
