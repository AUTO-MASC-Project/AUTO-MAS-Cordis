import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { createApp } from '../server/app.ts'

const token = 'notification-center-browser-token'

// Raises notices of its own source through the emitter `catalog()` hands back.
const noticeFixture = `
  export default { inject: ['mas.ui', 'mas.notifications'], apply(ctx) {
    const notices = ctx.get('mas.notifications').catalog(ctx, 'fixture', [
      { key: 'note', title: '测试提示', level: 'info' },
      { key: 'broken', title: '测试故障', level: 'error' },
    ], { label: '测试来源' })
    ctx.get('mas.ui').scope(ctx, undefined, {
      'notice-fixture.raise': async input => ({ id: await notices.emit(input.notice) }),
    })
  } }
`

// Two channels that fail the first send of every notice and deliver from then on. Test sends always go through.
const channelFixture = `
  export default { inject: ['mas.notifications'], apply(ctx) {
    const service = ctx.get('mas.notifications')
    const attempted = new Set()
    for (const [id, label] of [['fixture-a', '测试渠道甲'], ['fixture-b', '测试渠道乙']]) {
      service.register(ctx, { id, label, capabilities: { format: 'text' }, async send(message) {
        const key = id + '|' + message.id
        if (!message.test && !attempted.has(key)) {
          attempted.add(key)
          throw Object.assign(new Error('first send'), { safeMessage: label + '首次发送失败' })
        }
        return 'sent'
      } })
    }
  } }
`

const offRoute = { enabled: false, minLevel: 'info', overrides: {}, queueDigest: false }

async function choose(page: Page, select: Locator, option: string) {
  await select.click()
  await page.locator('.el-select-dropdown__item:visible', { hasText: option }).first().click()
}

