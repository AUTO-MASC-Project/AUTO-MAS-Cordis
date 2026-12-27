import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, request, test } from '@playwright/test'
import { createApp } from '../server/app.ts'
import { loginAdmin, registerAdmin } from './auth.ts'

const adminToken = 'e2e-admin-token'

let app: Awaited<ReturnType<typeof createApp>>
let fixture: string
let address: string

test.beforeAll(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'mas-path-picker-browser-'))
  const host = join(fixture, 'host-project')
  await mkdir(join(host, 'bin'), { recursive: true })
  await mkdir(join(host, 'other'), { recursive: true })
  await mkdir(join(host, 'Project Ω'))
  await writeFile(join(host, 'bin', 'runner.exe'), 'main file')
  await writeFile(join(host, 'other', 'runner.exe'), 'same filename in a different location')
  const previous = process.env.MAS_WORK_ROOTS
  process.env.MAS_WORK_ROOTS = host
  try {
    app = await createApp({ dataDir: join(fixture, 'data'), token: adminToken })
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    address = `http://127.0.0.1:${bound.port}`
    const api = await request.newContext()
    try { await registerAdmin(api, address, adminToken) } finally { await api.dispose() }
  } finally {
    if (previous === undefined) delete process.env.MAS_WORK_ROOTS
    else process.env.MAS_WORK_ROOTS = previous
  }
})

test.beforeEach(async ({ page }) => { await loginAdmin(page, address) })

test.afterAll(async () => {
  await app?.close()
  if (fixture) await rm(fixture, { recursive: true, force: true })
})

test('uses only a native file chooser name and confirms an actual host path when matches are ambiguous', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showOpenFilePicker', { value: async () => [{
      name: 'runner.exe', getFile() { throw new Error('Picker must never read local contents') },
    }] })
  })
  await page.goto(`${address}/scripts/new/general`)
  const field = page.getByLabel('可执行文件', { exact: true })
  const initial = await field.inputValue()
  const hintRequest = page.waitForRequest(request => request.url().endsWith('/api/ui/v1/query') && request.postDataJSON()?.id === 'paths.find')
  await page.getByRole('button', { name: '选择可执行文件', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '选择可执行文件' })
  expect((await hintRequest).postDataJSON().input).toEqual({ name: 'runner.exe', directory: false, filters: [] })
  await expect(dialog.getByRole('button', { name: /^runner.exe/ })).toHaveCount(2)
  await expect(field).toHaveValue(initial)
  const selected = await realpath(join(fixture, 'host-project', 'other', 'runner.exe'))
  await dialog.getByTitle(selected, { exact: true }).click()
  await expect(field).toHaveValue(initial)
  await dialog.getByRole('button', { name: '使用此路径' }).click()
  await expect(field).toHaveValue(selected)
  await expect(dialog).toBeHidden()
  expect(await readdir(join(fixture, 'data'))).not.toContain('imports')
})

test('reads only a browser directory handle name and confirms the matching host directory', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showDirectoryPicker', { value: async () => ({
      name: 'Project Ω', values() { throw new Error('Picker must not enumerate local entries') },
    }) })
  })
  await page.goto(`${address}/scripts/new/general`)
  const field = page.getByLabel('工作目录', { exact: true })
  const initial = await field.inputValue()
  await page.getByRole('button', { name: '选择工作目录', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '选择工作目录' })
  const canonical = await realpath(join(fixture, 'host-project', 'Project Ω'))
  await dialog.getByTitle(canonical, { exact: true }).click()
  await expect(field).toHaveValue(initial)
  await dialog.getByRole('button', { name: '使用此路径' }).click()
  await expect(field).toHaveValue(canonical)
})

test('supports the HTML file chooser and allows host browsing when a name has no match', async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(window, 'showOpenFilePicker', { value: undefined }) })
  await page.goto(`${address}/scripts/new/general`)
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: '选择可执行文件', exact: true }).click()
  await (await chooser).setFiles({ name: 'on-this-device-only.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('untransmitted fixture') })
  const dialog = page.getByRole('dialog', { name: '选择可执行文件' })
  await expect(dialog.getByText('未找到同名路径。可以继续浏览主机目录。')).toBeVisible()
  await dialog.getByRole('button', { name: '浏览主机目录', exact: true }).click()
  await dialog.getByRole('button', { name: /^host-project/ }).click()
  await dialog.getByRole('button', { name: 'bin', exact: true }).click()
  await dialog.getByRole('button', { name: 'runner.exe', exact: true }).click()
  await dialog.getByRole('button', { name: '使用此路径' }).click()
  await expect(page.getByLabel('可执行文件', { exact: true })).toHaveValue(await realpath(join(fixture, 'host-project', 'bin', 'runner.exe')))
})
