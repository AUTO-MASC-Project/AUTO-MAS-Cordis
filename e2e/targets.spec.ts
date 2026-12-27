import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { createApp } from '../server/app.ts'

// Game profiles by platform and the target selection of script forms (docs/contracts/targets.md §2.3, §2.4).
// Every program path is the running Node executable; nothing is launched.

const token = 'targets-browser-token'
const admin = { username: 'admin', password: 'Targets-e2e-1!' }
const program = process.execPath
const programDir = dirname(process.execPath)

let dataDir: string
let app: Awaited<ReturnType<typeof createApp>>
let origin: string

const fixture = `
  export default { inject: ['mas.adapters'], apply(ctx) {
    const catalog = ctx.get('mas.adapters')
    const base = { scriptFields: [], isolation: { mode: 'arguments' }, run: async () => ({ ok: true }) }
    ctx.effect(() => {
      const removals = [
        catalog.register({ ...base, id: 'fixture-targets', title: '目标测试专项', description: '只在模拟器和桌面游戏上运行。',
          targets: { supports: [{ kind: 'emulator' }, { kind: 'pc' }] } }),
        catalog.register({ ...base, id: 'fixture-untargeted', title: '无目标测试专项', description: '不声明启动目标。' }),
      ]
      return () => removals.forEach(remove => remove())
    })
  } }
`

// Booting the host with every bundled plugin takes a while on a busy machine.
test.describe.configure({ timeout: 120_000 })

test.beforeAll(async () => {
  test.setTimeout(180_000)
  dataDir = await mkdtemp(join(tmpdir(), 'masc-targets-'))
  app = await createApp({ dataDir, token })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const bound = app.server.address()
  if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
  origin = `http://127.0.0.1:${bound.port}`
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  const registered = await fetch(`${origin}/api/auth/register`, { method: 'POST', headers, body: JSON.stringify(admin) })
  expect(registered.ok, await registered.text()).toBeTruthy()
  // One adapter declares emulator and pc targets only, the other declares none.
  await writeFile(join(dataDir, 'plugins', 'target-adapters.mjs'), fixture)
  const action = async (id: string, input: unknown) => {
    const response = await fetch(`${origin}/api/ui/v1/actions`, { method: 'POST', headers, body: JSON.stringify({ id, input }) })
    const text = await response.text()
    expect(response.ok, text).toBeTruthy()
    return JSON.parse(text).data as { id: string }
  }
  const plugin = await action('plugins.install', { name: '启动目标测试专项', source: 'target-adapters.mjs', trusted: true })
  await action('plugins.toggle', { id: plugin.id, enabled: true })
})

