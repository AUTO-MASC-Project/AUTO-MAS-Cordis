import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { expect, test, type Locator } from '@playwright/test'
import { block, blockIds, place } from './blocks.ts'
import { createApp } from '../server/app.ts'

const token = 'workflow-browser-token'
/** The visible lines of a log viewer, found by its label. Monaco draws only the lines in view, which is enough for short output. */
const viewer = (scope: Locator, label: string) => scope.locator('.mas-log-view')
  .filter({ has: scope.page().getByRole('toolbar', { name: `${label}工具栏`, exact: true }) }).locator('.view-lines')

test('builds two threads and a loop in the workflow workspace, runs them and shows steps and variables', async ({ page }) => {
  const temp = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temp, 'masc-workflow-browser-'))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    app = await createApp({ dataDir, token })
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    const origin = `http://127.0.0.1:${bound.port}`
    const registered = await page.request.post(`${origin}/api/auth/register`, {
      data: { username: 'admin', password: 'Workflow-e2e-1!' }, headers: { authorization: `Bearer ${token}` } })
    expect(registered.ok(), await registered.text()).toBeTruthy()
    const request = async <T>(kind: 'actions' | 'query', id: string, input: unknown = {}) => {
      const response = await page.request.post(`${origin}/api/ui/v1/${kind}`, { data: { id, input } })
      const body = await response.json()
      expect(response.ok(), JSON.stringify(body)).toBeTruthy()
      return body.data as T
    }
    const modulePath = join(dataDir, 'producer.mjs')
    await writeFile(modulePath, 'export default ({ log }) => { log("produced"); return { total: 42 } }')
    await request('actions', 'scripts.create', { name: '生成测试数据', adapter: 'node-module', modulePath })
    // Nothing listens on this port: the send is attempted through the chosen channel and fails.
    await request('actions', 'plugins.save', { id: 'notification-smtp', config: { host: '127.0.0.1', port: 2525, security: 'tls', username: '', password: '',
      from: 'from@example.com', to: ['to@example.com'] } })
    await request('actions', 'plugins.toggle', { id: 'notification-smtp', enabled: true })

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${origin}/scheduler`)
    // The side navigation leads to the workflow plugin's own page.
    await page.locator('a.nav-link').and(page.getByRole('link', { name: '工作流', exact: true })).click()
    await expect(page).toHaveURL(/\/workflows$/u)
    await page.getByRole('region', { name: '工作流列表' }).getByRole('link', { name: '新建工作流' }).first().click()
    await expect(page).toHaveURL(/\/workflows\/edit\/new$/u)
    const canvas = page.getByRole('region', { name: '工作流工作区' })
    await expect(canvas.getByText('1 个线程 · 1 个积木')).toBeVisible()
    await page.getByLabel('工作流名称').fill('浏览器工作流')

    // The side panels start closed, so the canvas has the page.
    await expect(page.getByRole('region', { name: '变量' })).toHaveCount(0)
    await page.getByRole('button', { name: '变量', exact: true }).click()
    const variables = page.getByRole('region', { name: '变量' })
    await variables.getByLabel('新变量名称').fill('结果')
    await variables.getByLabel('新变量类型').selectOption('json')
    await variables.getByRole('button', { name: '新建变量' }).click()
    await expect(variables.getByLabel('结果 的初值')).toHaveValue('null')

    // Thread one: a loop that logs three times.
    const [first] = await blockIds(page)
    const loop = await place(page, '流程', '重复', { below: first })
    await place(page, '数据', '写日志', { inside: loop })
    // Thread two: run a hosted script, and when its result says it succeeded, notify through a chosen channel.
    const origin2 = (await (await block(page, first)).boundingBox())!
    const second = await place(page, '开始', '当手动启动', { x: origin2.x - 250, y: origin2.y - 220 })
    const script = await place(page, '托管与节点', '运行托管', { below: second })
    await (await block(page, script)).getByText('不保存').click()
    await page.locator('.blocklyDropDownDiv').getByText('结果', { exact: true }).click()
    const branch = await place(page, '流程', '如果', { below: script })
    const verdict = await place(page, '托管与节点', '运行结果', { socket: branch })
    // The block picks the JSON variable by itself. A dropdown's text carries its arrow, so only the start is matched.
    await expect((await block(page, verdict)).getByText(/^结果/u)).toBeVisible()
    await expect((await block(page, verdict)).getByText('是否成功')).toBeVisible()
    const notify = await place(page, '通知', '发送通知', { inside: branch })
    // The first channel takes no recipient. Choosing one that does brings up its own field.
    await expect((await block(page, notify)).getByText('收件邮箱')).toHaveCount(0)
    await (await block(page, notify)).getByText(/^Webhook.通知/u).click()
    await page.locator('.blocklyDropDownDiv').getByText(/^SMTP.邮件通知$/u).click()
    await expect((await block(page, notify)).getByText('收件邮箱')).toBeVisible()
    await (await block(page, notify)).locator('> g.blocklyTextInputField').first().click()
    await page.locator('.blocklyHtmlInput').fill('someone@example.com')
    await page.keyboard.press('Enter')
    await expect(canvas.getByText(/不会执行/u)).toHaveCount(0)
    await expect(canvas.getByText(/2 个线程 · \d+ 个积木/u)).toBeVisible()
    const blockCount = await canvas.getByText(/2 个线程 · \d+ 个积木/u).innerText()

    await page.getByRole('button', { name: '保存工作流' }).click()
    // A first save moves to the workflow's own address, which shows the saved version.
    await expect(page).toHaveURL(/\/workflows\/edit\/[\w-]+$/u)
    await expect(page.getByText('版本 1', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '保存工作流' })).toBeDisabled()
    await page.reload()
    await expect(canvas.getByText(blockCount)).toBeVisible()
    await expect(canvas.getByText('someone@example.com')).toBeVisible()
    // What was picked on each block is still picked after the workspace is loaded again.
    const picked = async (id: string, index: number) => (await block(page, id)).locator('> g.blocklyDropdownField').nth(index)
    await expect(await picked(script, 2)).toContainText('结果')
    await expect(await picked(verdict, 0)).toContainText('结果')
    await expect(await picked(notify, 0)).toContainText(/SMTP.邮件通知/u)
    await expect(page.getByLabel('工作流名称')).toHaveValue('浏览器工作流')

    await page.setViewportSize({ width: 390, height: 850 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByRole('button', { name: '运行', exact: true }).click()
    await expect(page).toHaveURL(/\/workflows\/runs\/[\w-]+$/u)
    await expect(page.getByRole('region', { name: '线程 1 的步骤' }).getByLabel('线程 1 的日志')).toContainText(/(?:\S+ \n?){3}/u)
    const steps = page.getByRole('region', { name: '线程 2 的步骤' })
    // The script succeeded, so the branch was taken and the notification was attempted. Its channel cannot reach a server here.
    await expect(steps.getByRole('button', { name: /发送通知 失败/u })).toBeVisible()
    await steps.getByRole('button', { name: /生成测试数据 成功/u }).click()
    const details = page.getByRole('region', { name: '步骤详情' })
    await expect(viewer(details, '步骤输出')).toContainText('"total": 42')
    await expect(viewer(details, '步骤日志')).toContainText('produced')
    const shown = page.getByRole('region', { name: '变量' })
    await expect(shown).toContainText('"success": true')
    await expect(shown).toContainText('"total": 42')
    await expect(shown).toContainText('produced')
    await steps.getByRole('button', { name: /发送通知 失败/u }).click()
    await expect(details).toContainText('发送失败')
    await page.setViewportSize({ width: 390, height: 850 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  } finally {
    try { await app?.close() } finally {
      const directory = await realpath(dataDir)
      assert.equal(dirname(directory), temp)
      assert.match(basename(directory), /^masc-workflow-browser-/u)
      await rm(directory, { recursive: true, force: true })
    }
  }
})
