import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from 'cordis'
import { createApp } from './app.ts'
import { randomBytes } from 'node:crypto'
import { SettingsService, type PluginSettings } from './settings.ts'
import { UiRegistry, type Component, type Page } from './ui.ts'

test('settings contributions and plugin panels follow their owners', async () => {
  // 新数据目录先要注册超级管理员才能调用接口；之后可信令牌按管理员访问。
  const token = randomBytes(24).toString('base64url')
  const headers = { authorization: `Bearer ${token}` }
  const root = await mkdtemp(join(tmpdir(), 'masc-settings-'))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    app = await createApp({ dataDir: root, token })
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    const address = app.server.address()
    assert(address && typeof address === 'object')
    const api = `http://127.0.0.1:${address.port}/api/ui/v1`
    const registered = await fetch(`http://127.0.0.1:${address.port}/api/auth/register`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'Masc-test-Admin-1!' }),
    })
    assert.equal(registered.status, 200, await registered.clone().text())
    const requestPage = (path: string) => fetch(`${api}/page?${new URLSearchParams({ path })}`, { headers })
    const page = async (path: string): Promise<Page> => {
      const response = await requestPage(path)
      assert.equal(response.status, 200)
      return (await response.json()).page
    }
    const call = async <T>(kind: 'query' | 'actions', id: string, input?: unknown): Promise<T> => {
      const response = await fetch(`${api}/${kind}`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ id, input }),
      })
      const result = await response.json()
      assert.equal(response.status, 200, JSON.stringify(result))
      return result.data
    }

    const settings = await page('/settings')
    assert.equal(settings.id, 'settings')
    assert.equal(settings.title, '全局设置')
    assert.equal(settings.path, '/settings')
    assert.equal(settings.parent, undefined)
    assert.equal(settings.activeTab, 'appearance')
    assert.deepEqual(settings.tabs?.[0], { id: 'appearance', label: '外观与语言', href: '/settings?tab=appearance', group: 'general' })
    assert(settings.tabs?.some(tab => tab.id === 'notifications' && tab.href === '/settings?tab=notifications'))
    assert(settings.components.some(component => component.action === 'theme.appearance.save'))
    assert(!settings.components.some(component => component.action === 'notifications.add'))
    assert(!settings.components.some(component => component.title === '设置分类'))

    for (const route of ['/notifications', '/settings/notifications', '/settings?tab=notifications']) {
      const notifications = await page(route)
      assert.equal(notifications.id, settings.id)
      assert.equal(notifications.title, settings.title)
      assert.equal(notifications.path, '/settings?tab=notifications')
      assert.equal(notifications.activeTab, 'notifications')
      assert.equal(notifications.parent, undefined)
      assert.deepEqual(notifications.tabs, settings.tabs)
      assert(notifications.components.some(component => component.action === 'notifications.add'))
      assert(!notifications.components.some(component => component.action === 'theme.appearance.save'))
    }
    await call('actions', 'plugins.toggle', { id: 'settings', enabled: false })
    assert.equal((await requestPage('/settings')).status, 404)
    assert.deepEqual(await call('query', 'notifications.list'), [])
    const fallback = await call<{ panels: Component[] }>('query', 'plugins.detail', { id: 'notifications' })
    assert(fallback.panels.some(component => component.action === 'notifications.add'))
    await call('actions', 'plugins.toggle', { id: 'settings', enabled: true })
    assert.equal((await page('/notifications')).path, '/settings?tab=notifications')
    const placed = await call<{ settingsHref: string; panels: Component[] }>('query', 'plugins.detail', { id: 'notifications' })
    assert.equal(placed.settingsHref, '/settings?tab=notifications')
    assert.equal(placed.panels.length, 0)

    const navigation = (await (await fetch(`${api}/pages`, { headers })).json()).pages as Page[]
    for (const id of ['dashboard', 'scripts', 'queues', 'plans', 'history', 'plugins', 'settings', 'community', 'market']) {
      assert(navigation.some(entry => entry.id === id && entry.nav !== false), id)
    }
    for (const [id, name] of [
      ['devices', 'devices.capabilities'], ['maafw-projects', 'maafw.environment.probe-native'],
      ['data-management', 'backup.restore'],
    ]) {
      assert(!navigation.some(entry => entry.id === id && entry.nav !== false), id)
      // 设置插件启用时，插件自己的面板在它的设置标签里，详情不再重复给出。
      const plugin = await call<{ settingsHref: string; panels: Component[] }>('query', 'plugins.detail', { id })
      assert.equal(plugin.settingsHref, `/settings?tab=plugin-${id}`)
      assert.equal(plugin.panels.length, 0, id)
      const tab = await page(plugin.settingsHref)
      assert(tab.components.some(component => component.query === name || component.action === name), id)
    }
    // 桌面端更新只在桌面宿主报告版本时出现，独立运行的控制台不显示它的面板。
    assert(!navigation.some(entry => entry.id === 'updates' && entry.nav !== false))
    assert.equal((await call<{ panels: Component[] }>('query', 'plugins.detail', { id: 'updates' })).panels.length, 0)

    await writeFile(join(root, 'plugins', 'settings-example.mjs'), `
      export default { inject: ['mas.settings'], apply(ctx) {
        const settings = ctx.get('mas.settings')
        settings.section(ctx, 'notifications', { title: '通知设置', components: [{ type: 'text', title: '扩展通知', text: '已注册' }] })
        settings.section(ctx, 'fixture', { title: '扩展分类', components: [{ type: 'text', title: '扩展独有', text: '已注册' }] })
      } }
    `)
    const extension = await call<{ id: string }>('actions', 'plugins.install', {
      name: 'Settings fixture', source: 'settings-example.mjs', trusted: true,
    })
    await call('actions', 'plugins.toggle', { id: extension.id, enabled: true })
    const merged = await page('/settings?tab=notifications')
    assert.equal(merged.tabs?.filter(tab => tab.id === 'notifications').length, 1)
    assert(merged.components.some(component => component.title === '扩展通知'))
    assert(merged.components.some(component => component.action === 'notifications.add'))
    await call('actions', 'plugins.toggle', { id: 'notifications', enabled: false })
    const remaining = await page('/settings/notifications')
    assert(remaining.components.some(component => component.title === '扩展通知'))
    assert(!remaining.components.some(component => component.action === 'notifications.add'))
    assert((await page('/settings/fixture')).components.some(component => component.title === '扩展独有'))
    await call('actions', 'plugins.toggle', { id: extension.id, enabled: false })
    // 「通知」分类由设置插件固定提供，通知中心也向它添加入口；扩展停用后只撤回它自己的内容。
    const center = await page('/settings/notifications')
    assert(center.components.some(component => component.title === '通知中心'))
    assert(!center.components.some(component => component.title === '扩展通知'))
    // 只由扩展提供的分类随扩展一起消失，指向它的地址回到第一个分类。
    assert.equal((await requestPage('/settings/fixture')).status, 404)
    const fallbackTab = await page('/settings?tab=fixture')
    assert.equal(fallbackTab.path, '/settings')
    assert.equal(fallbackTab.activeTab, 'appearance')
    assert(!fallbackTab.tabs?.some(tab => tab.id === 'fixture'))

    await call('actions', 'plugins.toggle', { id: 'devices', enabled: false })
    const devices = await call<{ panels?: Component[] }>('query', 'plugins.detail', { id: 'devices' })
    assert.equal(devices.panels?.length ?? 0, 0)
  } finally {
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('settings publishes scoped tab changes and leaves an empty tab set when no plugin contributes', async () => {
  const ctx = new Context()
  const ui = new UiRegistry()
  let changes = 0
  const settings = new SettingsService(ctx, ui, () => changes++)
  try {
    const late = await ctx.plugin({ apply(scope) {
      settings.section(scope, 'later', { title: '稍后', components: [{ type: 'text', title: '稍后的设置' }] })
    } }).await()
    const early = await ctx.plugin({ apply(scope) {
      settings.section(scope, 'priority', { title: '优先', order: -1, components: [{ type: 'text', title: '优先设置' }] })
    } }).await()
    assert.equal(changes, 2)
    assert.equal(ui.resolve('/settings')?.activeTab, 'priority')
    await early.dispose()
    assert.equal(ui.resolve('/settings?tab=priority')?.activeTab, 'later')
    await late.dispose()
    assert.equal(changes, 4)
    const empty = ui.resolve('/settings')!
    assert.equal(empty.activeTab, undefined)
    assert.deepEqual(empty.tabs, [])
    assert.deepEqual(empty.components, [])
  } finally { await ctx.fiber.dispose() }
})

test('every enabled plugin with settings of its own gets a tab, unless a section already shows them', async () => {
  const ctx = new Context()
  const ui = new UiRegistry()
  const settings = new SettingsService(ctx, ui)
  settings.section(ctx, 'notifications', { title: '通知', order: 10, components: [{ type: 'plugin-config', title: '邮件', fixed: { id: 'smtp' } }] })
  settings.section(ctx, 'appearance', { title: '外观', order: -10, pluginId: 'appearance', components: [] })
  const panel: Component = { type: 'text', title: '工具', text: '内容' }
  const plugins: PluginSettings[] = [
    { id: 'smtp', title: '邮件', configurable: true, panels: [] },
    { id: 'appearance', title: '外观', configurable: false, panels: [panel] },
    { id: 'local:My Tool/index.ts', title: '我的工具', description: '说明', configurable: true, panels: [panel] },
    { id: 'plain', title: '没有设置', configurable: false, panels: [] },
  ]
  const owner = await ctx.plugin({ apply(scope: Context) { settings.plugins(scope, () => plugins) } })
  const tab = '/settings?tab=plugin-local-my-tool-index-ts'
  assert.deepEqual(ui.resolve('/settings')?.tabs?.map(item => item.label), ['外观', '通知', '我的工具'])
  const page = ui.resolve(tab)
  assert.equal(page?.description, '说明')
  assert.deepEqual(page?.components, [{ type: 'plugin-config', title: '我的工具', fixed: { id: 'local:My Tool/index.ts' } }, panel])
  assert.deepEqual([...settings.locations()].sort(), [
    ['appearance', '/settings?tab=appearance'], ['local:My Tool/index.ts', tab], ['smtp', '/settings?tab=notifications'],
  ])
  // A plugin that is switched off leaves without anything being registered again.
  plugins.splice(2, 1)
  assert.equal(ui.resolve('/settings')?.tabs?.length, 2)
  await owner.dispose()
  assert.equal(settings.locationFor('smtp'), '/settings?tab=notifications')
  await ctx.fiber.dispose()
})
