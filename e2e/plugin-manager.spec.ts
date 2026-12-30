import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from '@playwright/test'
import { createApp } from '../server/app.ts'
import { adminPassword, adminUsername, registerAdmin, startApp, listenLocally } from './auth.ts'

const adminToken = 'e2e-admin-token'

test('find a plugin and save its conditional configuration in the MASC console', async ({ page }) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'masc-plugin-browser-'))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    app = await createApp({ dataDir, token: adminToken })
    await listenLocally(app.server)
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    const address = `http://127.0.0.1:${bound.port}`
    await registerAdmin(page, address, adminToken)

    const require = createRequire(import.meta.url)
    const schema = pathToFileURL(require.resolve('schemastery')).href
    await writeFile(join(dataDir, 'plugins', 'sample-config.mjs'), `
      import Schema from ${JSON.stringify(schema)}
      export const Config = Schema.intersect([
        Schema.object({
          shared: Schema.string().default('base'),
          payload: Schema.any().default({ ready: true }),
          rows: Schema.array(Schema.object({ value: Schema.string() }).default({ value: 'row' })).role('table'),
          mode: Schema.union(['simple', 'advanced']).default('simple').role('radio'),
        }),
        Schema.union([
          Schema.object({ mode: Schema.const('simple') }),
          Schema.object({ mode: Schema.const('advanced').required(), extra: Schema.string().default('detail') }),
        ]),
      ])
      export const inject = ['mas.ui']
      export const provide = ['sample.service']
      export const want = ['sample.optional']
      export function apply(ctx) { ctx.provide('sample.service', {}) }
    `)
    const installed = await page.request.post(`${address}/api/ui/v1/actions`, { data: {
      id: 'plugins.install', input: { name: '配置示例', source: 'sample-config.mjs', trusted: true },
    } })
    expect(installed.ok()).toBeTruthy()

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${address}/plugins`)
    // The rail starts collapsed, which leaves only the avatar of the brand; pinning it shows the name as well.
    const brand = page.getByRole('link', { name: 'MASuzuran 首页' })
    await expect(brand.locator('img')).toHaveAttribute('src', '/masc-avatar.jpg')

    await page.getByRole('button', { name: '固定侧栏' }).click()
    await page.reload()
    await expect(page.getByRole('button', { name: '收起侧栏' })).toBeVisible()
    await expect(brand.getByText('MASuzuran', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '收起侧栏' }).click()
    await page.reload()
    await expect(page.getByRole('button', { name: '固定侧栏' })).toBeAttached()
    await expect(page.getByRole('navigation').getByRole('link', { name: '插件管理' })).toHaveAttribute('title', '插件管理')

    const search = page.getByRole('textbox', { name: '搜索插件' })
    await search.fill('@auto-mas/auto-mas-plugin-adapter-maa')
    await expect(page.getByRole('button', { name: '明日方舟 · MAA，查看详情' })).toBeVisible()
    await search.fill('')
    const plugin = page.getByRole('button', { name: '配置示例，查看详情' })
    const group = page.getByRole('button', { name: /^外部插件/ })
    await expect(plugin).toBeVisible()
    await group.click()
    await expect(plugin).toBeHidden()
    await group.click()
    await plugin.click()
    await page.getByRole('button', { name: '读取配置声明' }).click()
    // Once its declaration is read, an optional dependency is listed even while the plugin is disabled.
    const optional = page.locator('dt', { hasText: '可选依赖' }).locator('xpath=..')
    await expect(optional.getByText('sample.optional', { exact: true })).toBeVisible()

    const editor = page.locator('.settings-plugin-config')
    const shared = editor.getByRole('textbox', { name: 'shared' })
    const extra = editor.getByRole('textbox', { name: 'extra' })
    const payload = editor.getByRole('textbox', { name: 'payload' })
    const save = page.getByRole('button', { name: '保存配置' })
    await expect(shared).toHaveValue('base')
    await shared.fill('changed')
    await expect(extra).toBeHidden()
    await editor.getByRole('radio', { name: 'advanced' }).check()
    await expect(extra).toHaveValue('detail')
    await extra.fill('custom')
    await editor.getByRole('button', { name: '添加行' }).click()
    const table = editor.getByRole('table')
    await expect(table.getByRole('textbox')).toHaveValue('row')
    await table.getByRole('textbox').fill('edited row')
    await payload.fill('{"broken"')
    await expect(editor.getByText('请输入有效的 JSON')).toBeVisible()
    await expect(save).toBeDisabled()

    await payload.fill('{"ready":true}')
    await save.click()
    await expect(page.getByText('插件配置已保存', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '启用插件' }).click()
    await expect(page.getByRole('button', { name: '停用插件' })).toBeVisible()
    await expect(page.getByText('提供服务', { exact: true })).toBeVisible()
    await expect(page.getByText('sample.service', { exact: true })).toBeVisible()
    await expect(page.getByText('mas.ui', { exact: true })).toBeVisible()
    // A missing optional dependency does not keep the plugin from running.
    await expect(optional.getByText('sample.optional', { exact: true })).toBeVisible()

    // Once enabled its settings are on a page of their own.
    await page.getByRole('button', { name: '打开设置' }).click()
    await expect(page.getByRole('tab', { name: '配置示例' })).toHaveAttribute('aria-selected', 'true')
    await page.reload()
    await expect(shared).toHaveValue('changed')
    await expect(extra).toHaveValue('custom')
    await expect(table.getByRole('textbox')).toHaveValue('edited row')
  } finally {
    await app?.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('signing out locks every open console tab until the admin logs in again', async ({ page }) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'masc-auth-browser-'))
  const app = await createApp({ dataDir, token: adminToken })
  try {
    await listenLocally(app.server)
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    const address = `http://127.0.0.1:${bound.port}`
    // Registering the first admin signs the browser in; every tab of the context shares that session.
    await registerAdmin(page, address, adminToken)
    const other = await page.context().newPage()
    await other.goto(`${address}/scheduler`)
    await expect(other.getByRole('status', { name: '服务已连接' })).toBeVisible()
    await page.goto(`${address}/settings?tab=plugin-auth`)
    await expect(page.getByRole('status', { name: '服务已连接' })).toBeVisible()
    await expect(page.getByRole('navigation', { name: '控制台页面' })).toBeVisible()

    await page.getByRole('button', { name: '登出', exact: true }).click()
    await expect(page).toHaveURL(/\/login\?next=/)
    await expect(other).toHaveURL(/\/login\?next=/)
    await expect(page.getByRole('navigation', { name: '控制台页面' })).toHaveCount(0)
    await expect(other.getByRole('navigation', { name: '控制台页面' })).toHaveCount(0)
    const locked = await page.request.get(`${address}/api/ui/v1/pages`)
    expect(locked.status()).toBe(401)

    await page.getByRole('textbox', { name: '账号' }).fill(adminUsername)
    await page.getByLabel('密码', { exact: true }).fill('wrong-password')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByRole('alert').filter({ hasText: '凭据无效' })).toBeVisible()
    await expect(page.getByRole('navigation', { name: '控制台页面' })).toHaveCount(0)
    await page.getByLabel('密码', { exact: true }).fill(adminPassword)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page).toHaveURL(`${address}/settings?tab=plugin-auth`)
    await expect(page.getByRole('navigation', { name: '控制台页面' })).toBeVisible()
    // The other tab shares the new session, so reopening it goes back to where it was.
    await other.reload()
    await expect(other).toHaveURL(`${address}/scheduler`)
    await expect(other.getByRole('navigation', { name: '控制台页面' })).toBeVisible()
    await other.close()
  } finally {
    await app.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('a plugin that failed to start shows the redacted reason until it starts again', async ({ page }) => {
  const flag = 'masc-e2e-plugin-failure'
  const app = await startApp({ page })
  try {
    // 后端和测试在同一个进程里，插件按这个标志决定启动时是否出错。
    ;(globalThis as Record<string, unknown>)[flag] = true
    await writeFile(join(app.dataDir, 'plugins', 'failing-notice.mjs'), `export function apply() {
      if (globalThis[${JSON.stringify(flag)}]) throw new Error('连接 https://alice:private-url@example.com/api 失败 token=private-token 已过期')
    }`)
    const plugin = await app.action<{ id: string }>('plugins.install', { name: '上次出错示例', source: 'failing-notice.mjs', trusted: true })
    // 启用时启动失败，返回给页面的只有结论，不带插件抛出的原文。
    const refused = await app.action('plugins.toggle', { id: plugin.id, enabled: true }).then(() => '', (error: Error) => error.message)
    expect(refused).toContain('插件启动失败')
    expect(refused).not.toMatch(/private-url|private-token|alice/u)

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${app.address}/plugins?plugin=${encodeURIComponent(plugin.id)}`)
    const failure = page.locator('.plugin-failure')
    await expect(failure).toContainText('上次载入出错')
    await expect(failure).toContainText('连接 https://******@example.com/api 失败 token=****** 已过期')
    await expect(page.locator('body')).not.toContainText(/private-url|private-token|alice/u)

    // 启用失败的插件保持停用，原因留着；外部原因排除后再启用，提示随之消失。
    // 停用的插件没有可重载的实例，菜单里不给「重新加载」。
    delete (globalThis as Record<string, unknown>)[flag]
    await page.getByRole('button', { name: 'Close this dialog' }).or(page.locator('.el-dialog__headerbtn')).first().click()
    const row = page.locator('.plugin-row', { hasText: '上次出错示例' })
    const enable = page.getByRole('switch', { name: '启用上次出错示例' })
    const menu = page.getByRole('menu', { name: '插件操作' })
    await row.click({ button: 'right' })
    await expect(menu.getByRole('menuitem', { name: '重命名' })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: '重新加载' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await row.locator('.el-switch').click()
    await expect(enable).toBeChecked()
    await expect(page.locator('.el-message', { hasText: '插件已启用' })).toBeVisible()
    await expect(failure).toHaveCount(0)
    await row.click({ button: 'right' })
    await expect(menu.getByRole('menuitem', { name: '重新加载' })).toBeVisible()
    await page.keyboard.press('Escape')
    expect((await app.query<{ status: string; error?: string }>('plugins.detail', { id: plugin.id })).error).toBeUndefined()
  } finally {
    delete (globalThis as Record<string, unknown>)[flag]
    await app.close()
  }
})
