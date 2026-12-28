import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { createApp } from '../server/app.ts'
import { listenLocally } from './auth.ts'

// Option sources (docs/contracts/options.md): a fixture adapter whose select fields read their options from files the
// test writes, so the test decides what the source returns, when it changes and when it fails.

type Option = { label: string; value: string; group?: string; description?: string; disabled?: boolean }
type Listing = { options?: Option[]; fail?: string; delay?: number }

const token = 'option-sources-browser-token'
const admin = { username: 'admin', password: 'Options-e2e-1!' }
const temp = await realpath(tmpdir())
let dataDir: string
let app: Awaited<ReturnType<typeof createApp>> | undefined
let origin: string
let stagesFile: string
let liveFile: string
// Every write gets its own modification time, so the cached source always sees the change (§2.5 watch fingerprint).
let clock = Math.floor(Date.now() / 1000)

async function list(file: string, listing: Listing) {
  await writeFile(file, JSON.stringify(listing))
  clock += 10
  await utimes(file, clock, clock)
}

function fixturePlugin() {
  const adapters = pathToFileURL(resolve('server/adapters.ts')).href
  return `
    import { readFile } from 'node:fs/promises'
    import { adapterFeature } from ${JSON.stringify(adapters)}

    const read = async file => {
      const listing = JSON.parse(await readFile(file, 'utf8'))
      if (listing.delay) await new Promise(done => setTimeout(done, listing.delay))
      if (listing.fail) throw new Error(listing.fail)
      return listing.options
    }
    const stages = ${JSON.stringify(stagesFile)}
    const live = ${JSON.stringify(liveFile)}

    export default adapterFeature({
      id: 'optfix', title: '选项源测试专项', description: '选项来自测试写入的文件。',
      isolation: { mode: 'arguments' },
      scriptFields: [
        { key: 'stage', label: '关卡', kind: 'select', source: 'optfix.stages' },
        { key: 'customStage', label: '自定义关卡', kind: 'select', source: 'optfix.stages', allowCustom: true },
        { key: 'liveStage', label: '实时关卡', kind: 'select', source: 'optfix.live' },
      ],
      optionSources: {
        'optfix.stages': { cache: { key: () => 'fixture', watch: () => [stages] }, resolve: () => read(stages) },
        'optfix.live': { cache: false, resolve: () => read(live) },
      },
      run: async () => ({ success: true }),
    }).component
  `
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ playwright }) => {
  test.setTimeout(120_000)
  dataDir = await mkdtemp(join(temp, 'masc-option-sources-'))
  stagesFile = join(dataDir, 'stages.json')
  liveFile = join(dataDir, 'live.json')
  await list(stagesFile, { options: [] })
  await list(liveFile, { options: [{ label: '实时 A', value: 'A' }] })
  app = await createApp({ dataDir, token })
  await listenLocally(app.server)
  const bound = app.server.address()
  if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
  origin = `http://127.0.0.1:${bound.port}`
  const request = await playwright.request.newContext()
  try {
    const registered = await request.post(`${origin}/api/auth/register`, { data: admin, headers: { authorization: `Bearer ${token}` } })
    expect(registered.ok(), await registered.text()).toBeTruthy()
    await writeFile(join(dataDir, 'plugins', 'optfix.mjs'), fixturePlugin())
    const plugin = await call<{ id: string }>(request, 'plugins.install', { name: '选项源测试插件', source: 'optfix.mjs', trusted: true })
    await call(request, 'plugins.toggle', { id: plugin.id, enabled: true })
  } finally { await request.dispose() }
})

test.afterAll(async () => {
  try { await app?.close() } finally {
    if (dataDir) {
      const directory = await realpath(dataDir)
      assert.equal(dirname(directory), temp)
      assert.match(basename(directory), /^masc-option-sources-/u)
      await rm(directory, { recursive: true, force: true })
    }
  }
})

async function call<T>(request: APIRequestContext, id: string, input: unknown = {}) {
  const response = await request.post(`${origin}/api/ui/v1/actions`, { data: { id, input }, headers: { authorization: `Bearer ${token}` } })
  const body = await response.json()
  expect(response.ok(), JSON.stringify(body)).toBeTruthy()
  return body.data as T
}

async function signIn(page: Page) {
  const response = await page.request.post(`${origin}/api/auth`, { data: admin })
  expect(response.ok(), await response.text()).toBeTruthy()
}

