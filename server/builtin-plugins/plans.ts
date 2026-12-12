import { randomUUID } from 'node:crypto'
import { columns, field, store, strings, text, ui } from '../features.ts'
import type { Feature, FeatureRuntime } from '../features.ts'

export default function createFeature({ orm }: FeatureRuntime): Feature {
  return { id: 'plans', name: '计划', description: '维护可复用的任务计划', component: { inject: ['mas.ui', 'mas.database', 'mas.storage-core'], apply(ctx) {
    const data = store(ctx)
    const registry = ui(ctx)
    registry.scope(ctx, { id: 'plans', view: 'builtin:plans', title: '计划管理', icon: 'plans', description: '保存可供 MaaFramework 专项账号引用的任务名称与执行顺序。',
      links: [{ label: '新建计划', href: '/plans/new', primary: true }], components: [
        { type: 'table', title: '已保存计划', query: 'plans.list', columns: columns(['name', '名称'], ['description', '说明'], ['tasks', '任务']), rowActions: [{ label: '编辑', href: '/plans/{id}/edit' }, { id: 'plans.copy', label: '复制' },
          { id: 'plans.delete', label: '删除', confirm: '删除该计划？此操作不能撤销。' }] },
    ] }, { 'plans.list': () => orm.list('plans') }, {
      'plans.delete': async input => {
        const id = text(input, 'id', '计划 ID')
        const users = data.list('accounts').filter(account => account.planId === id)
        if (users.length) throw new Error(`计划仍被 ${users.length} 个账号使用，请先在账号中改选其他计划`)
        return orm.transaction(async tx => {
          if (!await tx.get('plans', id)) throw new Error('计划不存在')
          await tx.remove('plans', id)
        })
      },
      'plans.copy': async input => {
        const plan = data.get('plans', text(input, 'id', '计划 ID'))
        if (!plan) throw new Error('计划不存在')
        return orm.put('plans', { ...structuredClone(plan), id: randomUUID(), name: `${plan.name} 副本` })
      },
      'plans.save': async input => {
        const id = text(input, 'id', '计划 ID', false) || randomUUID()
        const weekly: Record<string, string[]> = {}
        for (const day of [0, 1, 2, 3, 4, 5, 6]) {
          const list = strings(input[`weekday${day}`])
          if (list.length) weekly[String(day)] = list
        }
        const plan = { id, name: text(input, 'name', '名称'), description: text(input, 'description', '说明', false), tasks: strings(input.tasks),
          ...(Object.keys(weekly).length ? { weekly } : {}) }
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
          fixed: plan ? { id: plan.id } : {}, initial: plan ? { name: plan.name, description: plan.description, tasks: Array.isArray(plan.tasks) ? plan.tasks.join('\n') : '',
            ...Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(day => [`weekday${day}`, Array.isArray((plan.weekly as Record<string, unknown> | undefined)?.[String(day)]) ? ((plan.weekly as Record<string, string[]>)[String(day)]).join('\n') : ''])) } : { name: '新计划' },
          fields: [field('name', '名称', { required: true }), field('description', '说明'), field('tasks', '通用任务（每行一项）', { kind: 'textarea' }),
            ...['日', '一', '二', '三', '四', '五', '六'].map((name, day) => field(`weekday${day}`, `周${name}任务（每行一项，留空沿用通用任务）`, { kind: 'textarea' }))],
        },
      ] }
    }, { match: () => ({ capability: 'workspace.manage' }) })
  } } }
}
