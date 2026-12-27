import { once } from 'node:events'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page, type Request } from '@playwright/test'
import { createApp } from '../server/app.ts'
import { Store } from '../server/storage.ts'

const token = 'field-validation-browser-token'
const adapter = 'fixture-fields'

// A fixture adapter that only declares fields (docs/contracts/ui.md): it never runs anything.
// `profile` is a form field: the plugin describes its content through a form source and the host draws it (§2.6).
const pluginSource = `
  let resets = 0
  const spec = {
    id: '${adapter}', title: '字段校验专项', description: '只用来检查声明式字段的测试专项。', group: '通用',
    isolation: { mode: 'arguments' },
    scriptFields: [
      { key: 'account', label: '游戏账号', required: true },
      { key: 'quantity', label: '执行次数', kind: 'number', required: true, min: 1, max: 10 },
      { key: 'mode', label: '运行模式', kind: 'select', required: true, default: 'standard', options: [
        { label: '快速', value: 'fast' }, { label: '标准', value: 'standard' }, { label: '自定义', value: 'custom' }] },
      { key: 'stage', label: '关卡', kind: 'select', options: [{ label: '主线', value: 'main' }, { label: '活动', value: 'event' }],
        visibleWhen: { not: { key: 'mode', equals: 'fast' } } },
      { key: 'customArgs', label: '自定义参数', pattern: '--\\\\S+', patternHint: '以 -- 开头', visibleWhen: { key: 'mode', in: ['custom'] } },
      { key: 'advanced', label: '高级设置', kind: 'boolean' },
      { key: 'retryDelay', label: '重试间隔', kind: 'number', min: 0, max: 60, visibleWhen: { key: 'advanced', equals: true } },
      { key: 'profile', label: '档案', kind: 'form', form: '${adapter}.profile' },
    ],
    run: async () => {},
  }
  export default { inject: ['mas.adapters', 'mas.ui'], apply(ctx) {
    const ui = ctx.get('mas.ui')
    ctx.effect(() => ctx.get('mas.adapters').register(spec))
    ui.formSource(ctx, '${adapter}.profile', { kind: 'form', load: () => ({ blocks: [
      { type: 'fields', key: 'options', title: '档案选项', fields: [{ key: 'note', label: '档案备注', kind: 'text', maxLength: 20 }],
        values: { note: '' } },
      { type: 'notice', text: '已重置 ' + resets + ' 次' },
      { type: 'actions', items: [{ id: '${adapter}.reset', label: '重置档案', confirm: '确定重置当前档案吗？' }] },
    ] }) })
    ui.scope(ctx, undefined, {}, { '${adapter}.reset': () => { resets += 1; return { message: '档案已重置' } } })
  } }
`

async function startApp(page: Page) {
  const temp = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temp, 'masc-field-validation-'))
  const app = await createApp({ dataDir, token })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const bound = app.server.address()
  if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
  const origin = `http://127.0.0.1:${bound.port}`
  const registered = await page.request.post(`${origin}/api/auth/register`, {
    data: { username: 'admin', password: 'Fields-e2e-1!' }, headers: { authorization: `Bearer ${token}` } })
  expect(registered.ok(), await registered.text()).toBeTruthy()
  await writeFile(join(dataDir, 'plugins', 'fixture-fields.mjs'), pluginSource)
  return { app, dataDir, origin }
}