test.afterAll(async () => {
  await app?.close()
  if (dataDir) await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

test.beforeEach(async ({ page }) => {
  const login = await page.request.post(`${origin}/api/auth`, { data: admin })
  expect(login.ok(), await login.text()).toBeTruthy()
  await page.setViewportSize({ width: 1440, height: 900 })
})

async function call<T>(page: Page, kind: 'actions' | 'query', id: string, input: unknown = {}) {
  const response = await page.request.post(`${origin}/api/ui/v1/${kind}`, { data: { id, input } })
  const body = await response.json()
  expect(response.ok(), JSON.stringify(body)).toBeTruthy()
  return body.data as T
}

const item = (form: Locator, label: string) =>
  form.locator('.el-form-item').filter({ has: form.page().locator('.el-form-item__label').getByText(label, { exact: true }) })
const labels = (form: Locator) => form.locator('.el-form-item__label').allInnerTexts()

async function choose(form: Locator, label: string, option: string) {
  await item(form, label).locator('.el-select').click()
  await form.page().getByRole('option', { name: option, exact: true }).click()
  await expect(item(form, label).locator('.el-select')).toContainText(option)
}

// The game identity is offered for Android and directly launched PC games, not for Starward or cloud games.
const identity = '游戏与区服（可选）'
const androidFields = [identity, 'ADB 设备地址', 'ADB 可执行文件（可使用 PATH）', '安卓应用包名', '安卓启动活动（可选）']
// Running in a desktop session is offered on Windows only.
const desktop = process.platform === 'win32' ? ['在桌面分身中运行'] : []
const exeFields = [identity, '启动方式', '启动程序', '启动参数（JSON 数组）', '工作目录', '游戏进程', '等待主窗口', ...desktop]
const starwardFields = ['启动方式', '游戏及区服', '游戏安装目录（可选）', '游戏进程', '等待主窗口', ...desktop]
const cloudFields = ['云游戏服务']
const shown = (platform: string[]) => ['配置名称', '平台', ...platform, '就绪后等待（秒）', '就绪超时（秒）']

type GameRow = { id: string; name: string; platform: string; launcher?: string; target?: string }

test('the game form shows the fields of the chosen platform and saves each platform with its launcher', async ({ page }) => {
  await page.goto(`${origin}/environment/games/new`)
  const form = page.getByRole('region', { name: '新建游戏配置' })
  await expect(item(form, '平台').locator('.el-select')).toContainText('安卓')
  await expect.poll(() => labels(form)).toEqual(shown(androidFields))

  await choose(form, '平台', '桌面')
  await expect(item(form, '启动方式').locator('.el-select')).toContainText('直接启动')
  await expect.poll(() => labels(form)).toEqual(shown(exeFields))
  await choose(form, '启动方式', 'Starward')
  await expect.poll(() => labels(form)).toEqual(shown(starwardFields))
  await expect(item(form, '启动程序')).toHaveCount(0)
  await choose(form, '平台', '云游戏')
  await expect.poll(() => labels(form)).toEqual(shown(cloudFields))
  await item(form, '云游戏服务').locator('.el-select').click()
  const cloudOptions = page.locator('.field-option-popper:visible').getByRole('option')
  await expect(cloudOptions).toHaveText(['云·原神', '云·星铁', '云·绝区零'])
  await page.keyboard.press('Escape')
  await choose(form, '平台', '安卓')
  await expect.poll(() => labels(form)).toEqual(shown(androidFields))

  // The number control keeps the wait between 0 and 300 seconds.
  const settle = item(form, '就绪后等待（秒）').getByRole('spinbutton')
  await settle.fill('500')
  await settle.blur()
  await expect(settle).toHaveValue('300')
  await settle.fill('-5')
  await settle.blur()
  await expect(settle).toHaveValue('0')

  // Android
  await form.getByLabel('配置名称', { exact: true }).fill('安卓测试游戏')
  await form.getByLabel('ADB 设备地址', { exact: true }).fill('127.0.0.1:16384')
  await form.getByLabel('安卓应用包名', { exact: true }).fill('com.example.game')
  await settle.fill('12')
  await form.getByRole('button', { name: '保存配置' }).click()
  await expect(page).toHaveURL(`${origin}/environment?tab=games`)

  // Desktop, started directly
  await page.goto(`${origin}/environment/games/new`)
  await form.getByLabel('配置名称', { exact: true }).fill('桌面测试游戏')
  await choose(form, '平台', '桌面')
  await form.getByLabel('启动程序', { exact: true }).fill(program)
  await form.getByLabel('启动参数（JSON 数组）', { exact: true }).fill('["--version"]')
  await form.getByLabel('工作目录', { exact: true }).fill(programDir)
  await form.getByLabel('游戏进程', { exact: true }).fill('fixture-game.exe')
  await item(form, '等待主窗口').locator('.el-switch').click()
  await form.getByRole('button', { name: '保存配置' }).click()
  await expect(page).toHaveURL(`${origin}/environment?tab=games`)

  // Desktop through Starward
  await page.goto(`${origin}/environment/games/new`)
  await form.getByLabel('配置名称', { exact: true }).fill('Starward 测试游戏')
  await choose(form, '平台', '桌面')
  await choose(form, '启动方式', 'Starward')
  await choose(form, '游戏及区服', '崩坏：星穹铁道 · 国服')
  await form.getByLabel('游戏安装目录（可选）', { exact: true }).fill(programDir)
  await form.getByRole('button', { name: '保存配置' }).click()
  await expect(page).toHaveURL(`${origin}/environment?tab=games`)

  // Cloud
  await page.goto(`${origin}/environment/games/new`)
  await form.getByLabel('配置名称', { exact: true }).fill('云测试游戏')
  await choose(form, '平台', '云游戏')
  await choose(form, '云游戏服务', '云·星铁')
  await form.getByRole('button', { name: '保存配置' }).click()
  await expect(page).toHaveURL(`${origin}/environment?tab=games`)

  const list = page.getByRole('region', { name: '游戏配置列表' })
  const row = (name: string) => list.locator('.target-row').filter({ has: page.getByRole('heading', { name, exact: true }) })
  await expect(row('安卓测试游戏')).toContainText('安卓')
  await expect(row('安卓测试游戏')).toContainText('com.example.game')
  await expect(row('桌面测试游戏')).toContainText('桌面')
  await expect(row('桌面测试游戏')).toContainText(program)
  await expect(row('Starward 测试游戏')).toContainText('Starward')
  await expect(row('Starward 测试游戏')).toContainText('崩坏：星穹铁道 · 国服')
  await expect(row('云测试游戏')).toContainText('云游戏')
  await expect(row('云测试游戏')).toContainText('云·星铁')

  const rows = await call<GameRow[]>(page, 'query', 'games.list')
  const byName = Object.fromEntries(rows.map(entry => [entry.name, entry]))
  expect(byName['安卓测试游戏']).toMatchObject({ platform: 'android', target: '127.0.0.1:16384' })
  expect(byName['安卓测试游戏'].launcher).toBeUndefined()
  expect(byName['桌面测试游戏']).toMatchObject({ platform: 'pc', launcher: 'exe', target: program, windowExecutable: 'fixture-game.exe' })
  expect(byName['Starward 测试游戏']).toMatchObject({ platform: 'pc', launcher: 'starward', gameBiz: 'hkrpg_cn', target: '崩坏：星穹铁道 · 国服' })
  expect(byName['云测试游戏']).toMatchObject({ platform: 'cloud', service: 'cloud-starrail', target: '云·星铁' })
  expect(byName['云测试游戏'].launcher).toBeUndefined()

  // Saved values come back in the editor, including the wait and the platform fields.
  await row('安卓测试游戏').getByRole('link', { name: '编辑', exact: true }).click()
  const editor = page.getByRole('region', { name: '编辑游戏配置' })
  await expect(editor.getByLabel('安卓应用包名', { exact: true })).toHaveValue('com.example.game')
  await expect(item(editor, '就绪后等待（秒）').getByRole('spinbutton')).toHaveValue('12')
  await page.goto(`${origin}/environment?tab=games`)
  await row('桌面测试游戏').getByRole('link', { name: '编辑', exact: true }).click()
  await expect.poll(() => labels(editor)).toEqual(shown(exeFields))
  await expect(editor.getByLabel('启动程序', { exact: true })).toHaveValue(program)
  await expect(editor.getByLabel('启动参数（JSON 数组）', { exact: true })).toHaveValue('["--version"]')
  await expect(item(editor, '等待主窗口').getByRole('switch')).toBeChecked()

  // The host enforces the same bound.
  for (const settleSeconds of [301, -1]) {
    const rejected = await page.request.post(`${origin}/api/ui/v1/actions`, { data: { id: 'games.save', input: {
      name: '越界等待', platform: 'android', settleSeconds } } })
    expect(rejected.ok()).toBeFalsy()
    expect(rejected.status()).toBe(400)
    expect(await rejected.json()).toMatchObject({ field: 'settleSeconds', error: expect.stringMatching(/^就绪后等待（秒）不能[大小]于/u) })
  }
})

test('a script form offers only the platforms its adapter supports, and none without a declaration', async ({ page }) => {
  await call(page, 'actions', 'emulators.save', { name: '测试设备', kind: 'adb', address: 'emulator-5554' })
  const save = (input: Record<string, unknown>) => call<{ id: string }>(page, 'actions', 'games.save', { timeoutSeconds: 90, ...input })
  await save({ name: '可选安卓游戏', platform: 'android', address: 'emulator-5556' })
  await save({ name: '可选桌面游戏', platform: 'pc', launcher: 'exe', command: program })
  const cloud = await save({ name: '不可选云游戏', platform: 'cloud', service: 'cloud-genshin' })

  await page.goto(`${origin}/scripts/new/fixture-targets`)
  const form = page.getByRole('region', { name: '托管配置' })
  await expect(form.getByRole('button', { name: /关联设备/u })).toBeVisible()
  for (const label of ['关联模拟器', '关联游戏', '结束后关闭']) await expect(item(form, label)).toHaveCount(1)

  await item(form, '关联模拟器').locator('.el-select').click()
  await expect(page.locator('.field-option-popper:visible').getByRole('option')).toHaveText(['测试设备'])
  await page.keyboard.press('Escape')
  await item(form, '关联游戏').locator('.el-select').click()
  const games = page.locator('.field-option-popper:visible').getByRole('option')
  // Games saved by other tests share this app, so the expected list comes from every profile on a supported platform.
  const offered = (await call<GameRow[]>(page, 'query', 'games.list')).filter(game => game.platform !== 'cloud').map(game => game.name)
  expect(offered).toEqual(expect.arrayContaining(['可选安卓游戏', '可选桌面游戏']))
  await expect(games).toHaveText(offered)
  await expect(games.filter({ hasText: '不可选云游戏' })).toHaveCount(0)
  await games.filter({ hasText: '可选桌面游戏' }).click()
  await form.getByLabel('托管名称', { exact: true }).fill('目标测试托管')
  await form.getByRole('button', { name: '创建托管' }).click()
  await expect(page).toHaveURL(/\/scripts\/[\w-]+$/u)
  const scriptId = new URL(page.url()).pathname.split('/').pop()!
  await page.goto(`${origin}/scripts/${scriptId}/edit`)
  await expect(item(form, '关联游戏').locator('.el-select')).toContainText('可选桌面游戏')

  // The host rejects a platform the adapter does not declare.
  const rejected = await page.request.post(`${origin}/api/ui/v1/actions`, { data: { id: 'scripts.create', input: {
    adapter: 'fixture-targets', id: scriptId, name: '目标测试托管', gameId: cloud.id, platforms: 'android,pc' } } })
  expect(rejected.ok()).toBeFalsy()
  expect(await rejected.text()).toContain('该专项不支持云游戏目标')

  await page.goto(`${origin}/scripts/new/fixture-untargeted`)
  const plain = page.getByRole('region', { name: '托管配置' })
  await expect(plain.getByLabel('托管名称', { exact: true })).toBeVisible()
  await expect(plain.getByRole('button', { name: /关联设备/u })).toHaveCount(0)
  for (const label of ['关联模拟器', '模拟器实例', '关联游戏', '结束后关闭']) await expect(item(plain, label)).toHaveCount(0)
})