test('the inbox stores, delivers and retries notices, and the rules page edits where they are pushed', async ({ page }) => {
  test.setTimeout(240_000)
  const temp = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temp, 'masc-notification-center-'))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    app = await createApp({ dataDir, token })
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    const origin = `http://127.0.0.1:${bound.port}`
    const registered = await page.request.post(`${origin}/api/auth/register`, {
      data: { username: 'admin', password: 'Notices-e2e-1!' }, headers: { authorization: `Bearer ${token}` } })
    expect(registered.ok(), await registered.text()).toBeTruthy()
    const call = async <T>(kind: 'actions' | 'query', id: string, input: unknown = {}) => {
      const response = await page.request.post(`${origin}/api/ui/v1/${kind}`, { data: { id, input } })
      const body = await response.json()
      expect(response.ok(), JSON.stringify(body)).toBeTruthy()
      return body.data as T
    }
    const raise = (notice: Record<string, unknown>) => call<{ id: string }>('query', 'notice-fixture.raise', { notice })

    for (const [file, name, source] of [['notice-fixture.mjs', '通知来源测试插件', noticeFixture], ['channel-fixture.mjs', '通知渠道测试插件', channelFixture]]) {
      await writeFile(join(dataDir, 'plugins', file), source)
      const plugin = await call<{ id: string }>('actions', 'plugins.install', { name, source: file, trusted: true })
      await call('actions', 'plugins.toggle', { id: plugin.id, enabled: true })
    }
    const channelPlugin = (await call<{ id: string; name: string }[]>('query', 'plugins.list')).find(plugin => plugin.name === '通知渠道测试插件')!
    // The Webhook channel ships enabled without targets: switched off here, so only the fixture channels take deliveries.
    // A key of a channel that no longer exists is kept until the rules page prunes it.
    await call('actions', 'notification-center.rules.save', { rules: { kinds: {}, channels: { notifications: offRoute, 'gone-channel': offRoute } } })

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${origin}/scheduler`)
    const bell = page.locator('.notice-bell').getByRole('link')
    await expect(bell).toHaveAccessibleName('通知中心')

    // The badge follows the inbox through the 'changed' event, without a reload.
    const tip = await raise({ key: 'note', title: '每日提示', body: '今天的任务已经排好。' })
    await expect(bell).toHaveAccessibleName('通知中心（1 条未读）')
    const failure = await raise({ key: 'broken', title: '任务出错', body: '战斗过程中断开了连接。', fields: { 关卡: '1-7' },
      attachments: [{ kind: 'text', name: 'battle.log', text: 'first line\nconnection lost' }],
      context: { runId: 'fixture-run-1', scriptId: 'fixture-script', scriptName: '测试托管' } })
    expect(failure.id).toBe('fixture-run-1:fixture:broken:')
    await raise({ key: 'note', instance: 'second', title: '补充提示', body: '明天记得领取奖励。' })
    await expect(bell).toHaveAccessibleName('通知中心（3 条未读）')

    await bell.click()
    await expect(page).toHaveURL(`${origin}/notification-center`)
    const row = (title: string) => page.locator('.inbox-item').filter({ has: page.getByRole('button', { name: new RegExp(title, 'u') }) })
    const rowButton = (title: string) => row(title).locator('.inbox-row')
    await expect(page.locator('.inbox-item')).toHaveCount(3)
    await expect(page.locator('.inbox-item.unread')).toHaveCount(3)
    await expect(rowButton('任务出错')).toContainText('测试来源')
    await expect(rowButton('任务出错')).toContainText('测试托管')
    await expect(rowButton('任务出错')).toContainText('失败 2')

    // Expanding marks the entry read and shows what it carries.
    await rowButton('任务出错').click()
    await expect(rowButton('任务出错')).toHaveAttribute('aria-expanded', 'true')
    await expect(row('任务出错')).not.toHaveClass(/unread/u)
    await expect(bell).toHaveAccessibleName('通知中心（2 条未读）')
    const detail = row('任务出错').locator('.inbox-detail')
    await expect(detail).toContainText('战斗过程中断开了连接。')
    await expect(detail.locator('.inbox-fields')).toContainText('关卡')
    await expect(detail.locator('.inbox-fields')).toContainText('1-7')
    const download = detail.getByRole('link', { name: '下载 battle.log' })
    await expect(download).toBeVisible()
    const file = await page.request.get(`${origin}${await download.getAttribute('href')}`)
    expect(file.ok()).toBeTruthy()
    expect(await file.text()).toBe('first line\nconnection lost')
    const deliveries = detail.locator('.inbox-deliveries li')
    await expect(deliveries).toHaveCount(2)
    await expect(deliveries.filter({ hasText: '测试渠道甲' })).toContainText('测试渠道甲首次发送失败')
    await expect(deliveries.filter({ hasText: '测试渠道乙' })).toContainText('测试渠道乙首次发送失败')
    await expect(deliveries.getByRole('button', { name: '重试', exact: true })).toHaveCount(2)
    await expect(detail.getByRole('link', { name: '查看运行详情' })).toHaveAttribute('href', '/history/run/fixture-run-1')
    await detail.getByRole('button', { name: '重试全部失败项' }).click()
    await expect(page.locator('.el-message', { hasText: '已重新发送' })).toBeVisible()
    await expect(deliveries.filter({ hasText: '已送达' })).toHaveCount(2)
    await expect(deliveries.getByRole('button', { name: '重试', exact: true })).toHaveCount(0)
    await expect(detail.getByRole('button', { name: '重试全部失败项' })).toHaveCount(0)
    await expect(rowButton('任务出错')).toContainText('已送达 2')

    // One delivery at a time: the other one stays failed.
    await rowButton('每日提示').click()
    await expect(bell).toHaveAccessibleName('通知中心（1 条未读）')
    const tipDetail = row('每日提示').locator('.inbox-detail')
    await expect(tipDetail).toContainText('今天的任务已经排好。')
    await expect(tipDetail.getByRole('link', { name: '查看运行详情' })).toHaveCount(0)
    const tipDeliveries = tipDetail.locator('.inbox-deliveries li')
    await tipDeliveries.filter({ hasText: '测试渠道甲' }).getByRole('button', { name: '重试', exact: true }).click()
    await expect(page.locator('.el-message', { hasText: '已重新发送' }).last()).toBeVisible()
    await expect(tipDeliveries.filter({ hasText: '测试渠道甲' })).toContainText('已送达')
    await expect(tipDeliveries.filter({ hasText: '测试渠道乙' })).toContainText('测试渠道乙首次发送失败')
    await expect(tipDetail.getByRole('button', { name: '重试全部失败项' })).toHaveCount(0)
    const tipEntry = await call<{ failed: boolean; deliveries: { status: string; attempts: number }[] }>('query', 'notification-center.get', { id: tip.id })
    expect(tipEntry.failed).toBe(true)
    expect(tipEntry.deliveries.map(delivery => [delivery.status, delivery.attempts])).toEqual([['sent', 2], ['failed', 1]])
    await rowButton('每日提示').click()
    await expect(tipDetail).toHaveCount(0)

    // Filters live in a sidebar that starts collapsed.
    await expect(page.getByRole('complementary', { name: '筛选' })).toHaveCount(0)
    await page.getByText('只看未读', { exact: true }).click()
    await expect(page.locator('.inbox-item')).toHaveCount(1)
    await expect(rowButton('补充提示')).toBeVisible()
    await page.getByText('只看未读', { exact: true }).click()
    await expect(page.locator('.inbox-item')).toHaveCount(3)
    await page.getByRole('button', { name: '筛选', exact: true }).click()
    const sidebar = page.getByRole('complementary', { name: '筛选' })
    await sidebar.locator('.el-checkbox', { hasText: '错误' }).click()
    await expect(page.locator('.inbox-item')).toHaveCount(1)
    await expect(rowButton('任务出错')).toBeVisible()
    await expect(page.getByText('已启用 1 个筛选条件')).toBeVisible()
    await sidebar.getByRole('button', { name: '清除筛选' }).click()
    await expect(page.locator('.inbox-item')).toHaveCount(3)
    const field = (label: string) => sidebar.locator('.inbox-field').filter({ has: page.getByText(label, { exact: true }) }).locator('.el-select')
    await choose(page, field('来源'), '宿主')
    await expect(page.getByText('没有符合条件的通知。')).toBeVisible()
    await choose(page, field('来源'), '测试来源')
    await expect(page.locator('.inbox-item')).toHaveCount(3)
    await sidebar.getByRole('button', { name: '清除筛选' }).click()
    await choose(page, field('种类'), '测试故障')
    await expect(page.locator('.inbox-item')).toHaveCount(1)
    await expect(rowButton('任务出错')).toBeVisible()
    await sidebar.getByRole('button', { name: '清除筛选' }).click()
    await expect(page.locator('.inbox-item')).toHaveCount(3)
    await choose(page, field('托管'), '测试托管')
    await expect(page.locator('.inbox-item')).toHaveCount(1)
    await expect(rowButton('任务出错')).toBeVisible()
    await sidebar.getByRole('button', { name: '清除筛选' }).click()
    await expect(page.locator('.inbox-item')).toHaveCount(3)
    await sidebar.getByRole('textbox').first().fill('领取奖励')
    await expect(page.locator('.inbox-item')).toHaveCount(1)
    await expect(rowButton('补充提示')).toBeVisible()
    await sidebar.getByRole('button', { name: '清除筛选' }).click()
    await expect(page.locator('.inbox-item')).toHaveCount(3)
    await page.getByRole('button', { name: '收起侧栏' }).click()
    await expect(sidebar).toHaveCount(0)

    await page.getByRole('button', { name: '全部标为已读' }).click()
    await expect(bell).toHaveAccessibleName('通知中心')
    await expect(page.locator('.inbox-item.unread')).toHaveCount(0)
    expect(await call('query', 'notification-center.unread')).toEqual(expect.objectContaining({ unread: 0 }))

    // Clearing asks first: only read ones, then everything.
    await raise({ key: 'note', instance: 'third', title: '新的提示', body: '还没有看过。' })
    await expect(bell).toHaveAccessibleName('通知中心（1 条未读）')
    await expect(page.locator('.inbox-item')).toHaveCount(4)
    const clear = async (scope: string) => {
      await page.locator('.inbox-toolbar').getByRole('button', { name: '清空', exact: true }).click()
      await page.locator('.el-dropdown-menu__item:visible', { hasText: scope }).click()
      return page.locator('.el-message-box')
    }
    let confirm = await clear('已读的')
    await expect(confirm).toContainText('清空已读的通知？')
    await confirm.getByRole('button', { name: '取消' }).click()
    await expect(page.locator('.inbox-item')).toHaveCount(4)
    confirm = await clear('已读的')
    await confirm.getByRole('button', { name: '清空', exact: true }).click()
    await expect(page.locator('.el-message', { hasText: '已删除 3 条通知' })).toBeVisible()
    await expect(page.locator('.inbox-item')).toHaveCount(1)
    await expect(rowButton('新的提示')).toBeVisible()
    confirm = await clear('全部')
    await expect(confirm).toContainText('清空全部通知？')
    await confirm.getByRole('button', { name: '清空', exact: true }).click()
    await expect(page.getByText('还没有通知。')).toBeVisible()
    await expect(bell).toHaveAccessibleName('通知中心')

    // The rules page is the other tab of the notification center.
    await page.getByRole('tab', { name: '推送规则' }).click()
    await expect(page).toHaveURL(`${origin}/notification-center/rules`)
    const column = (label: string) => page.locator('th.rules-channel').filter({ hasText: label })
    const controls = (name: string) => page.locator('.rules-options').getByRole('group', { name, exact: true })
    await expect(page.locator('th.rules-channel')).toHaveCount(2)
    expect((await page.locator('.rules-corner').boundingBox())!.height).toBeLessThan(60)
    for (const label of ['测试渠道甲', '测试渠道乙']) {
      await expect(column(label).locator('.el-tag')).toHaveText('可用')
      await expect(controls(label).getByRole('switch')).toBeChecked()
    }
    const first = controls('测试渠道甲')
    await expect(first.getByText('启用', { exact: true })).toBeVisible()
    await expect(first.getByRole('combobox', { name: '最低级别' })).toBeVisible()
    await expect(first.getByText('队列内只发汇总')).toBeVisible()

    await first.getByRole('button', { name: '测试' }).click()
    const testDialog = page.getByRole('dialog', { name: '测试 测试渠道甲' })
    await testDialog.getByRole('button', { name: '发送测试通知' }).click()
    await expect(testDialog.getByRole('status')).toHaveText('测试通知已发送')
    await testDialog.getByRole('button', { name: '关闭' }).click()
    await expect(testDialog).toBeHidden()

    const status = page.locator('.rules-dirty')
    await expect(status).toHaveCount(0)
    await expect(page.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
    const cell = page.getByRole('combobox', { name: '测试故障 · 测试渠道甲' })
    await expect(cell).toBeVisible()
    await page.locator('.el-select').filter({ has: cell }).click()
    const options = page.locator('.el-select-dropdown:visible .el-select-dropdown__item')
    await expect(options).toHaveText(['按级别', '总是', '从不'])
    await options.filter({ hasText: '从不' }).click()
    await expect(status).toHaveText('有未保存的修改')
    await choose(page, first.locator('.el-select'), '警告及以上')
    await first.getByText('队列内只发汇总').click()

    // Leaving with unsaved changes asks first; dismissing stays on the page with the draft.
    page.once('dialog', dialog => {
      expect(dialog.message()).toBe('推送规则有未保存的修改，确定离开？')
      void dialog.dismiss()
    })
    await page.getByRole('tab', { name: '收件箱' }).click()
    await expect(page).toHaveURL(`${origin}/notification-center/rules`)
    await expect(status).toHaveText('有未保存的修改')

    await page.getByRole('button', { name: '保存', exact: true }).click()
    await expect(page.locator('.el-message', { hasText: '推送规则已保存' })).toBeVisible()
    await expect(status).toHaveCount(0)
    const saved = await call<{ rules: { channels: Record<string, { minLevel: string; queueDigest: boolean; overrides: Record<string, string> }> } }>(
      'query', 'notification-center.rules')
    expect(saved.rules.channels['fixture-a']).toEqual({ enabled: true, minLevel: 'warning', overrides: { 'fixture:broken': 'never' }, queueDigest: true })
    expect(saved.rules.channels['gone-channel']).toEqual(offRoute)

    // Pruning drops the key of the channel that is gone, after a confirmation.
    await page.getByRole('button', { name: '说明', exact: true }).click()
    const notes = page.getByRole('complementary', { name: '说明' })
    await expect(notes).toContainText('渠道 gone-channel')
    await notes.getByRole('button', { name: '清理失效项' }).click()
    const pruneBox = page.locator('.el-message-box')
    await expect(pruneBox).toContainText('删除已不存在的种类和渠道的设置？')
    await pruneBox.locator('.el-button--primary').click()
    await expect(notes).toContainText('没有失效项。')
    await expect(notes.getByRole('button', { name: '清理失效项' })).toBeDisabled()
    const pruned = await call<{ rules: { channels: Record<string, unknown> } }>('query', 'notification-center.rules')
    expect(Object.keys(pruned.rules.channels).sort()).toEqual(['fixture-a'])

    // With the guard satisfied, the tab moves without asking.
    await page.getByRole('tab', { name: '收件箱' }).click()
    await expect(page).toHaveURL(`${origin}/notification-center`)

    // Without any channel the matrix says how to get one.
    await call('actions', 'plugins.toggle', { id: channelPlugin.id, enabled: false })
    await call('actions', 'plugins.toggle', { id: 'notifications', enabled: false })
    await page.goto(`${origin}/notification-center/rules`)
    await expect(page.getByText('还没有启用通知渠道。在插件中心启用通知插件后，可以在这里设置推送规则。')).toBeVisible()
    await expect(page.locator('th.rules-channel')).toHaveCount(0)

    // The bell exists only while the inbox page does.
    await page.goto(`${origin}/scheduler`)
    await expect(bell).toBeVisible()
    await call('actions', 'plugins.toggle', { id: 'notification-center', enabled: false })
    await expect(page.locator('.notice-bell')).toHaveCount(0)
  } finally {
    try { await app?.close() } finally {
      const directory = await realpath(dataDir)
      assert.equal(dirname(directory), temp)
      assert.match(basename(directory), /^masc-notification-center-/u)
      await rm(directory, { recursive: true, force: true })
    }
  }
})

test('the inbox and the rules matrix fill the content area below the page tabs', async ({ page }) => {
  test.setTimeout(120_000)
  const temp = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temp, 'masc-notification-layout-'))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    app = await createApp({ dataDir, token })
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    const origin = `http://127.0.0.1:${bound.port}`
    const registered = await page.request.post(`${origin}/api/auth/register`, {
      data: { username: 'admin', password: 'Notices-e2e-1!' }, headers: { authorization: `Bearer ${token}` } })
    expect(registered.ok(), await registered.text()).toBeTruthy()

    await page.setViewportSize({ width: 1440, height: 900 })
    for (const [path, canvas] of [['/notification-center', '.inbox-canvas'], ['/notification-center/rules', '.rules-canvas']]) {
      await page.goto(`${origin}${path}`)
      const tabs = page.getByRole('tablist', { name: '通知中心标签' })
      await expect(tabs.getByRole('tab', { name: '收件箱' })).toBeVisible()
      await expect(page.locator(canvas)).toBeAttached()
      // The tab bar keeps its own height; the canvas takes the rest of the window and starts on screen.
      const bar = (await tabs.boundingBox())!
      expect(bar.height, `${path}: the tab bar`).toBeLessThan(120)
      const area = (await page.locator(canvas).boundingBox())!
      expect(area.y, `${path}: the canvas starts below the tabs and inside the window`).toBeLessThan(400)
      expect(area.height, `${path}: the canvas fills the window`).toBeGreaterThan(400)
    }
  } finally {
    try { await app?.close() } finally {
      const directory = await realpath(dataDir)
      assert.equal(dirname(directory), temp)
      assert.match(basename(directory), /^masc-notification-layout-/u)
      await rm(directory, { recursive: true, force: true })
    }
  }
})
