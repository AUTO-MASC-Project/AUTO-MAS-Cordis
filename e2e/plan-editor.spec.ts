import { once } from 'node:events'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test, type Page } from '@playwright/test'
import { createApp } from '../server/app.ts'
import { listenLocally } from './auth.ts'

const token = 'plan-editor-browser-token'
const adapterId = 'plan-fixture'
const adapterTitle = '计划测试专项'

/**
 * A trusted plugin registering an adapter whose plannable fields are a select backed by an option source and a number.
 * The run only logs the values it received, so the queue run shows what the plan merged in.
 */
function fixturePlugin() {
  const adapters = pathToFileURL(join(import.meta.dirname, '..', 'server', 'adapters.ts')).href
  return `
    import { adapterFeature } from ${JSON.stringify(adapters)}
    const spec = {
      id: ${JSON.stringify(adapterId)}, title: ${JSON.stringify(adapterTitle)}, description: '计划编辑器端到端测试专项',
      isolation: { mode: 'arguments' },
      scriptFields: [
        { key: 'stage', label: '关卡', kind: 'select', source: '${adapterId}.stages', plannable: true },
        { key: 'times', label: '次数', kind: 'number', min: 1, max: 9, plannable: true },
      ],
      optionSources: {
        '${adapterId}.stages': { cache: false, resolve: () => [
          { label: '一号关卡', value: 'stage-1' },
          { label: '二号关卡', value: 'stage-2' },
        ] },
      },
      async run(script, { log }) {
        log('fixture stage=' + String(script.adapterConfig?.stage) + ' times=' + String(script.adapterConfig?.times))
      },
    }
    export default adapterFeature(spec).component
  `
}

