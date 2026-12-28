import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { createApp } from '../server/app.ts'
import { listenLocally } from './auth.ts'

let app: Awaited<ReturnType<typeof createApp>>
let dataDir: string
let address: string
let session: { name: string; value: string }

const token = 'browser-spec-token'

test.beforeAll(async () => {
  // Booting the host with every official plugin takes a while on a busy machine.
  test.setTimeout(120_000)
  dataDir = await mkdtemp(join(tmpdir(), 'mas-browser-'))
  app = await createApp({ dataDir, token })
  await listenLocally(app.server)
  const bound = app.server.address()
  if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
  address = `http://127.0.0.1:${bound.port}`
  // A fresh data directory asks for the first administrator; every page and API call waits for it.
  const registered = await fetch(`${address}/api/auth/register`, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'Browser-e2e-1!' }) })
  expect(registered.ok, await registered.clone().text()).toBeTruthy()
  const cookie = registered.headers.getSetCookie()[0]?.split(';')[0] ?? ''
  const split = cookie.indexOf('=')
  if (split < 1) throw new Error('Registration did not start a session')
  session = { name: cookie.slice(0, split), value: cookie.slice(split + 1) }
})

test.beforeEach(async ({ context }) => {
  await context.addCookies([{ ...session, url: address }])
})

test.afterAll(async () => {
  await app?.close()
  if (dataDir) await rm(dataDir, { recursive: true, force: true })
})

