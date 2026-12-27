import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import type { DesktopHost, DesktopStatus } from '../server/desktop-host.ts'
import { startApp } from './auth.ts'

// One markdown channel that records what it sends and can be told to fail, plus a fixed and a freeform kind.
const fixture = `
  export default { inject: ['mas.ui', 'mas.notifications'], apply(ctx) {
    const service = ctx.get('mas.notifications')
    const notices = service.catalog(ctx, 'fixture', [
      { key: 'note', title: '测试提示', level: 'info' }, { key: 'free', title: '自由消息', level: 'info', freeform: true },
    ], { label: '测试来源' })
    const sent = []
    let fail = false
    service.register(ctx, { id: 'fx-md', label: '测试渠道', capabilities: { format: 'markdown' }, async send(message) {
      if (fail) throw Object.assign(new Error('x'), { safeMessage: '坏了' })
      sent.push(message)
      return 'sent'
    } })
    ctx.get('mas.ui').scope(ctx, undefined, {}, {
      'fx.raise': async input => ({ id: await notices.emit(input.notice) }),
      'fx.sent': async () => sent.splice(0),
      'fx.fail': async input => { fail = input.on },
    }, { level: 4 })
  } }
`

type Item = { id: string }
type Delivery = { channel: string; label: string; status: string; error?: string }
type Notice = Item & { title: string; deliveries: Delivery[] }
type Sent = { level: string; title: string; text: string; markdown: string; path?: string; test?: boolean }
type Rules = { channels: { id: string; label: string }[]; stale: { channels: string[] }; rules: {
  cooldowns: Record<string, number>; channels: Record<string, { template?: { title?: string; body?: string } }> } }
type Received = { path: string; body: Record<string, unknown> }

