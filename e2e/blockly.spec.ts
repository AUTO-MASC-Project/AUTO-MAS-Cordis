import { once } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { expect, test, type Locator } from '@playwright/test'
import { createApp } from '../server/app.ts'
import { blockIds, place } from './blocks.ts'

const token = 'blockly-browser-token'
/** The visible lines of a log viewer, found by its label. Monaco draws only the lines in view, which is enough for short output. */
const viewer = (scope: Locator, label: string) => scope.locator('.mas-log-view')
  .filter({ has: scope.page().getByRole('toolbar', { name: `${label}工具栏`, exact: true }) }).locator('.view-lines')

test('authors a reusable Blockly node and runs the published version from the workflow workspace', async ({ page }) => {
  const temp = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temp, 'mas-blockly-browser-'))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    app = await createApp({ dataDir, token })
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    const base = `http://127.0.0.1:${bound.port}`
    const registered = await page.request.post(`${base}/api/auth/register`, {
      data: { username: 'admin', password: 'Blockly-e2e-1!' }, headers: { authorization: `Bearer ${token}` } })
    expect(registered.ok(), await registered.text()).toBeTruthy()
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${base}/workflows/nodes`)
    const canvas = page.getByRole('region', { name: '积木工作区' })
    const name = page.getByLabel('节点名称')
    await name.fill('浏览器节点')
    await expect(canvas.locator('svg.blocklySvg').first()).toBeVisible()
    await canvas.getByRole('button', { name: '插入示例' }).click()
    await expect(canvas.getByText('4 个积木')).toBeVisible()

    await canvas.getByRole('button', { name: /示例开始执行/ }).click()
    const field = page.locator('.blocklyHtmlInput')
    await field.fill('浏览器修改的日志')
    await field.press('Enter')
    // The trial run interprets the workspace as a workflow would, and shows the node's log.
    const runTrial = () => page.getByRole('button', { name: '试运行', exact: true }).first().click()
    const logs = page.getByLabel('节点日志')
    await runTrial()
    await expect(logs).toContainText('浏览器修改的日志')
    await expect(page.getByText(/^以错误结束/u)).toHaveCount(0)
    await page.getByRole('button', { name: '保存草稿' }).click()
    await expect(page.getByRole('status').filter({ hasText: '草稿已保存' })).toBeVisible()

    await page.reload()
    await page.getByRole('button', { name: '节点草稿', exact: true }).click()
    await page.getByRole('button', { name: /^浏览器节点/ }).click()
    await expect(name).toHaveValue('浏览器节点')
    await expect(canvas.getByText('4 个积木')).toBeVisible()
    await runTrial()
    await expect(logs).toContainText('浏览器修改的日志')
    await page.getByRole('button', { name: '发布节点' }).click()
    await expect(page.getByRole('status').filter({ hasText: '已发布 v1' })).toBeVisible()
    const artifacts = await page.request.post(`${base}/api/ui/v1/query`, { data: { id: 'workflows.nodes.published', input: {} } })
    expect(artifacts.ok()).toBeTruthy()
    const { data: published } = await artifacts.json()
    expect(published).toEqual([expect.objectContaining({ id: expect.any(String), name: '浏览器节点', versions: [1] })])

    await page.setViewportSize({ width: 390, height: 850 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${base}/workflows/edit/new`)
    const workspace = page.getByRole('region', { name: '工作流工作区' })
    await expect(workspace.getByText('1 个线程 · 1 个积木')).toBeVisible()
    await page.getByLabel('工作流名称').fill('使用已发布节点')
    const [start] = await blockIds(page)
    await place(page, '托管与节点', '调用节点', { below: start })
    // The block picks the only published node and its newest version by itself.
    await expect(workspace.getByText(/浏览器节点\s+v1/u).last()).toBeVisible()
    await expect(workspace.getByText(/不会执行/u)).toHaveCount(0)
    await page.getByRole('button', { name: '保存工作流' }).click()
    await expect(page).toHaveURL(/\/workflows\/edit\/[\w-]+$/u)
    await expect(page.getByText('版本 1', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '运行', exact: true }).click()
    await expect(page).toHaveURL(/\/workflows\/runs\/[\w-]+$/u)
    await expect(page.getByRole('region', { name: '工作流执行记录' }).getByText('成功', { exact: true })).toBeVisible()
    await page.getByRole('region', { name: '线程 1 的步骤' }).getByRole('button', { name: /浏览器节点.*成功/u }).click()
    const details = page.getByRole('region', { name: '步骤详情' })
    await expect(viewer(details, '步骤日志')).toContainText('浏览器修改的日志')
  } finally {
    await app?.close()
    const path = await realpath(dataDir)
    if (dirname(path) === temp && basename(path).startsWith('mas-blockly-browser-')) await rm(path, { recursive: true, force: true })
  }
})
