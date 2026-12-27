import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from './app.ts'
import { Store } from './storage.ts'
import type { Page } from './ui.ts'

const token = 'workflow-test-token'
/** Every request carries the bearer token, which the console trusts as an administrator once the super admin exists. */
const authorized = (url: string, init: RequestInit = {}) => fetch(url, { ...init,
  headers: { authorization: `Bearer ${token}`, ...init.headers as Record<string, string> } })

/** Listens on a free port and registers the super admin, which a fresh data directory requires before any API call. */
async function serve(app: Awaited<ReturnType<typeof createApp>>) {
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const bound = app.server.address()
  assert(bound && typeof bound === 'object')
  const origin = `http://127.0.0.1:${bound.port}`
  const registered = await authorized(`${origin}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'Masc-test-Admin-1!' }) })
  assert.equal(registered.status, 200, await registered.text())
  return origin
}

test('declared pages separate adapter setup, account management and one-off runs', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mas-workflow-'))
  const app = await createApp({ dataDir, token })
  try {
    const url = `${await serve(app)}/api/ui/v1`
    const page = async (path: string) => {
      const res = await authorized(`${url}/page?path=${encodeURIComponent(path)}`)
      assert.equal(res.status, 200, path)
      return (await res.json()).page
    }
    const operation = async (kind: 'actions' | 'query', id: string, input: unknown) => {
      const res = await authorized(`${url}/${kind}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, input }) })
      const result = await res.json()
      assert.equal(res.status, 200, JSON.stringify(result))
      return result.data
    }
    const scheduler = await page('/scheduler')
    assert.equal(scheduler.links.find((link: { label: string }) => link.label === '工作流')?.href, '/workflows')
    const choices = await page('/scripts/new')
    assert(choices.components[0].items.some((choice: { href: string }) => choice.href === '/scripts/new/general'))
    const general = await page('/scripts/new/general')
    assert(general.components[0].fields.some((field: { key: string }) => field.key === 'command'))
    assert(!general.components[0].fields.some((field: { key: string }) => field.key === 'projectPath'))
    const script = await operation('actions', 'scripts.create', { adapter: 'general', name: 'Workflow example', command: process.execPath, args: ['-e', 'console.log("scoped flow")'] })
    const detail = await page(`/scripts/${script.id}`)
    assert(detail.links.some((link: { href: string }) => link.href.endsWith('/accounts/new')))
    const accounts = await operation('query', 'accounts.list', { scriptId: script.id })
    assert.equal(accounts.length, 1)
    const run = await page(`/queues/new-run/script/${script.id}`)
    assert.equal(run.components[0].action, 'runs.start')
    await operation('actions', 'runs.start', { kind: 'script', targetId: script.id, [`accounts.${script.id}`]: [accounts[0].id] })
    const queuePage = await page('/queues/new')
    assert.equal(queuePage.components[0].action, 'queues.save')

    const maa = await operation('actions', 'scripts.create', { adapter: 'maa', name: 'Account workflow' })
    const [maaAccount] = await operation('query', 'accounts.list', { scriptId: maa.id })
    // MAA accounts keep their task file outside the form, and the device profile only applies to a maa-cli program.
    const accountInput = { id: maaAccount.id, scriptId: maa.id, name: '工作日账号', loginAccount: '0123' }
    await operation('actions', 'accounts.create', accountInput)
    const accountPage = await page(`/scripts/${maa.id}/accounts/${maaAccount.id}/edit`)
    const form = accountPage.components[0]
    assert.equal(form.fields.find((field: { key: string }) => field.key === 'name').label, '账号备注')
    assert.equal(form.fields.find((field: { key: string }) => field.key === 'loginAccount').label, '登录账号')
    assert.equal(form.initial.name, '工作日账号')
    assert.equal(form.initial.loginAccount, '0123')
    await operation('actions', 'accounts.create', { id: maaAccount.id, scriptId: maa.id, name: '更新备注' })
    const renamed = await page(`/scripts/${maa.id}/accounts/${maaAccount.id}/edit`)
    assert.equal(renamed.components[0].initial.name, '更新备注')
    assert.equal(renamed.components[0].initial.loginAccount, '0123')
    await app.close()
  } finally {
    await app.close()
    await rm(dataDir, { force: true, recursive: true })
  }
})

