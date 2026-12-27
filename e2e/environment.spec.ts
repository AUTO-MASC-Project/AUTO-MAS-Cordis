import { expect, test } from '@playwright/test'
import { startApp } from './auth.ts'

type Entry = { id: string; name: string; enabled: boolean }

// Each tab of the run environment, with the name its form saves under and the fields it needs.
const sections = [
  { key: 'emulators', tab: '模拟器', name: '示例设备', binding: 'emulatorId' },
  { key: 'games', tab: '游戏', name: '示例游戏', binding: 'gameId' },
  { key: 'installations', tab: '脚本程序', name: '示例程序', binding: 'installationId' },
] as const

test('the run environment creates, toggles, renames and removes emulators, games and programs, and detaches scripts', async ({ page }) => {
  test.setTimeout(150_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const { address, close, query, action } = await startApp({ page })
  try {
    await page.setViewportSize({ width: 1410, height: 922 })
    await page.goto(`${address}/environment`)
    const field = (label: string) => page.getByLabel(label, { exact: true })
    const choose = async (label: string, option: string) => {
      await page.locator('.el-form-item').filter({ has: page.getByText(label, { exact: true }) }).locator('.el-select').click()
      await page.getByRole('option', { name: option, exact: true }).click()
    }
    const ids: Record<string, string> = {}

    for (const { key, tab, name, binding } of sections) {
      const program = key === 'installations'
      const title = program ? '名称' : '配置名称'
      const save = page.getByRole('button', { name: program ? '保存' : '保存配置', exact: true })
      await page.getByRole('tab', { name: tab, exact: true }).click()
      await page.locator(`a[href="/environment/${key}/new"]`).click()
      await field(title).fill(name)
      if (key === 'emulators') {
        await choose('管理方式', '通用模拟器（ADB / 原始）')
        await field('ADB 设备地址').fill('emulator-5554')
      } else if (key === 'games') {
        await field('安卓应用包名').fill('org.example.game')
      } else {
        await choose('程序类型', '可执行程序')
        await field('程序文件').fill(process.execPath)
      }
      await save.click()
      await expect(page).toHaveURL(`${address}/environment?tab=${key}`)
      await expect(page.getByText(name, { exact: true })).toBeVisible()

      // The switch saves at once and survives a reload.
      const toggle = page.getByRole('switch', { name: `启用 ${name}` })
      await toggle.press('Space')
      await expect(toggle).not.toBeChecked()
      await page.reload()
      await expect(toggle).not.toBeChecked()
      await toggle.press('Space')
      await expect(toggle).toBeChecked()

      await page.getByRole('link', { name: '编辑', exact: true }).click()
      await expect(field(title)).toHaveValue(name)
      await field(title).fill(`${name} A`)
      await save.click()
      await expect(page.getByText(`${name} A`, { exact: true })).toBeVisible()
      const list = await query<Entry[]>(`${key}.list`)
      expect(list).toMatchObject([{ name: `${name} A`, enabled: true }])
      ids[binding] = list[0].id
    }

    const script = await action<{ id: string }>('scripts.create', { name: '环境关联', adapter: 'general', command: process.execPath,
      emulatorId: ids.emulatorId, gameId: ids.gameId })
    const editor = async () => {
      const response = await page.request.get(`${address}/api/ui/v1/page?path=/scripts/${script.id}/edit`)
      expect(response.ok()).toBeTruthy()
      return JSON.stringify(await response.json())
    }
    const linked = await editor()
    expect(linked).toContain(ids.emulatorId)
    expect(linked).toContain(ids.gameId)

    // Removing an emulator or game detaches the script that used it.
    for (const { key, tab, name, binding } of sections) {
      await page.getByRole('tab', { name: tab, exact: true }).click()
      await expect(page.getByText(`${name} A`, { exact: true })).toBeVisible()
      await page.getByRole('button', { name: '删除', exact: true }).click()
      const removed = page.waitForResponse(response => response.url().endsWith('/actions') && response.request().postDataJSON()?.id === `${key}.remove`)
      await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click()
      const { data } = await (await removed).json()
      if (key !== 'installations') expect(data.detached).toBe(1)
      await expect(page.getByText(`${name} A`, { exact: true })).toHaveCount(0)
      expect(await query(`${key}.list`)).toEqual([])
      expect(await editor()).not.toContain(ids[binding])
    }
    expect(errors).toEqual([])
  } finally {
    await close()
  }
})