const form = (page: Page) => page.getByRole('region', { name: '托管配置' })
const field = (page: Page, label: string) => form(page).locator('.el-form-item')
  .filter({ has: page.locator('.el-form-item__label', { hasText: new RegExp(`^${label}$`, 'u') }) })
const selection = (page: Page, label: string) => field(page, label).locator('.el-select__selection')
// Each select owns its listbox, named by the combobox's aria-controls.
async function listbox(page: Page, label: string) {
  const id = await field(page, label).getByRole('combobox').getAttribute('aria-controls')
  return page.locator(`[id="${id}"]`)
}

async function open(page: Page, label: string): Promise<Locator> {
  await field(page, label).locator('.el-select__wrapper').click()
  const menu = await listbox(page, label)
  await expect(menu).toBeVisible()
  return menu
}

async function choose(page: Page, label: string, option: string) {
  const menu = await open(page, label)
  await menu.getByRole('option', { name: option, exact: true }).click()
  await expect(menu).toBeHidden()
}

async function refresh(page: Page) {
  await form(page).getByRole('button', { name: '刷新选项' }).click()
}

test('grouped and disabled options, manual refresh, custom values and the last result when the source fails', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await list(stagesFile, { options: [
    { label: '主线 1-7', value: '1-7', group: '主线关卡' },
    { label: '主线 4-4', value: '4-4', group: '主线关卡' },
    { label: '资源 CE-6', value: 'CE-6', group: '资源关卡', description: '二四六日开放', disabled: true },
    { label: '资源 LS-6', value: 'LS-6', group: '资源关卡' },
  ] })
  await signIn(page)
  await page.goto(`${origin}/scripts/new/optfix`)
  await expect(page.getByRole('heading', { name: '配置选项源测试专项' })).toBeVisible()
  await form(page).getByLabel('托管名称', { exact: true }).fill('选项源托管')

  let menu = await open(page, '关卡')
  await expect(menu.locator('.el-select-group__title')).toHaveText(['主线关卡', '资源关卡'])
  const groups = menu.locator('.el-select-group__wrap')
  await expect(groups.nth(0).getByRole('option')).toHaveText(['主线 1-7', '主线 4-4'])
  const closed = groups.nth(1).getByRole('option', { name: /资源 CE-6/u })
  await expect(closed).toHaveClass(/is-disabled/u)
  await expect(closed).toContainText('二四六日开放')
  await expect(groups.nth(1).getByRole('option', { name: '资源 LS-6' })).not.toHaveClass(/is-disabled/u)
  // A disabled option cannot be chosen: the click leaves the select empty and open.
  await closed.click({ force: true })
  await expect(selection(page, '关卡')).not.toContainText('资源 CE-6')
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()

  // The script gained a stage. A manual refresh reads it again, showing its progress while the read is slow.
  await list(stagesFile, { delay: 1500, options: [
    { label: '活动 SS-8', value: 'SS-8', group: '活动关卡' },
    { label: '主线 1-7', value: '1-7', group: '主线关卡' },
    { label: '资源 LS-6', value: 'LS-6', group: '资源关卡' },
  ] })
  await refresh(page)
  await expect(form(page).getByRole('button', { name: '正在刷新选项…' })).toBeVisible()
  await expect(form(page).getByRole('button', { name: '刷新选项' })).toBeVisible()
  menu = await open(page, '关卡')
  await expect(menu.locator('.el-select-group__title')).toHaveText(['活动关卡', '主线关卡', '资源关卡'])
  await menu.getByRole('option', { name: '活动 SS-8', exact: true }).click()
  await expect(selection(page, '关卡')).toContainText('活动 SS-8')

  // allowCustom: a value the source does not list is typed in and kept.
  menu = await open(page, '自定义关卡')
  await field(page, '自定义关卡').getByRole('combobox').fill('H12-4')
  await expect(menu.getByRole('option', { name: 'H12-4', exact: true })).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(selection(page, '自定义关卡')).toContainText('H12-4')
  await page.keyboard.press('Escape')
  await expect(field(page, '自定义关卡').locator('.field-option-hint')).toHaveCount(0)

  await form(page).getByRole('button', { name: '创建托管' }).click()
  await expect(page.getByRole('heading', { name: '选项源托管', exact: true })).toBeVisible()
  const detail = page.url()
  expect(detail).toMatch(/\/scripts\/[\w-]+$/u)

  await page.goto(`${detail}/edit`)
  await expect(selection(page, '关卡')).toContainText('活动 SS-8')
  await expect(selection(page, '自定义关卡')).toContainText('H12-4')
  await expect(field(page, '关卡').locator('.field-option-hint')).toHaveCount(0)

  // The script's data can no longer be read: the field keeps the last result and says when it was read.
  await list(stagesFile, { fail: '找不到关卡数据文件' })
  await refresh(page)
  await expect(field(page, '关卡').locator('.field-option-hint'))
    .toHaveText(/^选项可能不是最新：找不到关卡数据文件（\d{4}\/\d{1,2}\/\d{1,2} \d{1,2}:\d{2}:\d{2} 读取）$/u)
  await expect(selection(page, '关卡')).toContainText('活动 SS-8')
  menu = await open(page, '关卡')
  await expect(menu.getByRole('option')).toHaveText(['活动 SS-8', '主线 1-7', '资源 LS-6'])
  await page.keyboard.press('Escape')
})