test('settings opens the first panel and keeps tab changes in browser history', async ({ page }) => {
  await page.goto(`${address}/devices`)
  await expect(page).toHaveURL(`${address}/plugins?plugin=devices`)
  await expect(page.getByRole('heading', { name: 'devices', exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: '插件工具' })).toBeVisible()
  const nav = page.getByRole('navigation', { name: '控制台页面' })
  for (const title of ['设备', '通知', '应用更新', 'MaaFramework']) {
    await expect(nav.getByRole('link', { name: title, exact: true })).toHaveCount(0)
  }
  await expect(nav.getByRole('link', { name: '插件市场', exact: true })).toHaveAttribute('href', '/market')
  await expect(nav.getByRole('link', { name: '游戏社区' })).toBeVisible()
  await expect(nav.getByRole('link', { name: '设置', exact: true })).toHaveCount(0)
  // Global settings live in the system group of the side rail, no longer in the plugin configuration tree.
  await expect(page.locator('.plugin-index').getByRole('link', { name: '全局设置', exact: true })).toHaveCount(0)
  const system = nav.getByRole('region', { name: '系统', exact: true })
  const settingsLink = system.getByRole('link', { name: '全局设置', exact: true })
  await expect(settingsLink).toHaveAttribute('href', '/settings')
  await settingsLink.click()
  await expect(page).toHaveURL(`${address}/settings`)
  const heading = page.getByRole('heading', { name: '全局设置', exact: true })
  const tabs = page.getByRole('tablist', { name: '设置分类' })
  const appearance = tabs.getByRole('tab', { name: '外观与语言', exact: true })
  const access = tabs.getByRole('tab', { name: '服务与访问', exact: true })
  const notifications = tabs.getByRole('tab', { name: '通知', exact: true })
  const appearancePanel = page.getByRole('tabpanel', { name: '外观与语言', exact: true })
  const notificationPanel = page.getByRole('tabpanel', { name: '通知', exact: true })
  await expect(heading).toBeVisible()
  await expect(appearance).toHaveAttribute('aria-selected', 'true')
  await expect(appearancePanel.getByRole('region', { name: '主题与显示模式' })).toBeVisible()
  const headingBox = (await heading.boundingBox())!
  const tabsBox = (await tabs.boundingBox())!
  const panelBox = (await appearancePanel.boundingBox())!
  expect(headingBox.y + headingBox.height).toBeLessThanOrEqual(tabsBox.y)
  expect(tabsBox.y + tabsBox.height).toBeLessThanOrEqual(panelBox.y)

  await notifications.click()
  await expect(page).toHaveURL(`${address}/settings?tab=notifications`)
  await expect(heading).toBeVisible()
  await expect(notifications).toHaveAttribute('aria-selected', 'true')
  await expect(notificationPanel.getByRole('region', { name: 'Webhook 通知' })).toBeVisible()
  await expect(appearancePanel).not.toBeVisible()

  await page.goBack()
  await expect(page).toHaveURL(`${address}/settings`)
  await expect(appearancePanel).toBeVisible()
  await page.goForward()
  await expect(page).toHaveURL(`${address}/settings?tab=notifications`)
  await expect(notificationPanel).toBeVisible()
  await page.reload()
  await expect(notificationPanel.getByRole('region', { name: 'Webhook 通知' })).toBeVisible()

  await notifications.focus()
  await page.keyboard.press('ArrowLeft')
  await expect(access).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(appearance).toBeFocused()
  await page.keyboard.press('Space')
  await expect(page).toHaveURL(`${address}/settings?tab=appearance`)
  await expect(appearancePanel).toBeVisible()

  await page.setViewportSize({ width: 390, height: 850 })
  await notifications.click()
  await expect(notificationPanel).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

test('legacy settings routes open their matching tabs', async ({ page }) => {
  for (const [path, tab, name] of [
    ['/notifications', 'notifications', '通知'],
    ['/settings/notifications', 'notifications', '通知'],
    ['/settings/appearance', 'appearance', '外观与语言'],
  ]) {
    await page.goto(`${address}${path}`)
    await expect(page).toHaveURL(`${address}/settings?tab=${tab}`)
    await expect(page.getByRole('tablist', { name: '设置分类' }).getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('tabpanel', { name, exact: true })).toBeVisible()
  }
})

test('settings tabs follow plugin contributions and fall back when an active tab is removed', async ({ page }) => {
  const source = 'settings-browser-fixture.mjs'
  await writeFile(join(dataDir, 'plugins', source), `
    export default { inject: ['mas.settings'], apply(ctx) {
      ctx.get('mas.settings').section(ctx, 'browser-fixture', {
        title: '扩展测试设置',
        components: [{ type: 'text', title: '插件测试配置', text: '来自 Cordis 插件的设置内容' }],
      })
    } }
  `)
  const action = async (id: string, input: Record<string, unknown>) => {
    const response = await page.request.post(`${address}/api/ui/v1/actions`, { data: { id, input } })
    const body = await response.json()
    expect(response.ok(), JSON.stringify(body)).toBeTruthy()
    return body.data as { id: string }
  }
  await page.goto(`${address}/settings`)
  const tabs = page.getByRole('tablist', { name: '设置分类' })
  const contributed = tabs.getByRole('tab', { name: '扩展测试设置', exact: true })
  await expect(tabs.getByRole('tab', { name: '外观与语言', exact: true })).toBeVisible()
  await expect(contributed).toHaveCount(0)
  const plugin = await action('plugins.install', { name: '浏览器设置测试插件', source, trusted: true })
  await action('plugins.toggle', { id: plugin.id, enabled: true })
  await contributed.click()
  await expect(page).toHaveURL(`${address}/settings?tab=browser-fixture`)
  await expect(page.getByRole('tabpanel', { name: '扩展测试设置' })).toContainText('来自 Cordis 插件的设置内容')

  await action('plugins.toggle', { id: plugin.id, enabled: false })
  await expect(contributed).toHaveCount(0)
  await expect(page).toHaveURL(`${address}/settings`)
  await expect(page.getByRole('tabpanel', { name: '外观与语言', exact: true })).toBeVisible()
})

test('configure a script and run only the selected account from a regular browser', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(address)
  await expect(page.getByRole('heading', { name: '概览', exact: true })).toBeVisible()
  await page.getByRole('link', { name: '托管管理' }).click()
  await expect(page).toHaveURL(`${address}/scripts`)
  await expect(page.getByRole('region', { name: '托管配置' })).toHaveCount(0)
  await page.getByRole('link', { name: '新建托管' }).click()
  await page.getByRole('link', { name: /^通用脚本/ }).click()
  await expect(page.getByRole('heading', { name: '配置通用脚本' })).toBeVisible()
  const form = page.getByRole('region', { name: '托管配置' })
  await form.getByLabel('托管名称', { exact: true }).fill('浏览器脚本')
  await form.getByLabel('可执行文件', { exact: true }).fill(process.execPath)
  await form.getByLabel('启动参数（JSON 数组）', { exact: true }).fill(JSON.stringify(['-e', 'console.log("web-only complete", process.argv[1] ?? "default")']))
  await form.getByRole('button', { name: '创建托管' }).click()
  await expect(page.getByRole('heading', { name: '浏览器脚本', exact: true })).toBeVisible()
  const detailsUrl = page.url()
  await expect(page.getByRole('region', { name: '账号列表' }).getByText('默认账号')).toBeVisible()
  await page.getByRole('link', { name: '编辑托管' }).click()
  await page.reload()
  await expect(form.getByLabel('托管名称', { exact: true })).toHaveValue('浏览器脚本')
  await expect(form.getByLabel('可执行文件', { exact: true })).toHaveValue(process.execPath)
  await page.goBack()
  await expect(page).toHaveURL(detailsUrl)

  await page.getByRole('link', { name: '添加账号' }).click()
  const account = page.getByRole('region', { name: '账号配置' })
  await account.getByLabel('账号备注', { exact: true }).fill('测试账号')
  await account.getByLabel('账号额外参数', { exact: true }).fill('["selected"]')
  await account.getByRole('button', { name: '添加账号' }).click()
  await expect(page).toHaveURL(detailsUrl)
  await expect(page.getByRole('region', { name: '账号列表' }).getByText('测试账号')).toBeVisible()

  await page.getByRole('navigation', { name: '控制台页面' }).getByRole('link', { name: '托管管理', exact: true }).click()
  const scripts = page.getByRole('region', { name: '托管列表' })
  await expect(scripts.getByRole('heading', { name: '浏览器脚本' })).toBeVisible()
  await expect(scripts.getByText('2 个账号')).toBeVisible()
  await scripts.getByRole('textbox', { name: '筛选托管' }).fill('找不到的专项')
  await expect(scripts.getByText('没有符合条件的托管。')).toBeVisible()

  await page.getByRole('navigation').getByRole('link', { name: '调度中心' }).click()
  await page.getByRole('link', { name: '新建任务' }).click()
  await page.getByRole('region', { name: '按托管运行' }).getByRole('link', { name: '浏览器脚本' }).click()
  const scope = page.getByRole('region', { name: '本次执行范围' })
  await scope.locator('.el-select').click()
  await page.getByRole('option', { name: '默认账号', exact: true }).click()
  await page.keyboard.press('Escape')
  await scope.getByRole('button', { name: '开始执行' }).click()
  await expect(page).toHaveURL(`${address}/scheduler`)
  await page.getByRole('link', { name: '运行历史' }).click()
  const history = page.getByRole('region', { name: '历史记录' })
  await expect(history.getByRole('row', { name: /浏览器脚本 · 测试账号 成功/ })).toBeVisible()
  await expect(history.getByRole('row', { name: /浏览器脚本 · 默认账号/ })).toHaveCount(0)
  // The log of the selected run is previewed beside the list; its details page is linked from the preview.
  await expect(history.getByRole('row', { name: /浏览器脚本 · 测试账号 成功/ }).getByRole('button', { name: '浏览器脚本 · 测试账号' }))
    .toHaveAttribute('aria-pressed', 'true')
  const preview = page.getByRole('region', { name: '任务日志' })
  await expect(preview).toContainText('浏览器脚本 · 测试账号')
  await expect(preview.locator('.mas-log-view')).toContainText('web-only complete selected')
  await preview.getByRole('link', { name: '查看详情' }).click()
  const timeline = page.getByRole('region', { name: '运行步骤' })
  await expect(timeline.getByRole('row', { name: /启动脚本 完成/ })).toBeVisible()
  await expect(timeline.getByRole('row', { name: /结束任务 完成/ })).toBeVisible()
})

test('manage accounts inline from the compact script accordion', async ({ page }) => {
  const call = async <T>(kind: 'actions' | 'query', id: string, input: Record<string, unknown>) => {
    const response = await page.request.post(`${address}/api/ui/v1/${kind}`, { data: { id, input } })
    const body = await response.json()
    expect(response.ok(), JSON.stringify(body)).toBeTruthy()
    return body.data as T
  }
  const firstName = '巡检托管甲组'
  const secondName = '巡检托管乙组'
  const first = await call<{ id: string }>('actions', 'scripts.create', { name: firstName, adapter: 'maa', task: 'daily' })
  const second = await call<{ id: string }>('actions', 'scripts.create', { name: secondName, command: process.execPath })
  const remark = '晨间巡检特有备注'
  const otherRemark = '晚间巡检独立备注'
  const login = 'test-private-login-92871'
  const account = await call<{ id: string }>('actions', 'accounts.create', { scriptId: first.id, name: remark, loginAccount: login })
  await call('actions', 'accounts.create', { scriptId: second.id, name: otherRemark })

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${address}/scripts`)
  const list = page.getByRole('region', { name: '托管列表' })
  const firstGroup = list.getByRole('article').filter({ has: page.getByRole('heading', { name: firstName, exact: true }) })
  const secondGroup = list.getByRole('article').filter({ has: page.getByRole('heading', { name: secondName, exact: true }) })
  const search = list.getByRole('textbox', { name: '筛选托管' })
  const expandAll = list.getByRole('button', { name: '一键展开', exact: true })
  const collapseAll = list.getByRole('button', { name: '一键收起', exact: true })
  const firstAccount = firstGroup.getByRole('listitem').filter({ hasText: remark })
  const secondAccount = secondGroup.getByRole('listitem').filter({ hasText: otherRemark })
  const firstLogo = firstGroup.locator('.script-adapter-icon img')
  await expect(firstLogo).toBeVisible()
  await expect(firstLogo).toHaveAttribute('src', /\/api\/ui\/v1\/views\/adapter-maa-icon\/[^/]+\/maa\.png$/u)
  await expect.poll(() => firstLogo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0)
  const firstIconUrl = await firstLogo.evaluate((image: HTMLImageElement) => image.src)
  await expect(secondGroup.locator('.script-adapter-icon svg')).toBeVisible()
  await expect(page.getByRole('link', { name: '新建托管', exact: true })).toBeVisible()
  await expect(search).toBeVisible()
  await expandAll.click()
  await expect(firstAccount).toBeVisible()
  await expect(secondAccount).toBeVisible()
  await expect(list).not.toContainText(login)

  await collapseAll.click()
  await expect(firstAccount).not.toBeVisible()
  await expect(secondAccount).not.toBeVisible()
  const firstBox = (await firstGroup.boundingBox())!
  const secondBox = (await secondGroup.boundingBox())!
  expect(firstBox.x).toBe(secondBox.x)
  expect(firstBox.width).toBe(secondBox.width)
  const [top, bottom] = [firstBox, secondBox].sort((left, right) => left.y - right.y)
  expect(top.y + top.height).toBeLessThanOrEqual(bottom.y)

  await firstGroup.getByRole('button', { name: `展开 ${firstName} 的账号` }).click()
  await expect(firstAccount).toBeVisible()
  await expect(secondAccount).not.toBeVisible()
  await firstGroup.getByRole('button', { name: `收起 ${firstName} 的账号` }).click()
  await search.fill(login)
  await expect(list.getByText('没有符合条件的托管。')).toBeVisible()
  await search.fill(remark)
  await expect(firstAccount).toBeVisible()
  await expect(secondGroup).toHaveCount(0)
  await expect(firstGroup.getByText('默认账号', { exact: true })).not.toBeVisible()
  await expect(firstGroup.getByRole('link', { name: '添加账号', exact: true })).toHaveAttribute('href', `/scripts/${first.id}/accounts/new`)
  await expect(firstGroup.getByRole('link', { name: '打开', exact: true })).toHaveAttribute('href', `/scripts/${first.id}`)

  const participation = firstAccount.getByRole('switch', { name: `参与调度 ${remark}`, exact: true })
  await expect(participation).toHaveAttribute('aria-checked', 'true')
  await firstAccount.locator('.el-switch').click()
  await expect(participation).toHaveAttribute('aria-checked', 'false')
  await expect.poll(async () => {
    const savedAccounts = await call<{ id: string; enabled: boolean }[]>('query', 'accounts.list', { scriptId: first.id })
    return savedAccounts.find(item => item.id === account.id)?.enabled
  }).toBe(false)

  await page.setViewportSize({ width: 390, height: 850 })
  await search.clear()
  await expandAll.click()
  await expect(firstAccount).toBeVisible()
  await expect(secondAccount).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  const editor = `/scripts/${first.id}/accounts/${account.id}/edit`
  // The whole account entry is the link to its editor.
  await firstAccount.getByRole('link', { name: `编辑 ${remark}`, exact: true }).click()
  await expect(page).toHaveURL(`${address}${editor}`)
  await expect(page.getByRole('region', { name: '账号配置' }).getByLabel('账号备注', { exact: true })).toHaveValue(remark)

  await page.goBack()
  await expect(page).toHaveURL(`${address}/scripts`)
  await expect(firstLogo).toBeVisible()
  try {
    await call('actions', 'plugins.toggle', { id: 'maa', enabled: false })
    await expect(firstLogo).toHaveCount(0)
    await expect(firstGroup.locator('.script-adapter-icon svg')).toBeVisible()
    const retiredIcon = await page.request.get(firstIconUrl)
    expect(retiredIcon.status()).toBe(404)
  } finally {
    await call('actions', 'plugins.toggle', { id: 'maa', enabled: true })
  }
})

test('a plan is created for an adapter from the plan index dialog', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${address}/plans`)
  const main = page.getByRole('main')
  // The page title is the top bar's; the page itself no longer repeats it.
  await expect(page.getByRole('heading', { level: 1, name: '计划', exact: true })).toBeVisible()
  await expect(main.getByRole('heading', { name: '计划', exact: true })).toHaveCount(0)
  // The schema form of the old task-list plans is gone: plans are created in a dialog and edited on the canvas.
  await expect(main.getByRole('link', { name: '新建计划' })).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: '新建计划' })).toHaveCount(0)
  await main.getByRole('button', { name: '新建计划' }).click()
  const dialog = page.getByRole('dialog', { name: '新建计划' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('radio', { name: /^通用脚本/u }).check()
  await dialog.getByRole('textbox', { name: '计划名称' }).fill('对话框创建的计划')
  await dialog.getByRole('button', { name: '创建并编辑' }).click()
  await expect(page).toHaveURL(new RegExp(`^${address}/plans/[\\w-]+$`, 'u'))
  await expect(main.getByRole('heading', { level: 1, name: '对话框创建的计划' })).toBeVisible()
  await expect(main.getByText(/^通用脚本 · /u)).toBeVisible()

  // Whether the script runs on a day is a radio choice in the cell editor.
  const grid = main.getByRole('table')
  await grid.getByRole('button', { name: '当天运行 · 周日：继承', exact: true }).click()
  const run = page.getByRole('dialog', { name: '当天运行' })
  // Element Plus draws its own circle over the native input, so the label is what the user clicks.
  await run.locator('label.el-radio').filter({ hasText: '不运行' }).click()
  await expect(run.getByRole('radio', { name: '不运行' })).toBeChecked()
  await run.getByRole('button', { name: '确定' }).click()
  await expect(grid.getByRole('button', { name: '当天运行 · 周日：不运行', exact: true })).toBeVisible()
  await main.getByRole('button', { name: '保存', exact: true }).click()
  await expect(main.getByText('有未保存的修改')).toHaveCount(0)
  await page.goto(`${address}/plans/new`)
  await expect(page.getByRole('textbox', { name: '任务（每行一项）' })).toHaveCount(0)
})

