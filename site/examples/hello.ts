import { definePlugin } from '@auto-mas/plugin-sdk/server/features'
import type { UiRegistry } from '@auto-mas/plugin-sdk/server/ui'

export default definePlugin({
  name: 'auto-mas-plugin-hello',
  inject: ['mas.ui'],
  apply(ctx) {
    const ui = ctx.get('mas.ui') as UiRegistry
    const names = ['小明']

    // #region page
    ui.scope(ctx, {
      id: 'hello',
      path: '/hello',
      title: '你好',
      icon: 'box',
      components: [
        { type: 'table', title: '名单', query: 'hello.list', columns: [{ key: 'name', label: '名字' }] },
        { type: 'form', title: '添加', action: 'hello.add', submitLabel: '添加',
          fields: [{ key: 'name', label: '名字', required: true, maxLength: 20 }] },
      ],
    }, {
      'hello.list': () => names.map((name, index) => ({ id: String(index), name })),
    }, {
      'hello.add': input => {
        const name = typeof input.name === 'string' ? input.name.trim() : ''
        if (!name) throw new Error('请填写名字')
        names.push(name)
        return { message: `已添加 ${name}` }
      },
    }, { level: 2 })
    // #endregion page
  },
})
