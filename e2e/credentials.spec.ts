import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test, type Page } from '@playwright/test'
import { createApp } from '../server/app.ts'

const token = 'credentials-browser-token'
const secret = 'Plain-Secret-7f3a9c'
const adapters = pathToFileURL(join(import.meta.dirname, '..', 'server', 'adapters.ts')).href

// A trusted plugin that registers an adapter through the host's own adapterFeature: it injects mas.adapters, mas.runner
// and mas.field-secrets, so sealing, reveal and masking are the host's. The run reports the revealed value everywhere it can.
const fixture = `
import { adapterFeature } from ${JSON.stringify(adapters)}
const spec = {
  id: 'credential-fixture', title: '凭据测试专项', description: '把账号密码写进日志和通知，检查宿主打码。', group: '通用',
  isolation: { mode: 'arguments' },
  scriptFields: [],
  accountFields: [{ key: 'password', label: '登录密码', kind: 'password', section: '登录凭证' }],
  notices: [{ key: 'credential-echo', title: '凭据回显', level: 'info' }],
  async run(script, { log, credentials, notice }) {
    const saved = credentials.has('password')
    const value = await credentials.reveal('password')
    log('凭据状态 ' + (saved ? '已保存' : '未保存'))
    log('收到密码 ' + (value ?? '（无）'))
    notice?.({ key: 'credential-echo', title: '凭据回显', body: '本次密码 ' + (value ?? '（无）') })
  },
}
const feature = adapterFeature(spec)
export default { name: 'credential-fixture', inject: feature.component.inject, apply: feature.component.apply }
`