test('a saved value that is no longer offered is kept; a newly chosen one that disappears must be chosen again', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await list(stagesFile, { options: [{ label: 'Alpha', value: 'alpha' }, { label: 'Beta', value: 'beta' }, { label: 'Gamma', value: 'gamma' }] })
  const script = await call<{ id: string }>(page.request, 'scripts.create', { name: '存量值托管', adapter: 'optfix', stage: 'beta' })
  // A script update removed the saved stage.
  await list(stagesFile, { options: [{ label: 'Alpha', value: 'alpha' }, { label: 'Gamma', value: 'gamma' }] })
  await signIn(page)
  await page.goto(`${origin}/scripts/${script.id}/edit`)
  await expect(selection(page, '关卡')).toContainText('beta（当前选项中没有）')
  await expect(field(page, '关卡').locator('.field-option-hint')).toHaveText('已保存的「beta」不在当前选项中，保存时会保留。')

  await form(page).getByRole('button', { name: '保存配置' }).click()
  await expect(page).toHaveURL(`${origin}/scripts/${script.id}`)
  await page.goto(`${origin}/scripts/${script.id}/edit`)
  await expect(selection(page, '关卡')).toContainText('beta（当前选项中没有）')
  await expect(field(page, '关卡').locator('.field-option-hint')).toHaveText('已保存的「beta」不在当前选项中，保存时会保留。')

  // A value chosen now is not protected: once the source drops it, it has to be chosen again and saving is refused.
  await choose(page, '关卡', 'Alpha')
  await expect(field(page, '关卡').locator('.field-option-hint')).toHaveCount(0)
  await list(stagesFile, { options: [{ label: 'Gamma', value: 'gamma' }] })
  await refresh(page)
  await expect(field(page, '关卡').locator('.field-option-hint')).toHaveText('「alpha」不在当前选项中，请重新选择。')
  await expect(selection(page, '关卡')).toContainText('alpha（当前选项中没有）')
  await form(page).getByRole('button', { name: '保存配置' }).click()
  await expect(field(page, '关卡').locator('.el-form-item__error')).toHaveText('关卡的选项无效：alpha')
  await expect(page).toHaveURL(`${origin}/scripts/${script.id}/edit`)
  await page.goto(`${origin}/scripts/${script.id}/edit`)
  await expect(selection(page, '关卡')).toContainText('beta（当前选项中没有）')
})

test('saving a new value fails while a source without a cache cannot be read', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await list(stagesFile, { options: [{ label: 'Alpha', value: 'alpha' }] })
  await list(liveFile, { options: [{ label: '实时 A', value: 'A' }, { label: '实时 B', value: 'B' }] })
  await signIn(page)
  await page.goto(`${origin}/scripts/new/optfix`)
  await form(page).getByLabel('托管名称', { exact: true }).fill('实时选项托管')
  await choose(page, '实时关卡', '实时 B')
  await expect(selection(page, '实时关卡')).toContainText('实时 B')

  await list(liveFile, { fail: '实时服务离线' })
  await form(page).getByRole('button', { name: '创建托管' }).click()
  await expect(field(page, '实时关卡').locator('.el-form-item__error'))
    .toHaveText('暂时无法读取实时关卡的选项（实时服务离线），请刷新选项后重试')
  await expect(page).toHaveURL(`${origin}/scripts/new/optfix`)
  // A refresh shows that nothing can be read, since such a source keeps no last result.
  await refresh(page)
  await expect(field(page, '实时关卡').locator('.field-option-hint')).toHaveText('无法读取选项：实时服务离线')
})
