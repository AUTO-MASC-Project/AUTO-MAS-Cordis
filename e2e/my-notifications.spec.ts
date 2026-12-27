import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { startApp } from './auth.ts'

// Raises notices of its own source and lets the test rewrite stored deliveries and read raw inbox rows.
const fixture = `
  export default { inject: ['mas.ui', 'mas.notifications', 'mas.database'], apply(ctx) {
    const notices = ctx.get('mas.notifications').catalog(ctx, 'fixture', [{ key: 'note', title: '测试提示', level: 'info' }], { label: '测试来源' })
    const db = ctx.get('mas.database')
    ctx.get('mas.ui').scope(ctx, undefined, {}, {
      'fx.raise': async input => ({ id: await notices.emit(input.notice) }),
      'fx.deliveries': async input => {
        const row = await db.get('notification-inbox', input.id)
        await db.put('notification-inbox', { ...row, deliveries: input.deliveries, failed: true })
      },
      'fx.row': async input => db.get('notification-inbox', input.id),
    }, { level: 4 })
  } }
`

type Item = { id: string }
type Notice = Item & { deliveries: unknown[]; attachments: { id: string; href: string; text?: string }[]; context: { runId?: string } }
type Row = { readBy?: string[] }
type Reply = { status: number; body: { data?: unknown; error?: string } }
const userPassword = 'User-e2e-Pass-1!'