test('the script workbench groups public account summaries and supports idempotent participation changes', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mas-script-workbench-'))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  t.after(async () => {
    try { await app?.close() } finally { await rm(dataDir, { force: true, recursive: true }) }
  })
  const store = new Store(dataDir)
  try {
    store.put('scripts', { id: 'arknights', name: '明日方舟日常', adapter: 'maa', enabled: true,
      args: ['private-script-argument'], adapterConfig: { account: 'private-adapter-config' } })
    store.put('scripts', { id: 'migrated', name: '旧托管', adapter: 'legacy', enabled: false })
    store.put('scripts', { id: 'empty', name: '无账号托管', adapter: 'general', enabled: true })
    store.put('plans', { id: 'weekdays', name: '工作日计划', tasks: [] })
    store.put('accounts', { id: 'daily-account', scriptId: 'arknights', name: '官服备注', enabled: true, planId: 'weekdays',
      loginAccount: 'private-login-account', args: ['private-account-argument'], accountConfig: { task: 'private-account-config' } })
    store.put('accounts', { id: 'secondary-account', scriptId: 'arknights', name: '备用备注', enabled: false })
    store.put('accounts', { id: 'migrated-account', scriptId: 'migrated', name: '旧账号备注', planId: 'missing-plan' })
  } finally { store.close() }

  app = await createApp({ dataDir, token })
  const api = `${await serve(app)}/api/ui/v1`
  const request = async (kind: 'query' | 'actions', id: string, input: object = {}) => {
    const response = await authorized(`${api}/${kind}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, input }),
    })
    const result = await response.json()
    assert.equal(response.status, 200, JSON.stringify(result))
    return result.data
  }

  type AccountRow = { id: string; name: string; enabled: boolean; plan?: string; tags?: unknown[] }
  type WorkbenchRow = { id: string; accountRows: AccountRow[] }
  const workbench = (): Promise<WorkbenchRow[]> => request('query', 'scripts.workbench')
  const rows = await workbench()
  assert.deepEqual(rows.map(({ accountRows, ...summary }) => summary), await request('query', 'scripts.list'))
  // Tags are the adapter's own account summary (MAA shows its server and task switches); the rows around them are the host's.
  assert(rows.find(row => row.id === 'arknights')?.accountRows.every(account => Array.isArray(account.tags)))
  const withoutTags = (accounts: AccountRow[]) => accounts.map(({ tags, ...account }) => account)
  assert.deepEqual(Object.fromEntries(rows.map(({ id, accountRows }) => [id, withoutTags(accountRows)])), {
    arknights: [
      { id: 'daily-account', name: '官服备注', enabled: true, plan: '工作日计划' },
      { id: 'secondary-account', name: '备用备注', enabled: false },
    ],
    migrated: [{ id: 'migrated-account', name: '旧账号备注', enabled: true }],
    empty: [],
  })
  assert.doesNotMatch(JSON.stringify(rows), /private-/u)

  const id = 'daily-account'
  const disable = () => request('actions', 'accounts.toggle', { id, enabled: false })
  assert.deepEqual(await Promise.all([disable(), disable()]), [{ id, enabled: false }, { id, enabled: false }])
  const accounts = async () => (await workbench()).find(row => row.id === 'arknights')?.accountRows
  assert.deepEqual(withoutTags((await accounts()) ?? [])[0], { id, name: '官服备注', enabled: false, plan: '工作日计划' })
  assert.equal((await request('actions', 'accounts.toggle', { id })).id, id)
  assert.equal((await accounts())?.[0].enabled, true)
  assert.deepEqual(await request('actions', 'accounts.toggle', { id, enabled: true }), { id, enabled: true })
  assert.equal((await accounts())?.[0].enabled, true)
})

test('queue scope explains blocked entries and links to the configuration that can unblock them', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mas-queue-scope-'))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  t.after(async () => {
    try { await app?.close() } finally { await rm(dataDir, { force: true, recursive: true }) }
  })
  const store = new Store(dataDir)
  try {
    store.put('scripts', { id: 'migrated', name: '旧托管', adapter: 'legacy', enabled: false })
    store.put('scripts', { id: 'stopped', name: '已停用的托管', adapter: 'general', enabled: false })
    store.put('scripts', { id: 'no-accounts', name: '无可用账号', adapter: 'general', enabled: true })
    store.put('scripts', { id: 'unloaded', name: '插件未加载', adapter: 'custom', enabled: true })
    store.put('scripts', { id: 'ready', name: '可执行托管', adapter: 'general', enabled: true, command: process.execPath })
    store.put('accounts', { id: 'old-account', name: '旧账号', scriptId: 'migrated', enabled: false })
    store.put('accounts', { id: 'stopped-account', name: '已停用的账号', scriptId: 'no-accounts', enabled: false })
    store.put('queues', { id: 'old', name: '新队列', mode: 'manual', enabled: false, scriptIds: ['migrated', 'stopped', 'no-accounts', 'unloaded', 'missing'] })
    store.put('queues', { id: 'mixed', name: '部分可运行', mode: 'manual', enabled: false, scriptIds: ['migrated', 'ready'] })
  } finally { store.close() }
  app = await createApp({ dataDir, token })
  const url = `${await serve(app)}/api/ui/v1`
  const page = async (path: string): Promise<Page> => {
    const response = await authorized(`${url}/page?path=${encodeURIComponent(path)}`)
    assert.equal(response.status, 200, path)
    return (await response.json()).page
  }
  const blocked = await page('/queues/new-run/queue/old')
  assert.equal(blocked.components[0].title, '当前队列没有可用托管')
  assert.equal(blocked.components.some(component => component.action === 'runs.start'), false)
  const items = blocked.components.find(component => component.type === 'choices')?.items
  assert(items)
  assert.deepEqual(items.map(item => item.href), ['/scripts/migrated/reconfigure', '/scripts/stopped/edit', '/scripts/no-accounts', '/plugins?plugin=custom', '/queues/old/edit'])
  assert.match(items[0].description ?? '', /旧 AUTO-MAS.*执行插件.*停用.*账号/)
  assert.match(items[1].description ?? '', /托管已停用/)
  assert.match(items[2].description ?? '', /没有启用的账号/)
  assert.match(items[3].description ?? '', /custom.*未加载/)
  assert.match(items[4].description ?? '', /托管已不存在/)
  assert.equal((await page(items[0].href)).id, 'script-reconfigure')
  const mixed = await page('/queues/new-run/queue/mixed')
  assert.equal(mixed.components[0].action, 'runs.start')
  assert.deepEqual(mixed.components[0].initial?.scriptIds, ['ready'])
  assert.equal(mixed.components[1].items?.[0].href, items[0].href)
})

test('queue preflight reports per-account problems and refuses to start a partially valid selection', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mas-queue-preflight-'))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  t.after(async () => {
    try { await app?.close() } finally { await rm(dataDir, { force: true, recursive: true }) }
  })
  const store = new Store(dataDir)
  try {
    store.put('scripts', { id: 'ready', name: '先执行此项', adapter: 'general', enabled: true, command: process.execPath, args: ['-e', 'process.exit(0)'] })
    store.put('scripts', { id: 'bad-command', name: '位置已失效', adapter: 'general', enabled: true, command: join(dataDir, 'missing.exe') })
    store.put('scripts', { id: 'bad-emulator', name: '设备已停用', adapter: 'general', enabled: true, command: process.execPath, emulatorId: 'offline-profile' })
    store.put('emulators', { id: 'offline-profile', name: '离线测试配置', enabled: false })
    store.put('accounts', { id: 'account', scriptId: 'bad-command', enabled: true, name: '测试账号', loginAccount: 'kept-out-of-the-response' })
    store.put('queues', { id: 'main', name: '预检队列', mode: 'manual', scriptIds: ['ready', 'bad-command', 'bad-emulator'], legacy: { source: 'mas' } })
  } finally { store.close() }
  app = await createApp({ dataDir, token })
  const url = `${await serve(app)}/api/ui/v1`
  const call = async (kind: 'actions' | 'query', id: string, input: unknown, expected: number) => {
    const response = await authorized(`${url}/${kind}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, input }),
    })
    const result = await response.json()
    assert.equal(response.status, expected, JSON.stringify(result))
    return result
  }
  const pageResponse = await authorized(`${url}/page?path=${encodeURIComponent('/queues/new-run/queue/main')}`)
  const page: Page = (await pageResponse.json()).page
  assert.equal(pageResponse.status, 200)
  assert(page.components.some(component => component.items?.some(item => item.href === '/environment/emulators/offline-profile/edit' && /停用/u.test(item.description ?? ''))))
  const settings = { kind: 'queue', targetId: 'main' }
  const preflight = (await call('query', 'queues.preflight', settings, 200)).data
  assert.deepEqual(preflight.map((row: { scriptId: string; status: string }) => [row.scriptId, row.status]),
    [['ready', 'ready'], ['bad-command', 'blocked'], ['bad-emulator', 'blocked']])
  assert.equal(preflight[1].accountName, '测试账号')
  assert.doesNotMatch(JSON.stringify(preflight), /kept-out-of-the-response/u)
  const invalid = await call('actions', 'runs.start', { ...settings, scriptIds: ['ready', 'bad-command'] }, 400)
  assert.match(invalid.error, /位置已失效.*脚本程序不存在/u)
  assert.deepEqual((await call('query', 'history.list', {}, 200)).data, [])
  const valid = await call('actions', 'runs.start', { ...settings, scriptIds: ['ready'] }, 200)
  assert.equal(valid.data.id, 'main')
  const schedule = (await call('actions', 'queues.save', {
    id: 'main', name: '预检队列', mode: 'daily', scriptIds: ['ready', 'bad-command', 'bad-emulator'], time: '21:00，09:00', enabled: false,
  }, 200)).data
  assert.equal(schedule.time, '21:00')
  assert.deepEqual(schedule.times, ['21:00', '09:00'])
  assert.deepEqual(schedule.legacy, { source: 'mas' })
  const editorResponse = await authorized(`${url}/page?path=${encodeURIComponent('/queues/main/edit')}`)
  assert.equal((await editorResponse.json()).page.components[0].initial.time, '21:00，09:00')
})