const pad = (value: number) => String(value).padStart(2, '0')
function shiftDate(date: string, days: number) {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`
}

/** Whether keyboard focus currently sits inside the cell editor popover. */
const focusInEditor = (page: Page) => page.evaluate(() => !!document.activeElement?.closest('.plan-popover'))

test('edits a plan on the canvas, guards unsaved changes and applies the plan to a queue run', async ({ page }) => {
  test.setTimeout(120_000)
  const temp = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temp, 'masc-plan-editor-'))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    app = await createApp({ dataDir, token })
    await listenLocally(app.server)
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    const origin = `http://127.0.0.1:${bound.port}`
    const registered = await page.request.post(`${origin}/api/auth/register`, {
      data: { username: 'admin', password: 'Plan-editor-e2e-1!' }, headers: { authorization: `Bearer ${token}` } })
    expect(registered.ok(), await registered.text()).toBeTruthy()
    const request = async <T>(kind: 'actions' | 'query', id: string, input: unknown = {}) => {
      const response = await page.request.post(`${origin}/api/ui/v1/${kind}`, { data: { id, input } })
      const body = await response.json()
      expect(response.ok(), JSON.stringify(body)).toBeTruthy()
      return body.data as T
    }

    await writeFile(join(dataDir, 'plugins', 'plan-fixture.mjs'), fixturePlugin())
    const plugin = await request<{ id: string }>('actions', 'plugins.install', { name: '计划测试插件', source: 'plan-fixture.mjs', trusted: true })
    await request('actions', 'plugins.toggle', { id: plugin.id, enabled: true })
    const script = await request<{ id: string }>('actions', 'scripts.create', { name: '计划托管', adapter: adapterId, times: 1 })

    // Creating a plan: choose the adapter in the dialog, name it and land in its editor.
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${origin}/plans`)
    await page.getByRole('button', { name: '新建计划' }).click()
    const dialog = page.getByRole('dialog', { name: '新建计划' })
    const choice = dialog.getByRole('radio', { name: new RegExp(`^${adapterTitle}`, 'u') })
    await dialog.locator('label.el-radio').filter({ hasText: adapterTitle }).click()
    await expect(choice).toBeChecked()
    await dialog.getByLabel('计划名称').fill('日常计划')
    await dialog.getByRole('button', { name: '创建并编辑' }).click()
    await expect(page).toHaveURL(new RegExp(`${origin}/plans/[\\w-]+$`, 'u'))
    const planId = new URL(page.url()).pathname.split('/').pop()!
    await expect(page.getByRole('heading', { name: '日常计划', level: 1 })).toBeVisible()
    const toolbar = page.locator('.plan-toolbar')
    await expect(toolbar).toContainText(`${adapterTitle} · 北京时间 04:00 换日`)
    const today = /今天是游戏日 (\d{4}-\d{2}-\d{2})/u.exec(await toolbar.innerText())?.[1]
    if (!today) throw new Error('editor does not show the game day')
    const dirty = page.getByRole('status').filter({ hasText: '有未保存的修改' })
    const editor = page.locator('.plan-popover')
    await expect(page.getByRole('columnheader', { name: '周一' })).toBeVisible()
    await expect(page.getByRole('columnheader', { name: '周日' })).toBeVisible()
    await expect(dirty).toHaveCount(0)

    // A number cell: the popover takes focus, 确定 writes the value and focus returns to the cell.
    await page.getByRole('button', { name: '次数 · 周一：继承' }).click()
    await expect(editor).toBeVisible()
    await expect.poll(() => focusInEditor(page)).toBe(true)
    await editor.getByRole('spinbutton').fill('3')
    await editor.getByRole('button', { name: '确定' }).click()
    await expect(editor).toHaveCount(0)
    const mondayTimes = page.getByRole('button', { name: '次数 · 周一：3' })
    await expect(mondayTimes).toBeFocused()
    await expect(mondayTimes).toHaveText('3')
    await expect(dirty).toBeVisible()

    // Esc closes without changing the cell and returns focus to it.
    await mondayTimes.click()
    await expect.poll(() => focusInEditor(page)).toBe(true)
    await editor.getByRole('spinbutton').fill('7')
    await page.keyboard.press('Escape')
    await expect(editor).toHaveCount(0)
    await expect(mondayTimes).toBeFocused()

    // 清除覆盖 removes the slot again, so the plan is back to its saved state.
    await mondayTimes.click()
    await editor.getByRole('button', { name: '清除覆盖' }).click()
    await expect(page.getByRole('button', { name: '次数 · 周一：继承' })).toBeFocused()
    await expect(dirty).toHaveCount(0)

    // A select backed by an option source shows the option label in the cell.
    await page.getByRole('button', { name: '关卡 · 每天：继承' }).click()
    await expect(editor).toBeVisible()
    await expect.poll(() => focusInEditor(page)).toBe(true)
    await editor.locator('.el-select').click()
    await page.getByRole('option', { name: '一号关卡' }).click()
    await editor.getByRole('button', { name: '确定' }).click()
    const baseStage = page.getByRole('button', { name: '关卡 · 每天：一号关卡' })
    await expect(baseStage).toBeFocused()
    await expect(baseStage).toHaveText('一号关卡')
    await expect(dirty).toBeVisible()

    // 保存 stores the plan.
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await expect(page.getByText('计划已保存')).toBeVisible()
    await expect(dirty).toHaveCount(0)
    const stored = await request<{ plan: { cycle: { kind: string }; base: { script?: Record<string, unknown> }; days: Record<string, unknown> } }>(
      'query', 'plans.get', { id: planId })
    expect(stored.plan.cycle).toEqual({ kind: 'weekly' })
    expect(stored.plan.base).toEqual({ script: { stage: 'stage-1' } })
    expect(stored.plan.days).toEqual({})

    // 放弃修改 reverts an unsaved edit.
    await page.getByRole('button', { name: '次数 · 每天：继承' }).click()
    await editor.getByRole('spinbutton').fill('5')
    await editor.getByRole('button', { name: '确定' }).click()
    await expect(page.getByRole('button', { name: '次数 · 每天：5' })).toBeVisible()
    await expect(dirty).toBeVisible()
    await page.getByRole('button', { name: '放弃修改' }).click()
    await page.getByRole('dialog', { name: '放弃修改' }).getByRole('button', { name: '放弃' }).click()
    await expect(page.getByRole('button', { name: '次数 · 每天：继承' })).toBeVisible()
    await expect(baseStage).toBeVisible()
    await expect(dirty).toHaveCount(0)

    // 周期: every day the same, rotation with its length and today's index, back to weekdays.
    await page.getByRole('button', { name: '计划设置' }).click()
    const sidebar = page.getByRole('complementary', { name: '计划设置' })
    await expect(sidebar).toBeVisible()
    const cycle = sidebar.locator('label.plan-field').filter({ hasText: '周期' }).locator('.el-select')
    const chooseCycle = async (name: string) => {
      await cycle.click()
      await page.getByRole('option', { name, exact: true }).click()
    }
    await chooseCycle('每天相同')
    await expect(page.getByRole('columnheader', { name: '周一' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '关卡 · 每天：一号关卡' })).toBeVisible()
    await expect(dirty).toBeVisible()
    await chooseCycle('轮换')
    await expect(page.getByRole('columnheader', { name: '第 7 天' })).toBeVisible()
    await expect(page.getByRole('columnheader', { name: /第 1 天\s*今天/u })).toBeVisible()
    const rotateLength = sidebar.locator('label.plan-field').filter({ hasText: '轮换天数' }).getByRole('spinbutton')
    const rotateDay = sidebar.locator('label.plan-field').filter({ hasText: '今天是第几天' }).getByRole('spinbutton')
    await rotateLength.fill('3')
    await rotateLength.press('Enter')
    await expect(page.getByRole('columnheader', { name: '第 4 天' })).toHaveCount(0)
    await expect(page.getByRole('columnheader', { name: '第 3 天' })).toBeVisible()
    await rotateDay.fill('2')
    await rotateDay.press('Enter')
    await expect(page.getByRole('columnheader', { name: /第 2 天\s*今天/u })).toBeVisible()
    await expect(page.locator('thead th.is-today')).toHaveCount(1)
    // A rotation day holding a value asks before the cycle switches and drops it.
    await page.getByRole('button', { name: '次数 · 第 2 天：继承' }).click()
    await editor.getByRole('spinbutton').fill('4')
    await editor.getByRole('button', { name: '确定' }).click()
    await expect(page.getByRole('button', { name: '次数 · 第 2 天：4' })).toBeVisible()
    await chooseCycle('按星期')
    await page.getByRole('dialog', { name: '切换周期' }).getByRole('button', { name: '切换' }).click()
    await expect(page.getByRole('columnheader', { name: '周三' })).toBeVisible()
    await expect(page.getByRole('columnheader', { name: /第 \d+ 天/u })).toHaveCount(0)
    await expect(page.locator('thead th.is-today')).toHaveCount(1)
    await expect(dirty).toHaveCount(0)

    // + 指定日期 does not take dates saving would drop (over 30 game days ago).
    const datePicker = page.getByPlaceholder('+ 指定日期')
    const old = shiftDate(today, -40)
    await datePicker.click()
    const panel = page.locator('.el-picker-panel:visible')
    await expect(panel).toBeVisible()
    await datePicker.fill(old)
    await datePicker.press('Enter')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: `删除指定日期 ${old}` })).toHaveCount(0)
    await expect(dirty).toHaveCount(0)
    const soon = shiftDate(today, 2)
    await datePicker.click()
    await datePicker.fill(soon)
    await datePicker.press('Enter')
    await expect(page.getByRole('button', { name: `删除指定日期 ${soon}` })).toBeVisible()
    await expect(page.getByRole('columnheader', { name: soon.slice(5) })).toBeVisible()
    await expect(dirty).toBeVisible()
    await page.getByRole('button', { name: `删除指定日期 ${soon}` }).click()
    await expect(page.getByRole('columnheader', { name: soon.slice(5) })).toHaveCount(0)
    await expect(dirty).toHaveCount(0)

    // 预览 lists the next 7 game days of the saved plan.
    await sidebar.locator('summary', { hasText: '预览' }).click()
    const preview = sidebar.locator('ol.plan-preview > li')
    await expect(preview).toHaveCount(7)
    await expect(preview.first()).toContainText(today)
    await expect(preview.nth(6)).toContainText(shiftDate(today, 6))
    for (let index = 0; index < 7; index++) await expect(preview.nth(index)).toContainText('关卡：')

    // Leaving with unsaved changes asks first; dismissing keeps the page and the draft.
    await page.getByRole('button', { name: '次数 · 每天：继承' }).click()
    await editor.getByRole('spinbutton').fill('2')
    await editor.getByRole('button', { name: '确定' }).click()
    await expect(dirty).toBeVisible()
    const editorUrl = page.url()
    const navigation = page.getByRole('navigation', { name: '控制台页面' })
    const asked: string[] = []
    page.once('dialog', dialog => {
      asked.push(dialog.message())
      void dialog.dismiss()
    })
    await navigation.getByRole('link', { name: '托管管理', exact: true }).click()
    await expect.poll(() => asked).toEqual(['计划有未保存的修改，确定离开？'])
    await expect(page).toHaveURL(editorUrl)
    await expect(page.getByRole('button', { name: '次数 · 每天：2' })).toBeVisible()
    await expect(dirty).toBeVisible()
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dirty).toHaveCount(0)

    // Bind the plan to a queue and run it: the run log names the game day and the queue plan.
    const queue = await request<{ id: string }>('actions', 'queues.save', { name: '计划队列', scriptIds: [script.id] })
    await page.goto(`${origin}/queues/${queue.id}/edit`)
    const queuePlan = page.getByRole('combobox', { name: `${adapterTitle}的队列计划` })
    await expect(page.locator('fieldset', { hasText: '队列计划' })).toBeVisible()
    await page.locator('.el-select').filter({ has: queuePlan }).click()
    await page.getByRole('listbox', { name: `${adapterTitle}的队列计划` }).getByRole('option', { name: '日常计划' }).click()
    await page.getByRole('button', { name: '保存队列' }).click()
    await expect(page).toHaveURL(`${origin}/queues/manage`)
    const saved = await request<{ planIds: string[] }>('query', 'queues.config', { id: queue.id })
    expect(saved.planIds).toEqual([planId])

    await request('actions', 'queues.run', { id: queue.id })
    let run: { id: string; status: string } | undefined
    await expect.poll(async () => {
      run = (await request<{ id: string; scriptId: string; status: string }[]>('query', 'history.list')).find(entry => entry.scriptId === script.id)
      return run?.status
    }, { timeout: 30_000 }).toBe('success')
    const logs = (await request<string[]>('query', 'runs.logs', { id: run!.id })).join('\n')
    expect(logs).toMatch(/游戏日 \d{4}-\d{2}-\d{2} 周[日一二三四五六].*换日/u)
    expect(logs).toContain('队列计划「日常计划」· 每天 → 关卡、次数')
    expect(logs).toContain('fixture stage=stage-1 times=2')
  } finally {
    await app?.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