test('users see only the notices of their own accounts', async ({ browser }) => {
  test.setTimeout(240_000)
  const app = await startApp()
  try {
    await writeFile(join(app.dataDir, 'plugins', 'fx.mjs'), fixture)
    const plugin = await app.action<Item>('plugins.install', { name: '通知范围测试插件', source: 'fx.mjs', trusted: true })
    await app.action('plugins.toggle', { id: plugin.id, enabled: true })
    const script = await app.action<Item>('scripts.create', { name: '托管甲', command: process.execPath })
    const other = await app.action<Item>('scripts.create', { name: '托管乙', command: process.execPath })
    const own = await app.action<Item>('accounts.create', { scriptId: script.id, name: '我的号' })
    const foreign = await app.action<Item>('accounts.create', { scriptId: script.id, name: '别人的号' })
    const third = await app.action<Item>('accounts.create', { scriptId: other.id, name: '第三个号' })

    /** A console login of the given access level, signed in from its own browser context. */
    const makeUser = async (username: string, level: number) => {
      const { id } = await app.action<Item>('access.account.create', { username, password: userPassword })
      await app.action('access.account.level', { userId: id, level: String(level) })
      const context = await browser.newContext({ viewport: { width: 1360, height: 860 } })
      const response = await context.request.post(`${app.address}/api/auth`, { data: { username, password: userPassword } })
      expect(response.ok(), await response.text()).toBeTruthy()
      const send = async (kind: 'query' | 'actions', name: string, input: unknown = {}): Promise<Reply> => {
        const reply = await context.request.post(`${app.address}/api/ui/v1/${kind}`, { data: { id: name, input } })
        return { status: reply.status(), body: await reply.json() }
      }
      const data = async <T>(kind: 'query' | 'actions', name: string, input: unknown = {}) => (await send(kind, name, input)).body.data as T
      return { id, context, send, data }
    }
    const user = await makeUser('user2', 2)
    const mate = await makeUser('user2b', 2)
    const operator = await makeUser('user3', 3)
    const admin = await makeUser('user4', 4)
    for (const who of [user, mate]) await app.action('access.hosted.grant', { userId: who.id, scriptId: script.id, accountId: own.id })

    const raise = async (instance: string, title: string, context: object, extra: object = {}) =>
      (await app.action<Item>('fx.raise', { notice: { key: 'note', instance, title, body: `${title}正文`, context, ...extra } })).id
    const contextOf = (owner: Item, account: Item, name: string) => ({
      runId: `run-${account.id}`, scriptId: owner.id, scriptName: '托管', accountId: account.id, accountName: name, queueId: 'q1', queueName: '机密队列' })
    const mine = await raise('1', '我的通知一', contextOf(script, own, '我的号'),
      { attachments: [{ kind: 'text', name: 'a.log', text: 'own log' }], fields: { 关卡: '1-7' } })
    const mine2 = await raise('2', '我的通知二', contextOf(script, own, '我的号'))
    const theirs = await raise('3', '别人的通知', contextOf(script, foreign, '别人的号'), { attachments: [{ kind: 'text', name: 'b.log', text: 'foreign log' }] })
    const thirds = await raise('4', '第三人的通知', contextOf(other, third, '第三个号'))
    const loose = await raise('5', '无账号通知', {})
    const at = new Date().toISOString()
    await app.action('fx.deliveries', { id: mine, deliveries: [
      { channel: 'smtp', route: 'shared', label: '共享SMTP', status: 'failed', error: '机密错误', attempts: 1, at },
      { channel: 'smtp', route: 'account', label: '邮件：收件邮箱', status: 'failed', error: '机密错误二', attempts: 2, at }] })

    // A 2-level user lists only the notices of the accounts granted to them, without shared routes, read markers or queue names.
    const list = await user.send('query', 'my-notifications.list')
    expect(list.status).toBe(200)
    const listed = list.body.data as { items: Item[] }
    expect(listed.items.map(item => item.id).sort()).toEqual([mine, mine2].sort())
    const got = await user.data<Notice>('query', 'my-notifications.get', { id: mine })
    expect(JSON.stringify([got, list.body])).not.toMatch(/机密|共享SMTP|readBy|queue/u)
    expect(got.deliveries).toHaveLength(1)
    expect(got.attachments[0].text).toBe('own log')
    for (const id of [theirs, thirds, loose, 'nope']) {
      const reply = await user.send('query', 'my-notifications.get', { id })
      expect(reply.status).not.toBe(200)
      expect(JSON.stringify(reply.body)).toContain('通知不存在')
    }
    expect((await user.send('query', 'my-notifications.list', { accountId: foreign.id, scriptId: script.id })).status).not.toBe(200)
    expect((await user.data<{ items: Item[] }>('query', 'my-notifications.list', { accountId: own.id, scriptId: script.id })).items).toHaveLength(2)
    expect((await user.data<{ items: Item[] }>('query', 'my-notifications.list', { scriptId: script.id })).items).toHaveLength(2)
    expect((await user.data<{ items: Item[] }>('query', 'my-notifications.list', { text: '别人' })).items).toHaveLength(0)
    expect(await user.data('query', 'my-notifications.list', { limit: 1 })).toMatchObject({ hasMore: true })
    const filters = await user.data<{ accounts: Item[] }>('query', 'my-notifications.filters')
    expect(filters.accounts.map(account => account.id)).toEqual([own.id])

    // The notification center itself stays closed below level 4, including its attachment download.
    for (const id of ['notification-center.list', 'notification-center.get', 'notification-center.unread', 'notification-center.filters', 'notification-center.rules']) {
      for (const who of [user, operator]) expect((await who.send('query', id, { id: mine })).status, id).toBe(403)
    }
    for (const id of ['notification-center.read', 'notification-center.remove', 'notification-center.clear', 'notification-center.retry',
      'notification-center.rules.save', 'notification-center.test']) {
      for (const who of [user, operator]) {
        expect((await who.send('actions', id, { id: mine, all: true, read: true, scope: 'all', confirmed: true })).status, id).toBe(403)
      }
    }
    const download = (who: typeof user, route: string, id: string, attachment: string) =>
      who.context.request.get(`${app.address}/api/ui/v1/download/${route}?id=${encodeURIComponent(id)}&attachment=${attachment}`)
    const foreignAttachment = (await app.query<Notice>('notification-center.get', { id: theirs })).attachments[0].id
    expect(await (await user.context.request.get(app.address + got.attachments[0].href)).text()).toBe('own log')
    expect((await download(user, 'my-notification-attachment', theirs, foreignAttachment)).ok()).toBeFalsy()
    expect((await download(user, 'my-notification-attachment', mine, foreignAttachment)).ok()).toBeFalsy()
    expect((await download(user, 'notification-attachment', mine, got.attachments[0].id)).ok()).toBeFalsy()

    // Read state is kept per login; the administrator's own read state is separate.
    expect(await user.data('query', 'my-notifications.unread')).toEqual({ unread: 2 })
    expect(await user.data('actions', 'my-notifications.read', { ids: [mine, theirs], read: true })).toEqual({ changed: 1 })
    expect(await user.data('query', 'my-notifications.unread')).toEqual({ unread: 1 })
    expect((await user.data<{ items: Item[] }>('query', 'my-notifications.list', { unread: true })).items.map(item => item.id)).toEqual([mine2])
    expect(await mate.data('query', 'my-notifications.unread')).toEqual({ unread: 2 })
    expect(await app.query('notification-center.unread')).toMatchObject({ unread: 5 })
    expect((await app.action<Row>('fx.row', { id: mine })).readBy).toEqual([user.id])
    expect((await app.action<Row>('fx.row', { id: theirs })).readBy).toBeUndefined()
    expect(JSON.stringify(await app.query('notification-center.list'))).not.toContain('readBy')
    await app.action('notification-center.read', { ids: [mine2], read: true })
    expect(await user.data('query', 'my-notifications.unread')).toEqual({ unread: 1 })
    // Two logins marking everything at once both keep their marks.
    await Promise.all([user, mate].map(who => who.send('actions', 'my-notifications.read', { all: true, read: true })))
    expect((await app.action<Row>('fx.row', { id: mine })).readBy!.sort()).toEqual([user.id, mate.id].sort())
    await user.send('actions', 'my-notifications.read', { ids: [mine], read: false })
    expect(await user.data('query', 'my-notifications.unread')).toEqual({ unread: 1 })

    // Level 3 sees every account, but not notices without one.
    expect((await operator.data<{ items: Item[] }>('query', 'my-notifications.list')).items).toHaveLength(4)

    // The user's console: their inbox, a bell pointing at it, and nothing that changes other people's notices.
    const page = await user.context.newPage()
    await page.goto(`${app.address}/my-notifications`)
    await expect(page.locator('.inbox-item')).toHaveCount(2)
    const bell = page.locator('.notice-bell').getByRole('link')
    await expect(bell).toHaveAccessibleName('我的通知（1 条未读）')
    await expect(bell).toHaveAttribute('href', '/my-notifications')
    await page.locator('.inbox-row', { hasText: '我的通知一' }).click()
    await expect(page.locator('.inbox-detail')).toContainText('邮件：收件邮箱')
    await expect(bell).toHaveAccessibleName('我的通知')
    await expect(page.getByRole('button', { name: /清空|删除|重试/u })).toHaveCount(0)
    await expect(page.getByRole('link', { name: '推送规则' })).toHaveCount(0)
    await expect(page.getByRole('link', { name: '查看运行详情' })).toBeVisible()
    await page.getByRole('button', { name: '筛选', exact: true }).click()
    await expect(page.getByText('仅投递失败')).toHaveCount(0)
    await page.goto(`${app.address}/notification-center`)
    await expect(page.locator('.inbox-item')).toHaveCount(0)

    // A level-4 console opens the notification center from the same address and has a single navigation entry.
    const adminPage = await admin.context.newPage()
    await adminPage.goto(`${app.address}/my-notifications`)
    await expect(adminPage.locator('.inbox-item')).toHaveCount(5)
    await expect(adminPage.getByRole('button', { name: '清空' })).toBeVisible()
    await expect(adminPage.getByRole('link', { name: '我的通知' })).toHaveCount(0)
    await expect(adminPage.locator('.notice-bell').getByRole('link')).toHaveAttribute('href', '/notification-center')

    // Hiding the page, hiding run history and revoking the account each take effect on the next request.
    await app.action('access.routes.set', { userId: mate.id, routeId: 'page:my-notifications', access: 'hidden' })
    expect((await mate.send('query', 'my-notifications.list')).status).toBe(403)
    expect((await download(mate, 'my-notification-attachment', mine, got.attachments[0].id)).ok()).toBeFalsy()
    await app.action('access.routes.set', { userId: user.id, routeId: 'page:history', access: 'hidden' })
    expect((await user.data<Notice>('query', 'my-notifications.get', { id: mine })).context.runId).toBeUndefined()
    await app.action('access.hosted.revoke', { userId: user.id, scriptId: script.id, accountId: own.id })
    expect((await user.data<{ items: Item[] }>('query', 'my-notifications.list')).items).toHaveLength(0)
    expect((await user.send('query', 'my-notifications.get', { id: mine })).status).not.toBe(200)
  } finally { await app.close() }
})