test('a plan canvas overrides fields per game day, saves and previews the coming days', async ({ page }) => {
  const field = '账号配置来源（可选）'
  const monday = 'D:/cfg/monday'
  const created = await page.request.post(`${address}/api/ui/v1/actions`, { data: { id: 'plans.save',
    input: { name: '浏览器任务计划', adapter: 'general', cycle: { kind: 'weekly' }, base: {}, days: {}, dates: {} } } })
  const body = await created.json()
  expect(created.ok(), JSON.stringify(body)).toBeTruthy()
  const planPath = `/plans/${body.data.id}`
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${address}/plans`)
  const main = page.getByRole('main')
  const card = main.getByRole('region', { name: '通用脚本' }).getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: '浏览器任务计划' }) })
  await expect(card).toContainText('按星期')
  await expect(card).toContainText('未绑定')
  await card.getByRole('link').click()
  await expect(page).toHaveURL(`${address}${planPath}`)
  await expect(main.getByRole('heading', { level: 1, name: '浏览器任务计划' })).toBeVisible()
  await expect(main.getByText(/^通用脚本 · 北京时间 04:00 换日 · 今天是游戏日 \d{4}-\d{2}-\d{2} 周.$/u)).toBeVisible()
  // A weekly plan has a column for every day and one per weekday, with today marked.
  const grid = main.getByRole('table')
  for (const column of ['每天', '周一', '周二', '周三', '周四', '周五', '周六', '周日']) {
    await expect(grid.getByRole('button', { name: `${field} · ${column}：继承`, exact: true })).toBeVisible()
  }
  await expect(grid.getByRole('columnheader').filter({ hasText: '今天' })).toHaveCount(1)
  // The side panel starts closed so the grid has the page.
  await expect(page.getByRole('complementary', { name: '计划设置' })).toHaveCount(0)

  await grid.getByRole('button', { name: `${field} · 周一：继承`, exact: true }).click()
  const editor = page.getByRole('dialog', { name: field })
  await expect(editor).toContainText(`${field} · 周一`)
  await editor.getByRole('textbox', { name: field }).fill(monday)
  await editor.getByRole('button', { name: '确定' }).click()
  await expect(editor).toHaveCount(0)
  await expect(grid.getByRole('button', { name: `${field} · 周一：${monday}`, exact: true })).toBeVisible()
  await grid.getByRole('button', { name: '说明 · 周一：继承', exact: true }).click()
  const note = page.getByRole('dialog', { name: '说明' })
  await note.getByRole('textbox').fill('周一换用备用配置')
  await note.getByRole('button', { name: '确定' }).click()
  await expect(grid.getByRole('button', { name: '说明 · 周一：周一换用备用配置', exact: true })).toBeVisible()
  await expect(main.getByRole('status').filter({ hasText: '有未保存的修改' })).toBeVisible()
  await main.getByRole('button', { name: '保存', exact: true }).click()
  await expect(main.getByText('有未保存的修改')).toHaveCount(0)
  await expect(main.getByRole('button', { name: '保存', exact: true })).toBeDisabled()

  // The preview resolves the saved plan for the next seven game days.
  await main.getByRole('button', { name: '计划设置' }).click()
  const sidebar = page.getByRole('complementary', { name: '计划设置' })
  await expect(sidebar.getByRole('textbox').first()).toHaveValue('浏览器任务计划')
  await sidebar.getByText('预览', { exact: true }).click()
  const days = sidebar.locator('.plan-preview > li')
  await expect(days).toHaveCount(7)
  await expect(days.filter({ hasText: '周一' })).toContainText(`${field}：${monday}`)
  await expect(days.filter({ hasText: '周三' })).toContainText('沿用托管和账号的设置')

  await page.reload()
  await expect(grid.getByRole('button', { name: `${field} · 周一：${monday}`, exact: true })).toBeVisible()
  await expect(grid.getByRole('button', { name: `${field} · 周二：继承`, exact: true })).toBeVisible()
  await main.getByRole('link', { name: '计划', exact: true }).click()
  await expect(page).toHaveURL(`${address}/plans`)
  await expect(card).toBeVisible()
})

test('configure a scheduled queue using the fields for its timing mode', async ({ page }) => {
  const action = async <T>(id: string, input: Record<string, unknown>) => {
    const response = await page.request.post(`${address}/api/ui/v1/actions`, { data: { id, input } })
    const body = await response.json()
    expect(response.ok(), JSON.stringify(body)).toBeTruthy()
    return body.data as T
  }
  await action('scripts.create', { name: '队列脚本', command: process.execPath })
  await action('plans.save', { name: '队列周计划', adapter: 'general', cycle: { kind: 'weekly' }, base: {}, days: {}, dates: {} })
  await page.goto(address)
  await page.getByRole('link', { name: '调度中心' }).click()
  await page.getByRole('link', { name: '调度队列' }).click()
  await page.getByRole('link', { name: '新建队列' }).click()
  const form = page.getByRole('region', { name: '队列配置' })
  await form.getByLabel('队列名称', { exact: true }).fill('浏览器调度队列')
  // The queue plan choice appears once the queue holds a script of an adapter with plannable fields.
  await expect(form.getByRole('group', { name: '队列计划' })).toHaveCount(0)
  await form.locator('.el-select').filter({ has: page.getByRole('combobox', { name: '第 1 项托管' }) }).click()
  await page.getByRole('option', { name: '队列脚本', exact: true }).click()
  await form.locator('.el-select').filter({ has: page.getByRole('combobox', { name: '通用脚本的队列计划' }) }).click()
  await page.getByRole('option', { name: '队列周计划', exact: true }).click()

  await expect(form.getByLabel('运行时刻（HH:MM）')).toHaveCount(0)
  await form.locator('.el-select').filter({ has: page.getByRole('combobox', { name: '触发方式' }) }).click()
  await page.getByRole('option', { name: '每周指定时段', exact: true }).click()
  await page.keyboard.press('Escape')
  await form.getByLabel('运行时刻（HH:MM）').fill('19:30')
  await expect(form.getByLabel('运行间隔（分钟）')).toHaveCount(0)
  await form.getByRole('button', { name: '保存队列' }).click()
  await expect(page).toHaveURL(`${address}/queues/manage`)
  const row = page.getByRole('region', { name: '队列列表' }).getByRole('row').filter({ hasText: '浏览器调度队列' })
  await expect(row).toContainText('每周指定时段')
  await expect(row).toContainText('19:30')

  await page.goto(`${address}/plans`)
  const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: '队列周计划' }) })
  await expect(card).toContainText('1 个队列')
})

for (const width of [390, 768]) {
  test(`navigation and layout fit a ${width}px viewport`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 })
    await page.goto(address)
    await expect(page.getByRole('heading', { name: '概览', exact: true })).toBeVisible()
    const menu = page.getByRole('button', { name: '打开导航' })
    if (await menu.isVisible()) await menu.click()
    await page.getByRole('link', { name: '调度中心' }).click()
    await expect(page.getByRole('heading', { name: '调度中心', exact: true })).toBeVisible()
    await page.getByRole('link', { name: '新建任务' }).click()
    await expect(page.getByRole('heading', { name: '新建任务', exact: true })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  })
}

test('legacy scheduler links resolve to the canonical page', async ({ page }) => {
  await page.goto(`${address}/#queues`)
  await expect(page).toHaveURL(`${address}/scheduler`)
  await expect(page.getByRole('heading', { name: '调度中心', exact: true })).toBeVisible()
})

test('disabled scripts have no broken run links', async ({ page }) => {
  const response = await page.request.post(`${address}/api/ui/v1/actions`, { data: {
    id: 'scripts.create', input: { name: '停用的测试脚本', command: process.execPath, enabled: false },
  } })
  expect(response.ok()).toBeTruthy()
  await page.goto(`${address}/scripts`)
  const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: '停用的测试脚本', exact: true }) })
  await expect(card.getByText('已停用')).toBeVisible()
  await expect(card.getByRole('link', { name: '运行', exact: true })).toHaveCount(0)
  await card.getByRole('link', { name: '打开', exact: true }).click()
  await expect(page.getByRole('heading', { name: '停用的测试脚本' })).toBeVisible()
  await expect(page.getByRole('link', { name: '新建运行', exact: true })).toHaveCount(0)
})