test('declarative fields hide, validate and save like the contract says', async ({ page }) => {
  test.setTimeout(150_000)
  const { app, dataDir, origin } = await startApp(page)
  let closed = false
  try {
    const call = (kind: 'actions' | 'query', id: string, input: unknown = {}) =>
      page.request.post(`${origin}/api/ui/v1/${kind}`, { data: { id, input } })
    const act = async (id: string, input: unknown = {}) => {
      const response = await call('actions', id, input)
      const body = await response.json()
      expect(response.ok(), JSON.stringify(body)).toBeTruthy()
      return body.data
    }
    const plugin = await act('plugins.install', { name: '字段校验测试插件', source: 'fixture-fields.mjs', trusted: true })
    await act('plugins.toggle', { id: plugin.id, enabled: true })

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${origin}/scripts/new/${adapter}`)
    const form = page.getByRole('region', { name: '托管配置' })
    const item = (label: string) => form.locator('.el-form-item').filter({
      has: page.locator('.el-form-item__label').getByText(label, { exact: true }) })
    const errorOf = (label: string) => item(label).locator('.el-form-item__error')
    const account = form.getByLabel('游戏账号', { exact: true })
    const quantity = form.getByLabel('执行次数', { exact: true })
    const choose = async (label: string, option: string) => {
      await item(label).locator('.el-select').click()
      await page.getByRole('option', { name: option, exact: true }).click()
    }
    await expect(account).toBeVisible()

    // Only the fields whose conditions hold are rendered: the mode defaults to「标准」and the advanced switch is off.
    await expect(item('关卡')).toHaveCount(1)
    await expect(item('自定义参数')).toHaveCount(0)
    await expect(item('重试间隔')).toHaveCount(0)
    await choose('运行模式', '快速')
    await expect(item('关卡')).toHaveCount(0)
    await expect(item('自定义参数')).toHaveCount(0)
    await choose('运行模式', '自定义')
    await expect(item('关卡')).toHaveCount(1)
    await expect(item('自定义参数')).toHaveCount(1)
    await item('高级设置').locator('.el-switch').click()
    await expect(item('重试间隔')).toHaveCount(1)

    // A value that breaks a rule is marked under its field as soon as it changes, before anything is submitted.
    const customArgs = form.getByLabel('自定义参数', { exact: true })
    await customArgs.fill('fast')
    await expect(errorOf('自定义参数')).toHaveText('自定义参数格式不正确：以 -- 开头')
    await customArgs.fill('--fast')
    await expect(errorOf('自定义参数')).toHaveCount(0)
    // The number box carries the field's range and keeps what is typed inside it, so min / max never reach the form from here.
    await expect(quantity).toHaveAttribute('aria-valuemin', '1')
    await expect(quantity).toHaveAttribute('aria-valuemax', '10')
    await quantity.fill('50')
    await quantity.blur()
    await expect(quantity).toHaveValue('10')
    await quantity.fill('')
    await quantity.blur()
    await expect(quantity).toHaveValue('')
    const retry = form.getByLabel('重试间隔', { exact: true })
    await expect(retry).toHaveAttribute('aria-valuemin', '0')
    await expect(retry).toHaveAttribute('aria-valuemax', '60')
    await retry.fill('5')
    await retry.blur()

    // Submitting with empty required fields stops in the browser: the errors show under the fields and nothing is posted.
    let posted = 0
    const counting = (request: Request) => {
      if (request.url().endsWith('/api/ui/v1/actions') && request.postDataJSON()?.id === 'scripts.create') posted += 1
    }
    page.on('request', counting)
    await form.getByRole('button', { name: '创建托管' }).click()
    await expect(form.getByRole('alert').filter({ hasText: '请检查标红的字段' })).toBeVisible()
    await expect(errorOf('游戏账号')).toHaveText('请填写游戏账号')
    await expect(errorOf('执行次数')).toHaveText('请填写执行次数')
    // The first marked field is brought into view and focused.
    await expect(item('游戏账号').locator(':focus')).toHaveCount(1)
    expect(posted).toBe(0)
    page.off('request', counting)
    await account.fill('玩家甲')
    await expect(errorOf('游戏账号')).toHaveCount(0)
    await quantity.fill('3')
    await quantity.blur()
    await expect(form.locator('.el-form-item__error')).toHaveCount(0)
    // Turning the switch off hides the field again; its value stays out of the form.
    await item('高级设置').locator('.el-switch').click()
    await expect(item('重试间隔')).toHaveCount(0)

    // A form field drawn by the host from the plugin's form source: a titled block collapses, an action with confirm asks first.
    const profile = item('档案')
    const header = profile.getByRole('button', { name: /^档案选项/u })
    const note = profile.getByLabel('档案备注', { exact: true })
    await expect(profile).toContainText('已重置 0 次')
    await expect(header).toHaveAttribute('aria-expanded', 'true')
    await expect(note).toBeVisible()
    await header.click()
    await expect(header).toHaveAttribute('aria-expanded', 'false')
    await expect(note).toBeHidden()
    const reset = profile.getByRole('button', { name: '重置档案' })
    await reset.click()
    const confirm = page.getByRole('dialog', { name: '重置档案' })
    await expect(confirm).toContainText('确定重置当前档案吗？')
    await confirm.getByRole('button', { name: '取消' }).click()
    await expect(confirm).toBeHidden()
    await expect(profile).toContainText('已重置 0 次')
    await reset.click()
    await confirm.getByRole('button', { name: '确定' }).click()
    // The action ran on the server and the form was read again; the block the user collapsed stays collapsed.
    await expect(profile).toContainText('已重置 1 次')
    await expect(header).toHaveAttribute('aria-expanded', 'false')
    await header.click()
    await expect(note).toBeVisible()
    // Sub-form fields carry their declared limits like the fields around them.
    await expect(note).toHaveAttribute('maxlength', '20')
    await note.fill('超过二十个字的档案备注会被输入框直接截断掉')
    await expect(note).toHaveValue('超过二十个字的档案备注会被输入框直接截断')
    await note.fill('主力档案')
    await expect(profile.locator('.declared-issue')).toHaveCount(0)

    // The server checks with the same rules: an out-of-range value slipped into the request comes back on its field.
    const actions = `${origin}/api/ui/v1/actions`
    await page.route(actions, route => route.continue({ postData: JSON.stringify({
      ...route.request().postDataJSON(), input: { ...route.request().postDataJSON().input, quantity: 50 } }) }), { times: 1 })
    await form.getByRole('button', { name: '创建托管' }).click()
    await expect(errorOf('执行次数')).toHaveText('执行次数不能大于 10')
    await expect(form.getByRole('alert').filter({ hasText: '请检查标红的字段' })).toBeVisible()
    await expect(page).toHaveURL(`${origin}/scripts/new/${adapter}`)
    await quantity.fill('4')
    await quantity.blur()
    await expect(errorOf('执行次数')).toHaveCount(0)

    // A valid save. A value for the hidden field is added to the request, and the server does not keep it.
    await page.route(actions, route => route.continue({ postData: JSON.stringify({
      ...route.request().postDataJSON(), input: { ...route.request().postDataJSON().input, retryDelay: 30 } }) }), { times: 1 })
    const saved = page.waitForResponse(response => response.url() === actions && response.request().postDataJSON()?.id === 'scripts.create')
    await form.getByRole('button', { name: '创建托管' }).click()
    const response = await saved
    expect(response.ok(), await response.text()).toBeTruthy()
    expect(response.request().postDataJSON().input).toMatchObject({ retryDelay: 30 })
    const { id } = (await response.json()).data as { id: string }
    await expect(page).toHaveURL(`${origin}/scripts/${id}`)

    // Run overrides go through the same check: a field hidden by the saved configuration cannot be overridden.
    const hidden = await call('actions', 'scripts.run', { id, overrides: { config: { retryDelay: 5 } } })
    expect(hidden.status()).toBe(400)
    expect(await hidden.json()).toMatchObject({ error: '临时覆盖配置项当前不适用：retryDelay', field: 'retryDelay' })
    const range = await call('actions', 'scripts.run', { id, overrides: { config: { quantity: 0 } } })
    expect(range.status()).toBe(400)
    expect(await range.json()).toMatchObject({ error: '临时覆盖配置格式无效：执行次数不能小于 1', field: 'quantity' })
    const required = await call('actions', 'scripts.create', { adapter, name: '缺少账号', quantity: 2, mode: 'fast' })
    expect(required.status()).toBe(400)
    expect(await required.json()).toMatchObject({ error: '请填写游戏账号', field: 'account' })

    // Reopening the editor shows the saved values, with the hidden field still hidden.
    await page.goto(`${origin}/scripts/${id}/edit`)
    await expect(account).toHaveValue('玩家甲')
    await expect(quantity).toHaveValue('4')
    await expect(customArgs).toHaveValue('--fast')
    await expect(item('重试间隔')).toHaveCount(0)
    await expect(item('档案').getByLabel('档案备注', { exact: true })).toHaveValue('主力档案')

    await app.close()
    closed = true
    const store = new Store(dataDir)
    try {
      const script = store.get('scripts', id) as unknown as { adapterConfig: Record<string, unknown> }
      // Only the fields visible at save time are kept; the hidden retry delay has no default, so it is not stored.
      // The form field keeps only what was changed from what its source returned.
      const { profile, ...rest } = script.adapterConfig
      expect(rest).toEqual({ account: '玩家甲', quantity: 4, mode: 'custom', customArgs: '--fast', advanced: false })
      expect(JSON.parse(String(profile))).toEqual({ options: { note: '主力档案' } })
    } finally { store.close() }
  } finally {
    if (!closed) await app.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
