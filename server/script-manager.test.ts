import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { AdapterCatalog, runtimeAdapters, type AdapterSpec } from './adapters.ts'
import { createApp } from './app.ts'
import type { Run } from './execution.ts'
import { ScriptManager } from './script-manager.ts'
import { startStorage } from './storage-runtime.ts'
import type { Page } from './ui.ts'

/** A database in a temporary directory and a script manager over `adapters`, both closed when the test ends. */
async function fixture(t: TestContext, prefix: string, adapter: AdapterSpec, associations?: Parameters<typeof ScriptManager.create>[2]) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const storage = await startStorage(root)
  const adapters = new AdapterCatalog()
  adapters.register(adapter)
  const scripts = await ScriptManager.create(storage.database, adapters, associations)
  t.after(async () => {
    try {
      scripts.dispose()
      await storage.close()
    } finally { await rm(root, { recursive: true, force: true }) }
  })
  return { root, database: storage.database, scripts }
}

const token = 'script-manager-test-token'

/** Listens on a free port and registers the super admin. `send` carries the bearer token, which the console trusts as an administrator. */
async function serve(app: Awaited<ReturnType<typeof createApp>>) {
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const address = app.server.address()
  assert(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  const send = (path: string, init: RequestInit = {}) => fetch(origin + path, { ...init,
    headers: { authorization: `Bearer ${token}`, ...init.body ? { 'content-type': 'application/json' } : {}, ...init.headers as Record<string, string> } })
  const registered = await send('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'Masc-test-Admin-1!' }) })
  assert.equal(registered.status, 200, await registered.text())
  return { origin, send }
}

test('one-off overrides are validated and leave saved script and account unchanged', async t => {
  const { scripts } = await fixture(t, 'mas-script-manager-', runtimeAdapters[0])
  const saved = await scripts.save({ name: 'Daily', command: process.execPath, args: ['saved'] })
  const account = scripts.listAccounts(saved.id)[0]
  await scripts.saveAccount({ id: account.id, scriptId: saved.id, name: account.name, args: ['account'] })

  const once = await scripts.snapshot(saved.id, { accountId: account.id, config: { args: ['once'] }, params: { timeoutSeconds: 12 } })
  assert.equal(once.id, saved.id)
  assert.equal(once.adapter, saved.adapter)
  assert.equal(once.accountId, account.id)
  assert.equal(once.name, 'Daily · 默认账号')
  assert.equal(once.command, process.execPath)
  assert.deepEqual(once.args, ['once', 'account'])
  assert.equal(once.timeoutSeconds, 12)
  assert.deepEqual(scripts.get(saved.id)?.args, ['saved'])
  assert.deepEqual(scripts.listAccounts(saved.id)[0].args, ['account'])
  assert.equal(scripts.get(saved.id)?.timeoutSeconds, undefined)

  await assert.rejects(scripts.snapshot(saved.id, { config: { name: 'Another' } }), /临时覆盖/)
  await assert.rejects(scripts.snapshot(saved.id, { config: { command: 'another.exe' } }), /临时覆盖/)
  await assert.rejects(scripts.snapshot(saved.id, { params: { env: {} } }), /临时执行参数/)
  await assert.rejects(scripts.snapshot(saved.id, { params: { args: ['a', 3] } }), /启动参数/)
  await assert.rejects(scripts.snapshot(saved.id, { accountId: 'unrelated' }), /账号/)
})

test('optional association managers do not gate reads or unlinking stored scripts', async t => {
  const profile = { id: 'device', name: 'Emulator', kind: 'adb', enabled: true, timeoutSeconds: 60, address: '127.0.0.1:5555' }
  let available = true
  const emulators = { get: (id: string) => id === profile.id ? profile : undefined }
  const games = { get: () => undefined }
  const { database, scripts } = await fixture(t, 'mas-script-association-', runtimeAdapters[0], {
    environment: () => available ? { emulators, games } : undefined,
  })

  // The stored reference is checked by the database whether or not the environment plugin is loaded.
  await database.put('emulators', profile)
  await database.put('scripts', { id: 'old', name: 'Old script', adapter: 'general', command: process.execPath })
  const previous = scripts.get('old')!
  assert.notEqual(scripts.prepareRun(previous), previous)
  const input = { id: previous.id, name: previous.name, command: previous.command }
  await assert.rejects(scripts.save({ ...input, emulatorId: 'unknown' }), /模拟器/)
  const linked = await scripts.save({ ...input, emulatorId: profile.id })
  const snapshot = scripts.prepareRun(linked)
  assert.deepEqual(snapshot.target?.emulator, profile)
  assert.notEqual(snapshot.target?.emulator, profile)
  assert.equal((await database.get('scripts', linked.id))?.target, undefined)

  available = false
  assert.equal(scripts.list()[0].emulatorId, profile.id)
  assert.equal((await scripts.save(input)).emulatorId, profile.id)
  assert.equal((await scripts.save({ ...input, emulatorId: '' })).emulatorId, undefined)
  assert.equal((await database.get('scripts', linked.id))?.emulatorId, undefined)
})

test('a one-off launch can override a JSON field with structured input', async t => {
  const parsed = (value: unknown) => typeof value === 'string' ? JSON.parse(value) : value
  const jsonInput: AdapterSpec = {
    id: 'json-input', title: 'JSON 输入', description: '带一个 JSON 字段的专项', isolation: { mode: 'arguments' },
    scriptFields: [{ key: 'label', label: '名称', kind: 'text' }, { key: 'payload', label: '输入', kind: 'json' }],
    prepare: input => ({ label: input.label, payload: parsed(input.payload) }),
    async run() {},
  }
  const { scripts } = await fixture(t, 'mas-script-json-input-', jsonInput)
  const saved = await scripts.save({ name: 'Workflow', adapter: 'json-input', label: 'kept', payload: '{"saved":true}' })
  const snapshot = await scripts.snapshot(saved.id, { config: { payload: { values: [1, true] } } })
  assert.deepEqual(snapshot.adapterConfig, { label: 'kept', payload: { values: [1, true] } })
  assert.deepEqual(scripts.get(saved.id)?.adapterConfig?.payload, { saved: true })
})

test('the existing browser API uses declared association options and one-off launch overrides', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-script-api-'))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    app = await createApp({ dataDir: root, token })
    const { send } = await serve(app)
    const api = '/api/ui/v1'

    const page = await send(`${api}/page?path=/scripts/new/general`)
    assert.equal(page.status, 200)
    const descriptor = (await page.json()).page as Page
    const fields = descriptor.components[0].fields ?? []
    assert.equal(fields.find(field => field.key === 'emulatorId')?.source, 'emulators.options')
    assert.equal(fields.find(field => field.key === 'gameId')?.source, 'games.options')

    const call = async <T>(kind: 'actions' | 'query', id: string, input: unknown): Promise<T> => {
      const response = await send(`${api}/${kind}`, { method: 'POST', body: JSON.stringify({ id, input }) })
      const result = await response.json()
      assert.equal(response.status, 200, JSON.stringify(result))
      return result.data
    }
    const args = (label: string) => ['-e', `console.log(${JSON.stringify(label)})`]
    const { id } = await call<{ id: string }>('actions', 'scripts.create', { name: 'API test', command: process.execPath, args: args('saved') })

    async function launch(input: unknown) {
      const started = await call<Run>('actions', 'scripts.run', input)
      assert.equal(started.scriptId, id)
      for (let attempt = 0; attempt < 100; attempt++) {
        const [run] = await call<Run[]>('query', 'history.list', { id: started.id })
        if (run && run.status !== 'running') {
          assert.equal(run.status, 'success', run.error)
          return call<string[]>('query', 'runs.logs', { id: started.id })
        }
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.fail('任务未在测试时限内结束')
    }

    assert((await launch({ id, overrides: { params: { args: args('once') } } })).includes('once'))
    assert((await launch({ id })).includes('saved'))
  } finally {
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
})
