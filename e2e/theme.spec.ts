import assert from 'node:assert/strict'
import { once } from 'node:events'
import { copyFile, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { expect, request, test, type Locator, type Page } from '@playwright/test'
import { createApp } from '../server/app.ts'
import { adminPassword, adminUsername, registerAdmin } from './auth.ts'
import type { ThemeSnapshot } from '../server/theme.ts'

async function start(token = 'e2e-admin-token') {
  const temp = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temp, 'mas-theme-browser-'))
  const app = await createApp({ dataDir, token })
  const close = async () => {
    await app.close()
    const path = await realpath(dataDir)
    assert.equal(dirname(path), temp)
    assert.match(basename(path), /^mas-theme-browser-/u)
    await rm(path, { recursive: true, force: true })
  }
  try {
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    return { origin: `http://127.0.0.1:${bound.port}`, dataDir, token, close }
  } catch (error) {
    await close()
    throw error
  }
}

async function action<T>(page: Page, origin: string, id: string, input: unknown, token?: string) {
  const response = await page.request.post(`${origin}/api/ui/v1/actions`, { data: { id, input },
    headers: token ? { authorization: `Bearer ${token}` } : undefined })
  const result = await response.json()
  expect(response.ok(), JSON.stringify(result)).toBeTruthy()
  return result.data as T
}

async function choose(page: Page, form: Locator, label: string, text: string) {
  const field = form.locator('.el-form-item').filter({ has: page.getByText(label, { exact: true }) })
  await field.locator('.el-select').click()
  await page.getByRole('option', { name: text, exact: true }).click()
}

// The run target and its scope share one picker; a single script is ticked under "按托管与账号".
async function chooseScript(page: Page, name: string) {
  await page.getByRole('region', { name: '调度工作台' }).getByRole('button', { name: /运行目标/u }).click()
  const dialog = page.getByRole('dialog', { name: '选择运行目标' })
  await dialog.getByRole('button', { name: '按托管与账号', exact: true }).click()
  await dialog.locator('.scope-script').filter({ hasText: name }).getByRole('checkbox').check()
  await dialog.getByRole('button', { name: '应用选择' }).click()
  await expect(dialog).toBeHidden()
}

const primary = (page: Page) => page.locator('html').evaluate(root => getComputedStyle(root).getPropertyValue('--mas-primary').trim())
const backdrop = (card: Locator) => card.evaluate(node => getComputedStyle(node, '::before').backdropFilter)

test('铃兰黄 is discoverable and applies its wallpaper and three card layers', async ({ page }) => {
  const { origin, token, close } = await start()
  try {
    await registerAdmin(page, origin, token)
    await page.goto(`${origin}/plugins`)
    await page.getByRole('textbox', { name: '搜索插件' }).fill('铃兰黄')
    await expect(page.getByRole('button', { name: /^theme\s/u })).toBeVisible()
    await page.getByRole('button', { name: /theme-suzuran.*铃兰黄/u }).click()
    await expect(page.getByRole('heading', { name: 'theme-suzuran', exact: true })).toBeVisible()
    await expect(page.getByText('mas.theme', { exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: '打开功能页' })).toHaveAttribute('href', '/settings')

    await action(page, origin, 'scripts.create', { name: '虚化层级验证', command: process.execPath })
    const snapshot = await action<ThemeSnapshot>(page, origin, 'theme.appearance.save', { themeId: 'suzuran', mode: 'light' })
    const wallpaper = snapshot.themes.find(theme => theme.id === 'suzuran')!.assets['background.workspace']
    const wallpaperResponse = page.waitForResponse(origin + wallpaper)
    await page.goto(`${origin}/scheduler`)
    const response = await wallpaperResponse
    expect(response.ok()).toBeTruthy()
    expect(response.headers()['content-type']).toBe('image/webp')
    await expect(page.locator('.main-shell')).toHaveCSS('background-image', /\/themes\/suzuran\/.*workspace\.webp/u)
    await chooseScript(page, '虚化层级验证')
    const panel = page.locator('.tasks-panel')
    const card = page.locator('.workbench-toolbar')
    const inset = page.locator('.task-group').first()
    await expect.poll(() => backdrop(panel)).toBe('blur(14px)')
    await expect.poll(() => backdrop(card)).toBe('blur(9px)')
    await expect.poll(() => backdrop(inset)).toBe('blur(5px)')
    await expect.poll(() => card.evaluate(node => getComputedStyle(node, '::before').backgroundColor)).toMatch(/0\.82\)$/u)

    await action(page, origin, 'theme.appearance.save', { themeId: 'default', mode: 'light' })
    await expect(page.locator('.main-shell')).not.toHaveCSS('background-image', /workspace\.webp/u)
    for (const element of [panel, card, inset]) await expect.poll(() => backdrop(element)).toBe('none')
  } finally { await close() }
})