test('password fields are sealed, kept, cleared and masked in runs, history and the inbox', async ({ page }) => {
  test.setTimeout(120_000)
  const temp = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temp, 'masc-credentials-browser-'))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    app = await createApp({ dataDir, token })
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    const origin = `http://127.0.0.1:${bound.port}`
    const registered = await page.request.post(`${origin}/api/auth/register`, {
      data: { username: 'admin', password: 'Credentials-e2e-1!' }, headers: { authorization: `Bearer ${token}` } })
    expect(registered.ok(), await registered.text()).toBeTruthy()
    const request = async <T>(kind: 'actions' | 'query', id: string, input: unknown = {}) => {
      const response = await page.request.post(`${origin}/api/ui/v1/${kind}`, { data: { id, input } })
      const body = await response.json()
      expect(response.ok(), JSON.stringify(body)).toBeTruthy()
      return body.data as T
    }
    await writeFile(join(dataDir, 'plugins', 'credential-fixture.mjs'), fixture)
    const plugin = await request<{ id: string }>('actions', 'plugins.install', { name: '凭据测试插件', source: 'credential-fixture.mjs', trusted: true })
    await request('actions', 'plugins.toggle', { id: plugin.id, enabled: true })
    const script = await request<{ id: string }>('actions', 'scripts.create', { name: '凭据测试托管', adapter: 'credential-fixture' })
    const base = `/scripts/${script.id}`

    // Nothing the host sends back about the account holds the plain value.
    const leaks = async (accountId: string) => {
      const editor = await page.request.get(`${origin}/api/ui/v1/page?path=${encodeURIComponent(`${base}/accounts/${accountId}/edit`)}`)
      expect(editor.ok()).toBeTruthy()
      const answers = [await editor.text(), JSON.stringify(await request('query', 'accounts.list', { scriptId: script.id })),
        JSON.stringify(await request('query', 'scripts.workbench'))]
      return answers.some(text => text.includes(secret))
    }
    const run = async (accountId: string) => {
      const started = await request<{ id: string }>('actions', 'accounts.run', { id: accountId })
      await expect.poll(async () => (await request<{ status: string } | null>('query', 'runs.read', { id: started.id }))?.status,
        { timeout: 30_000 }).toBe('success')
      return { id: started.id, logs: (await request<string[]>('query', 'runs.logs', { id: started.id })).join('\n') }
    }

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${origin}${base}/accounts/new`)
    const form = page.getByRole('region', { name: '账号配置' })
    const password = form.getByLabel('登录密码', { exact: true })
    await form.getByLabel('账号备注', { exact: true }).fill('凭据账号')
    await password.fill(secret)
    await form.getByRole('button', { name: '添加账号' }).click()
    await expect(page).toHaveURL(`${origin}${base}`)
    const accounts = await request<{ id: string; name: string }[]>('query', 'accounts.list', { scriptId: script.id })
    const account = accounts.find(item => item.name === '凭据账号')
    if (!account) throw new Error('The account was not created')
    const edit = `${origin}${base}/accounts/${account.id}/edit`
    expect(await leaks(account.id)).toBe(false)

    // Reopened, the field says a value is saved and never shows it.
    const reopen = async () => {
      await page.goto(edit)
      await expect(form.getByLabel('账号备注', { exact: true })).toHaveValue('凭据账号')
    }
    const savedState = async () => {
      await expect(password).toHaveValue('')
      await expect(password).toHaveAttribute('placeholder', '已保存，留空保持不变')
      await expect(password).toBeEnabled()
      await expect(form.getByRole('button', { name: '清除', exact: true })).toBeVisible()
      await expect(form.getByRole('button', { name: '撤销', exact: true })).toHaveCount(0)
    }
    await reopen()
    await savedState()
    expect(await page.content()).not.toContain(secret)

    // Saving with the field left blank keeps the sealed value.
    await form.getByLabel('账号备注', { exact: true }).fill('凭据账号')
    await form.getByRole('button', { name: '保存账号' }).click()
    await expect(page).toHaveURL(`${origin}${base}`)
    expect(await leaks(account.id)).toBe(false)
    const kept = await run(account.id)
    expect(kept.logs).toContain('凭据状态 已保存')
    expect(kept.logs).toContain('收到密码 ******')
    expect(kept.logs).not.toContain(secret)

    // 清除 marks the field for clearing on save, 撤销 brings back the saved state.
    await reopen()
    await savedState()
    await form.getByRole('button', { name: '清除', exact: true }).click()
    await expect(password).toHaveAttribute('placeholder', '保存后清除')
    await expect(password).toBeDisabled()
    await expect(form.getByRole('button', { name: '撤销', exact: true })).toBeVisible()
    await expect(form.getByRole('button', { name: '清除', exact: true })).toHaveCount(0)
    await form.getByRole('button', { name: '撤销', exact: true }).click()
    await savedState()

    // 清除 then 保存 drops the secret: the next run gets no credential.
    await form.getByRole('button', { name: '清除', exact: true }).click()
    await form.getByRole('button', { name: '保存账号' }).click()
    await expect(page).toHaveURL(`${origin}${base}`)
    const cleared = await run(account.id)
    expect(cleared.logs).toContain('凭据状态 未保存')
    expect(cleared.logs).toContain('收到密码 （无）')
    await reopen()
    await expect(password).toHaveValue('')
    await expect(password).not.toHaveAttribute('placeholder', /已保存|保存后清除/u)
    await expect(form.getByRole('button', { name: '清除', exact: true })).toHaveCount(0)

    // The run history shows the masked line, never the plain value.
    await page.goto(`${origin}/history/run/${kept.id}`)
    const log = page.getByRole('region', { name: '任务日志' })
    await expect(log).toContainText('收到密码 ******')
    await expect(log).not.toContainText(secret)
    expect(await page.content()).not.toContain(secret)

    // The run's notice reached the inbox masked, and no entry holds the plain value.
    let items: { id: string; title: string }[] = []
    await expect.poll(async () => {
      items = (await request<{ items: { id: string; title: string }[] }>('query', 'notification-center.list', { limit: 200 })).items
      return items.filter(item => item.title === '凭据回显').length
    }, { timeout: 15_000 }).toBe(2)
    const entries = await Promise.all(items.map(item => request('query', 'notification-center.get', { id: item.id })))
    const inbox = JSON.stringify(entries)
    expect(inbox).toContain('本次密码 ******')
    expect(inbox).toContain('本次密码 （无）')
    expect(inbox).not.toContain(secret)
    await page.goto(`${origin}/notification-center`)
    await expect(page.getByText('凭据回显').first()).toBeVisible()
    expect(await page.content()).not.toContain(secret)
  } finally {
    try { await app?.close() } finally {
      const directory = await realpath(dataDir)
      assert.equal(dirname(directory), temp)
      assert.match(basename(directory), /^masc-credentials-browser-/u)
      await rm(directory, { recursive: true, force: true })
    }
  }
})