/** A webhook receiver that answers a little late, so pushes that would overlap really do. */
async function receiver() {
  const got: Received[] = []
  const server = createServer((request, response) => {
    let text = ''
    request.on('data', chunk => { text += chunk }).on('end', () => {
      got.push({ path: request.url!, body: JSON.parse(text) })
      setTimeout(() => response.end('ok'), 80)
    })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  return { take: () => got.splice(0), url: (path: string) => `http://127.0.0.1:${port}${path}`, close: () => server.close() }
}
const route = (extra: object = {}) => ({ enabled: true, minLevel: 'info', overrides: {}, queueDigest: false, ...extra })

// The Windows channel under test is the local source when this checkout has it, not the released package.
const windowsSource = fileURLToPath(new URL('../external/plugin-notification-windows/', import.meta.url))

test('webhook targets, cooldowns, channel templates and the desktop click path', async ({ page }) => {
  test.setTimeout(240_000)
  const notified: Parameters<NonNullable<DesktopHost['notify']>>[0][] = []
  const status = { supported: true } as unknown as DesktopStatus
  const desktopHost: DesktopHost = {
    apply: async () => status, release: async () => {}, status: async () => status,
    notify: async content => { notified.push(content); return true },
  }
  const previous = process.env.MAS_OFFICIAL_PLUGIN_WORKSPACES
  if (existsSync(windowsSource)) {
    process.env.MAS_OFFICIAL_PLUGIN_WORKSPACES = JSON.stringify({ ...JSON.parse(previous || '{}'), 'notification-windows': windowsSource })
  }
  let app: Awaited<ReturnType<typeof startApp>>
  try { app = await startApp({ desktopHost }) } finally {
    if (previous === undefined) delete process.env.MAS_OFFICIAL_PLUGIN_WORKSPACES
    else process.env.MAS_OFFICIAL_PLUGIN_WORKSPACES = previous
  }
  const hook = await receiver()
  try {
    await writeFile(join(app.dataDir, 'plugins', 'fx.mjs'), fixture)
    const plugin = await app.action<Item>('plugins.install', { name: '通知投递测试插件', source: 'fx.mjs', trusted: true })
    await app.action('plugins.toggle', { id: plugin.id, enabled: true })
    const rules = () => app.query<Rules>('notification-center.rules')
    const save = (next: object) => app.action('notification-center.rules.save', { rules: { kinds: {}, channels: {}, cooldowns: {}, ...next } })
    const raise = async (instance: string, extra: object = {}) =>
      (await app.action<Item>('fx.raise', { notice: { key: 'note', instance, title: '标题', body: '正文', ...extra } })).id
    const get = (id: string) => app.query<Notice>('notification-center.get', { id })
    const ids = async () => (await rules()).channels.map(channel => channel.id)
    const label = async (id: string) => (await rules()).channels.find(channel => channel.id === id)?.label

    // Each webhook target is a channel of its own; the plugin itself is not one.
    expect(await ids()).not.toContain('notifications')
    const a = await app.action<Item>('notifications.add', { name: '甲', url: hook.url('/a') })
    const b = await app.action<Item>('notifications.add', { name: '乙', url: hook.url('/b'),
      template: '{"msgtype":"text","text":{"content":"{title}\\n{content}"},"n":1,"{title}":["{field:关卡}","{level}"]}' })
    const [channelA, channelB] = [`notifications.${a.id}`, `notifications.${b.id}`]
    expect(await ids()).toEqual(expect.arrayContaining([channelA, channelB]))
    expect(await label(channelA)).toBe('Webhook · 甲')
    await expect(app.action('notifications.add', { name: 'x', url: hook.url('/x'), template: '{"a":"{tilte}"}' })).rejects.toThrow('没有这个占位符')
    await expect(app.action('notifications.add', { name: 'x', url: hook.url('/x'), template: '{a' })).rejects.toThrow('JSON 模板不是有效')
    let id = await raise('t1', { title: '引"号\\', fields: { 关卡: '1-7' } })
    const got = hook.take()
    expect(got.map(entry => entry.path).sort()).toEqual(['/a', '/b'])
    expect(got.find(entry => entry.path === '/a')!.body).toMatchObject({ version: 2, title: '引"号\\', level: 'info', fields: { 关卡: '1-7' } })
    // The JSON template escapes values and may use placeholders as keys.
    expect(got.find(entry => entry.path === '/b')!.body).toEqual({ msgtype: 'text', text: { content: '引"号\\\n正文\n关卡：1-7' }, n: 1, '{title}': ['1-7', '信息'] })
    expect((await get(id)).deliveries.map(delivery => [delivery.label, delivery.status]))
      .toEqual(expect.arrayContaining([['Webhook · 甲', 'sent'], ['Webhook · 乙', 'sent']]))
    await save({ channels: { [channelB]: route({ minLevel: 'warning' }) } })
    await raise('t2')
    expect(hook.take().map(entry => entry.path)).toEqual(['/a'])
    await raise('t3', { level: 'error' })
    expect(hook.take().map(entry => entry.path).sort()).toEqual(['/a', '/b'])
    // A disabled target is no channel, but can still be tested.
    await app.action('notifications.toggle', { id: a.id, value: false })
    expect(await ids()).not.toContain(channelA)
    await raise('t4')
    expect(hook.take()).toEqual([])
    await app.action('notifications.test', { id: a.id })
    expect(hook.take()).toMatchObject([{ path: '/a', body: { test: true } }])
    await app.action('notifications.toggle', { id: a.id, value: true })
    await app.action('notifications.update', { id: a.id, name: '甲二', url: '' })
    expect(await label(channelA)).toBe('Webhook · 甲二')
    await raise('t5')
    expect(hook.take().map(entry => entry.path)).toEqual(['/a'])

    // The edit page: clearing the template falls back to the standard body; deleting asks first and leaves a stale route.
    await app.login(page)
    await page.goto(`${app.address}/notification-webhooks/${b.id}/edit`)
    await expect(page.getByLabel('JSON 模板')).toHaveValue(/msgtype/u)
    await page.getByLabel('名称').fill('乙二')
    await page.getByLabel('JSON 模板').fill('')
    await page.getByRole('button', { name: '保存' }).click()
    await expect(page).toHaveURL(/\/settings/u)
    await expect(page.getByText('乙二').first()).toBeVisible()
    await raise('t6', { level: 'error' })
    expect(hook.take().find(entry => entry.path === '/b')!.body.version).toBe(2)
    await page.reload()
    const line = page.locator('tr', { hasText: '乙二' })
    await expect(line).toContainText('已送达')
    await line.getByRole('button', { name: '删除' }).click()
    const box = page.locator('.el-message-box').filter({ hasText: '删除这个 Webhook' })
    await expect(box).toBeVisible()
    await box.locator('.el-button--primary, .el-button--danger').last().click()
    await expect(page.locator('tr', { hasText: '乙二' })).toHaveCount(0)
    expect(await ids()).not.toContain(channelB)
    expect((await rules()).stale.channels).toContain(channelB)
    await expect(app.action('notifications.remove', { id: b.id })).rejects.toThrow('不存在')

    // Cooldown: whole minutes up to a week; the same notice (level, 托管, account, instance) is pushed once per channel.
    await expect(save({ cooldowns: { 'fixture:note': 1.5 } })).rejects.toThrow('冷却时间')
    await expect(save({ cooldowns: { 'fixture:note': 10081 } })).rejects.toThrow('冷却时间')
    await save({ cooldowns: { 'fixture:note': 30 } })
    await app.action('notification-center.clear', { scope: 'all', confirmed: true })
    hook.take()
    await app.action('fx.sent')
    await raise('same')
    const second = await raise('same')
    expect(hook.take()).toHaveLength(1)
    expect((await get(second)).deliveries.every(delivery =>
      delivery.status === 'skipped' && delivery.error === '冷却中：30 分钟内已推送过相同的通知')).toBeTruthy()
    await raise('same', { level: 'error' })
    expect(hook.take()).toHaveLength(1)
    await raise('same', { context: { scriptId: 's', accountId: 'x' } })
    expect(hook.take()).toHaveLength(1)
    await raise('same', { context: { scriptId: 's', accountId: 'y' } })
    expect(hook.take()).toHaveLength(1)
    // The title is not part of what makes a fixed-kind notice the same.
    await raise('same', { context: { scriptId: 's', accountId: 'y' }, title: '别的标题' })
    expect(hook.take()).toHaveLength(0)
    // Equal notices raised at once still push only once.
    await Promise.all([1, 2, 3, 4, 5].map(() => raise('same', { level: 'warning' })))
    expect(hook.take()).toHaveLength(1)
    expect((await app.action<Sent[]>('fx.sent')).filter(message => message.level === 'warning')).toHaveLength(1)
    await raise('other')
    expect(hook.take()).toHaveLength(1)
    // A failed push does not start the cooldown of its channel.
    await app.action('fx.fail', { on: true })
    const failed = await raise('same', { level: 'success' })
    expect((await get(failed)).deliveries.find(delivery => delivery.channel === 'fx-md')!.status).toBe('failed')
    await app.action('fx.fail', { on: false })
    const retried = await raise('same', { level: 'success' })
    expect(Object.fromEntries((await get(retried)).deliveries.map(delivery => [delivery.channel, delivery.status])))
      .toMatchObject({ 'fx-md': 'sent', [channelA]: 'skipped' })
    // Clearing the inbox forgets what was pushed.
    await app.action('notification-center.clear', { scope: 'all', confirmed: true })
    hook.take()
    await raise('same')
    expect(hook.take()).toHaveLength(1)

    // Channel templates: unknown placeholders are refused; the inbox keeps the original title; test sends carry no link.
    await expect(save({ channels: { 'fx-md': route({ template: { body: '{nope}' } }) } })).rejects.toThrow('没有这个占位符')
    await expect(app.query('notification-center.rules.preview', { channel: 'fx-md', template: { title: '{x}' } })).rejects.toThrow('占位符')
    await save({ channels: { 'fx-md': route({ template: { title: '[{level}] {title}', body: '{body}|{source}|{kind}\n{field:关卡}\n{field:无}' } }) } })
    await app.action('fx.sent')
    id = await raise('m1', { title: '{level}', fields: { 关卡: '1-7' } })
    expect((await app.action<Sent[]>('fx.sent'))[0]).toMatchObject({ title: '[信息] {level}', text: '正文|测试来源|测试提示\n1-7',
      markdown: '正文|测试来源|测试提示\n1-7', path: `/notification-center?id=${encodeURIComponent(id)}` })
    expect((await get(id)).title).toBe('{level}')
    await app.action('notification-center.test', { channel: 'fx-md' })
    const tested = (await app.action<Sent[]>('fx.sent'))[0]
    expect(tested.title).toBe('[信息] AUTO-MASC 测试通知')
    expect(tested.path).toBeUndefined()

    // The Windows channel hands the desktop host the page to open when the notification is clicked.
    expect((await app.query<Item[]>('plugins.list')).some(entry => entry.id === 'notification-windows')).toBeTruthy()
    await app.action('plugins.toggle', { id: 'notification-windows', enabled: true })
    id = await raise('w1', { title: '点我' })
    expect(notified).toEqual([{ title: '点我', body: '正文', path: `/notification-center?id=${encodeURIComponent(id)}` }])
  } finally {
    hook.close()
    await app.close()
  }
})

test('the rules page edits cooldowns and templates, and a desktop link opens its notice', async ({ page }) => {
  test.setTimeout(240_000)
  const app = await startApp({ page })
  try {
    await writeFile(join(app.dataDir, 'plugins', 'fx.mjs'), fixture)
    const plugin = await app.action<Item>('plugins.install', { name: '通知投递测试插件', source: 'fx.mjs', trusted: true })
    await app.action('plugins.toggle', { id: plugin.id, enabled: true })
    for (const name of ['群一', '群二']) await app.action('notifications.add', { name, url: 'http://127.0.0.1:9/x' })
    // Stands in for the desktop client: the test calls the navigation handler the console registers.
    await page.addInitScript(() => {
      const host = window as unknown as { masDesktop: unknown; __go?: (path: string) => void }
      host.masDesktop = { onNavigate(handler: (path: string) => void) { host.__go = handler; return () => {} } }
    })
    const go = (path: string) => page.evaluate(target => (window as unknown as { __go: (path: string) => void }).__go(target), path)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${app.address}/notification-center/rules`)
    const cool = page.getByRole('spinbutton', { name: '「测试提示」的冷却时间（分钟）' })
    await cool.fill('15')
    await cool.blur()
    await page.getByRole('group', { name: '测试渠道' }).getByRole('button', { name: '模板' }).click()
    const dialog = page.getByRole('dialog', { name: '测试渠道 的通知模板' })
    await expect(dialog.locator('.rules-preview')).toContainText('示例任务 执行完成')
    await dialog.getByLabel('标题模板').fill('[{level}] {title}')
    await expect(dialog.locator('.rules-preview strong')).toHaveText('[成功] 示例任务 执行完成')
    await dialog.getByLabel('正文模板').fill('A')
    await dialog.getByRole('button', { name: '{script} 托管' }).click()
    await expect(dialog.getByLabel('正文模板')).toHaveValue('A{script}')
    await expect(dialog.locator('.rules-preview pre')).toHaveText('A示例托管')
    await dialog.getByLabel('标题模板').fill('{typo}')
    await expect(dialog.locator('.el-alert')).toContainText('模板里没有这个占位符：{typo}')
    await dialog.getByRole('button', { name: '确定' }).click()
    await expect(dialog).toBeVisible()
    await dialog.getByLabel('标题模板').fill('[{level}] {title}')
    await dialog.getByRole('button', { name: '确定' }).click()
    await expect(dialog).toBeHidden()

    // With unsaved rules, a clicked desktop notification asks before leaving.
    const id = (await app.action<Item>('fx.raise', { notice: { key: 'note', instance: 'old', title: '最早的通知', body: '最早正文' } })).id
    const link = `/notification-center?id=${encodeURIComponent(id)}`
    let asked = ''
    page.once('dialog', prompt => { asked = prompt.message(); void prompt.dismiss() })
    await go(link)
    await expect.poll(() => asked).not.toBe('')
    await expect(page).toHaveURL(/rules$/u)
    await page.getByRole('button', { name: '保存' }).first().click()
    await expect(page.locator('.el-message', { hasText: '推送规则已保存' })).toBeVisible()
    await page.reload()
    await expect(cool).toHaveValue('15')
    const saved = (await app.query<Rules>('notification-center.rules')).rules
    expect(saved.cooldowns).toEqual({ 'fixture:note': 15 })
    expect(saved.channels['fx-md'].template).toEqual({ title: '[{level}] {title}', body: 'A{script}' })
    await expect(page.locator('th.rules-channel', { hasText: 'Webhook · 群一' })).toBeVisible()
    await cool.fill('')
    await cool.blur()
    await page.getByRole('button', { name: '保存' }).first().click()
    await expect.poll(async () => (await app.query<Rules>('notification-center.rules')).rules.cooldowns).toEqual({})

    // A link to a notice on the first page opens it in the list.
    await go(link)
    await expect(page).toHaveURL(app.address + link)
    await expect(page.locator('.inbox-item.open .inbox-detail')).toContainText('最早正文')
    await expect(page.getByText('打开的通知')).toHaveCount(0)
    for (let index = 0; index < 70; index++) {
      await app.action('fx.raise', { notice: { key: 'note', instance: `n${index}`, title: `通知${index}`, body: 'x' } })
    }
    // Far down the list, from a second click while the page is already open.
    const target = (await app.query<{ items: Item[] }>('notification-center.list')).items[30].id
    await page.goto(`${app.address}/notification-center`)
    await expect(page.locator('.inbox-item').first()).toBeVisible()
    await go(`/notification-center?id=${encodeURIComponent(target)}`)
    const open = page.locator('.inbox-item.open')
    await expect(open).toHaveAttribute('data-notice', target)
    await expect(open).toBeInViewport()
    // Outside the loaded page, it is shown on its own above the list; the same link again keeps it open.
    await go(link)
    await expect(open).toHaveAttribute('data-notice', id)
    await expect(open).toBeInViewport()
    await expect(page.getByText('打开的通知')).toBeVisible()
    await go(link)
    await expect(open).toHaveAttribute('data-notice', id)
    // A deleted notice reports so and leaves the list usable.
    await app.action('notification-center.remove', { id })
    await page.goto(app.address + link)
    await expect(page.locator('.el-message--error')).toContainText('通知不存在')
    await expect(page.locator('.inbox-item').first()).toBeVisible()
    // The rules page works on a phone width.
    await page.setViewportSize({ width: 390, height: 800 })
    await page.goto(`${app.address}/notification-center/rules`)
    await expect(cool).toBeVisible()
  } finally { await app.close() }
})