test('preview stays in one tab and saving a theme updates a running workbench', async ({ page, context }) => {
  const { origin, token, close } = await start()
  try {
    await registerAdmin(page, origin, token)
    const settings = await context.newPage()
    await action(page, origin, 'scripts.create', {
      name: '主题切换验证', command: process.execPath,
      args: JSON.stringify(['-e', 'console.log("theme test task is running"); setInterval(() => {}, 1000)']),
    })
    await page.goto(`${origin}/scheduler`)
    const workbench = page.getByRole('region', { name: '调度工作台' })
    await chooseScript(page, '主题切换验证')
    await workbench.getByRole('button', { name: '开始执行' }).click()
    await expect(workbench.getByLabel('任务日志', { exact: true })).toContainText('theme test task is running')
    const before = await primary(page)
    await workbench.evaluate(node => node.setAttribute('data-test-live-instance', 'same'))

    await settings.goto(`${origin}/settings`)
    const tabs = settings.getByRole('tablist', { name: '设置分类' })
    await expect(tabs.getByRole('tab', { name: '外观与语言' })).toHaveAttribute('aria-selected', 'true')
    const form = settings.getByRole('region', { name: '主题与显示模式' })
    await choose(settings, form, '主题', '铃兰黄')
    await choose(settings, form, '显示模式', '深色')
    await form.getByRole('button', { name: '预览', exact: true }).click()
    await expect.poll(() => primary(settings)).toBe('#f0cd73')
    await expect(settings.locator('html')).toHaveAttribute('data-mas-mode', 'dark')
    expect(await primary(page)).toEqual(before)
    await form.getByRole('button', { name: '取消预览' }).click()
    await expect.poll(() => primary(settings)).toBe(before)

    await choose(settings, form, '主题', '铃兰黄')
    await form.getByRole('button', { name: '预览', exact: true }).click()
    await expect.poll(() => primary(settings)).toBe('#8a610b')
    await tabs.getByRole('tab', { name: '通知', exact: true }).click()
    await expect(settings).toHaveURL(`${origin}/settings?tab=notifications`)
    await expect.poll(() => primary(settings)).toBe(before)
    await tabs.getByRole('tab', { name: '外观与语言' }).click()
    await expect(settings).toHaveURL(`${origin}/settings?tab=appearance`)

    await choose(settings, form, '主题', '铃兰黄')
    await choose(settings, form, '显示模式', '深色')
    await form.getByRole('button', { name: '保存外观' }).click()
    await expect.poll(() => primary(page)).toBe('#f0cd73')
    await expect(workbench).toHaveAttribute('data-test-live-instance', 'same')
    await expect(workbench.getByRole('button', { name: '停止执行' })).toBeVisible()
    await expect(workbench.getByLabel('任务日志', { exact: true })).toContainText('theme test task is running')
    const navigation = page.getByRole('navigation', { name: '控制台页面' })
    await expect(navigation.locator('img.nav-icon')).toHaveCount(0)
    const icon = navigation.getByRole('link', { name: '调度中心', exact: true }).locator('svg.nav-icon')
    await expect(icon).toBeVisible()
    await expect(page.locator('link[rel=icon]')).toHaveAttribute('href', /\/themes\/suzuran\/.*favicon\.png/u)
    await page.getByRole('button', { name: '固定侧栏' }).click()
    await expect(icon).toBeVisible()

    await settings.reload()
    await expect.poll(() => primary(settings)).toBe('#f0cd73')
    await choose(settings, form, '显示模式', '跟随系统')
    await settings.emulateMedia({ colorScheme: 'light' })
    await form.getByRole('button', { name: '保存外观' }).click()
    await expect.poll(() => primary(settings)).toBe('#8a610b')
    await settings.emulateMedia({ colorScheme: 'dark' })
    await expect.poll(() => primary(settings)).toBe('#f0cd73')

    await page.setViewportSize({ width: 390, height: 850 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    await action(page, origin, 'plugins.toggle', { id: 'theme-suzuran', enabled: false })
    await expect.poll(() => primary(settings)).not.toBe('#f0cd73')
    await expect(page.locator('link[rel=icon]')).toHaveAttribute('href', /masc-avatar\.jpg$/u)
    await workbench.getByRole('button', { name: '停止执行' }).click()
    await expect(workbench.getByRole('button', { name: '开始执行' })).toBeEnabled()
  } finally { await close() }
})

test('protect themed assets, use built-in branding on login and fall back on image errors', async ({ page }) => {
  const token = 'test-theme-access-token'
  const { origin, close } = await start(token)
  try {
    const api = await request.newContext()
    try { await registerAdmin(api, origin, token) } finally { await api.dispose() }
    const config = await action<ThemeSnapshot>(page, origin, 'theme.appearance.save', { themeId: 'suzuran', mode: 'dark' }, token)
    const assets = config.themes.find(theme => theme.id === 'suzuran')!.assets
    const path = assets['brand.avatar']
    expect((await page.request.get(origin + path)).status()).toBe(401)
    await page.goto(`${origin}/scheduler`)
    await expect(page.getByRole('heading', { name: '登录控制台' })).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('data-mas-mode', 'light')
    await expect(page.locator('link[rel=icon]')).toHaveAttribute('href', /masc-avatar\.jpg$/u)
    await page.route(origin + path, route => route.abort())
    await page.getByRole('textbox', { name: '账号' }).fill(adminUsername)
    await page.getByLabel('密码', { exact: true }).fill(adminPassword)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect.poll(() => primary(page)).toBe('#f0cd73')
    await expect(page.locator('.brand img')).toHaveAttribute('src', '/masc-avatar.jpg')
    const image = await page.request.get(origin + path)
    expect(image.ok()).toBeTruthy()
    expect(image.headers()['content-type']).toBe('image/jpeg')
    expect((await page.request.get(origin + path.replace('avatar.jpg', 'theme.json'))).status()).toBe(404)
    await page.getByRole('button', { name: '登出', exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-mas-mode', 'light')
    await expect(page.locator('link[rel=icon]')).toHaveAttribute('href', /masc-avatar\.jpg$/u)
  } finally { await close() }
})

test('a third-party theme can override a detail icon and use a light primary color', async ({ page }) => {
  // Boots a full app, installs a plugin and loads two plugin pages, which outlasts the default timeout on a busy machine.
  test.setTimeout(120_000)
  const token = 'test-theme-detail-token'
  const { origin, dataDir, close } = await start(token)
  try {
    // A fresh data directory waits for its first administrator; registering also signs the page's context in.
    const registered = await page.request.post(`${origin}/api/auth/register`, {
      data: { username: 'admin', password: 'Theme-e2e-1!' }, headers: { authorization: `Bearer ${token}` } })
    expect(registered.ok(), await registered.text()).toBeTruthy()
    const plugins = join(dataDir, 'plugins')
    await copyFile(new URL('../server/themes/suzuran/plans.png', import.meta.url), join(plugins, 'plan-editor.png'))
    // The plan editor is only routed for a plan of an enabled adapter with plannable fields, so the plugin brings one.
    await writeFile(join(plugins, 'theme-test.mjs'), `
      import { fileURLToPath } from 'node:url'
      export default { inject: ['mas.theme', 'mas.adapters'], apply(ctx) {
        ctx.get('mas.theme').register(ctx, {
          schemaVersion: 1, id: 'test-theme', label: '自定义测试主题',
          palettes: { light: { primary: '#ffff00' } },
          assets: { 'nav.home': 'plan-editor.png', 'page.plan-editor': 'plan-editor.png' },
        }, { root: fileURLToPath(new URL('.', import.meta.url)) })
        ctx.effect(() => ctx.get('mas.adapters').register({
          id: 'theme-test-game', title: '主题测试专项', description: '只为计划编辑器提供可计划的字段',
          scriptFields: [{ key: 'stage', label: '关卡', kind: 'text', plannable: true }],
          run: async () => {}, isolation: { mode: 'arguments' },
        }))
      } }
    `)
    const plugin = await action<{ id: string }>(page, origin, 'plugins.install', {
      name: '自定义测试主题', source: 'theme-test.mjs', trusted: true,
    })
    await action(page, origin, 'plugins.toggle', { id: plugin.id, enabled: true })
    await action(page, origin, 'theme.appearance.save', { themeId: 'test-theme', mode: 'light' })
    const plan = await action<{ id: string }>(page, origin, 'plans.save', { name: '主题图标计划', adapter: 'theme-test-game' })

    await page.goto(`${origin}/plans`)
    const create = page.getByRole('button', { name: '新建计划' })
    await expect(create).toBeVisible({ timeout: 20_000 })
    // A light primary color gets dark text on primary buttons.
    await expect(create).toHaveCSS('color', 'rgb(0, 0, 0)')
    await expect(page.locator('.page-icon img')).toHaveCount(0)
    await page.getByRole('link', { name: /主题图标计划/u }).click()
    await expect(page).toHaveURL(`${origin}/plans/${plan.id}`, { timeout: 20_000 })
    await expect(page.locator('.plan-toolbar').getByRole('heading', { name: '主题图标计划', exact: true })).toBeVisible({ timeout: 20_000 })
    await expect(page.locator('.page-icon img')).toHaveAttribute('src', /\/themes\/test-theme\/.*plan-editor\.png/u)
    await expect.poll(() => page.locator('.page-icon img').evaluate(node => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    const navigation = page.getByRole('navigation', { name: '控制台页面' })
    await expect(navigation.getByRole('link', { name: '概览', exact: true }).locator('img.nav-icon'))
      .toHaveAttribute('src', /\/themes\/test-theme\/.*plan-editor\.png/u)
    await expect(navigation.getByRole('link', { name: '调度中心', exact: true }).locator('svg.nav-icon')).toBeVisible()
  } finally { await close() }
})
