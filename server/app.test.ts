import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { createApp } from './app.ts'
import { Store } from './storage.ts'

// 新数据目录先要注册超级管理员才能调用接口。注册后可信令牌按管理员访问，测试的请求都带上它。
async function registerAdmin(origin: string, token: string) {
  const headers = { authorization: `Bearer ${token}` }
  const response = await fetch(`${origin}/api/auth/register`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'Masc-test-Admin-1!' }),
  })
  assert.equal(response.status, 200, await response.text())
  return headers
}

test('browser API can persist a script, run it, and retrieve its result without Electron', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cordis-mas-'))
  const token = randomBytes(24).toString('base64url')
  const app = await createApp({ dataDir: root, token })
  try {
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    const address = app.server.address()
    assert(address && typeof address === 'object')
    const origin = `http://127.0.0.1:${address.port}`
    const route = '/api/ui/v1'
    const headers = await registerAdmin(origin, token)
    const send = async (kind: string, id: string, input?: unknown) => {
      const response = await fetch(`${origin}${route}/${kind}`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ id, input }),
      })
      const result = await response.json()
      assert.equal(response.status, 200, JSON.stringify(result))
      return result.data
    }
    const pages = await (await fetch(origin + route + '/pages', { headers })).json()
    assert(pages.pages.some((page: { id: string }) => page.id === 'scripts'))
    const script = await send('actions', 'scripts.create', {
      name: 'Smoke test', command: process.execPath, args: JSON.stringify(['-e', 'console.log("MAS smoke complete")']),
    })
    const run = await send('actions', 'scripts.run', { id: script.id })
    let history = []
    for (let check = 0; check < 100; check++) {
      history = await send('query', 'history.list')
      if (history[0]?.status === 'success') break
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    assert.equal(history[0]?.id, run.id)
    assert.equal(history[0]?.status, 'success')
    assert.match((await send('query', 'runs.logs', { id: run.id })).join('\n'), /MAS smoke complete/)
    await send('actions', 'plugins.toggle', { id: 'home', enabled: false })
    const updated = await (await fetch(origin + route + '/pages', { headers })).json()
    assert(!updated.pages.some((page: { id: string }) => page.id === 'dashboard'))
    const systemPlugins = await send('query', 'plugins.list')
    assert(systemPlugins.some((item: { packageName: string; group: string }) => item.packageName === '@auto-mas/auto-mas-plugin-scheduler' && item.group === 'workspace'))
    assert(systemPlugins.some((item: { id: string; packageName: string }) => item.id === 'maa' && item.packageName === '@auto-mas/auto-mas-plugin-adapter-maa'))
    assert(systemPlugins.some((item: { id: string; packageName: string }) => item.id === 'notifications' && item.packageName === '@auto-mas/auto-mas-plugin-notification-webhook'))
    const scheduler = await send('query', 'plugins.detail', { id: 'scheduler' })
    assert.equal(scheduler.schema.type, 'intersect')
    await send('actions', 'plugins.save', { id: 'scheduler', config: { checkIntervalMs: 1250, startupQueues: 'skip', excludedStartupQueues: ['out'] } })
    assert.equal((await send('query', 'plugins.detail', { id: 'scheduler' })).config.checkIntervalMs, 1250)
    await writeFile(join(root, 'plugins', 'smoke.mjs'), `import Schema from ${JSON.stringify(import.meta.resolve('schemastery'))}
    export const Config = Schema.object({prefix:Schema.array(Schema.string()).default(['!']), password:Schema.string().role('secret').default('SECRET-MARKER')})
    export default { inject: ['mas.ui'], apply(ctx, config) {
      if (config.prefix.includes('reject')) throw new Error('Failed to initialize: ' + config.password)
      ctx.get('mas.ui').scope(ctx, {id: 'external-smoke', title: 'Smoke extension', components:[]}, {'smoke.config': () => ({prefix: config.prefix, ready: config.password === 'SECRET-MARKER'})})
    } }`)
    const plugin = await send('actions', 'plugins.install', { name: 'Smoke extension', source: 'smoke.mjs', trusted: true })
    await send('actions', 'plugins.toggle', { id: plugin.id })
    assert((await (await fetch(origin + route + '/pages', { headers })).json()).pages.some((page: { id: string }) => page.id === 'external-smoke'))
    const schema = await send('query', 'plugins.detail', { id: plugin.id })
    assert.equal(schema.schema.dict.prefix.type, 'array')
    assert.doesNotMatch(JSON.stringify(schema), /SECRET-MARKER/)
    await send('actions', 'plugins.save', { id: plugin.id, config: { prefix: ['?'] } })
    assert.deepEqual(await send('query', 'smoke.config'), { prefix: ['?'], ready: true })
    await send('actions', 'plugins.save', { id: plugin.id, config: { prefix: ['#'], password: 'NEW-MARKER' } })
    await send('actions', 'plugins.save', { id: plugin.id, config: { prefix: ['%'], password: '' } })
    assert.deepEqual(await send('query', 'smoke.config'), { prefix: ['%'], ready: false })
    assert.doesNotMatch(JSON.stringify(await send('query', 'plugins.detail', { id: plugin.id })), /NEW-MARKER/)
    const rejected = await fetch(origin + route + '/actions', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'plugins.save', input: { id: plugin.id, config: { prefix: ['reject'], password: 'REJECTED-MARKER' } } }) })
    assert.equal(rejected.status, 400)
    assert.doesNotMatch(await rejected.text(), /REJECTED-MARKER/)
    assert.deepEqual(await send('query', 'smoke.config'), { prefix: ['%'], ready: false })
    await send('actions', 'plugins.uninstall', { id: plugin.id })
    assert(!(await (await fetch(origin + route + '/pages', { headers })).json()).pages.some((page: { id: string }) => page.id === 'external-smoke'))
    const backup = await (await fetch(origin + route + '/download/backup', { headers })).json()
    assert.equal(backup.data.scripts[0].id, script.id)
    assert.equal((await send('actions', 'backup.restore', { file: JSON.stringify(backup), confirmed: true })).inserted.scripts, 0)
    const modulePath = join(root, 'smoke-node.mjs')
    await writeFile(modulePath, 'export default ({ input }) => ({ value: input.value + 1 })')
    const node = await send('actions', 'scripts.create', { name: 'Node module', adapter: 'node-module', modulePath, nodeInput: '{"value":8}' })
    const queue = await send('actions', 'queues.save', { name: 'Workflow queue', scriptIds: [node.id] })
    await send('actions', 'queues.run', { id: queue.id })
    let nodeRun
    for (let check = 0; check < 100; check++) {
      nodeRun = (await send('query', 'history.list')).find((entry: { scriptId: string }) => entry.scriptId === node.id)
      if (nodeRun && nodeRun.status !== 'running') break
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    assert.equal(nodeRun?.status, 'success', JSON.stringify(nodeRun))
    assert.deepEqual(JSON.parse((await send('query', 'runs.output', { id: nodeRun.id })).join('\n')), { value: 9 })
    const stages = await send('query', 'runs.timeline', { id: nodeRun.id })
    assert(stages.some((row: { stage: string; status: string }) => row.stage === 'emulator' && row.status === 'skipped'))
    assert(stages.some((row: { stage: string; status: string }) => row.stage === 'finish-task' && row.status === 'completed'))
    // MCP 以登录账号的身份使用控制台，宿主令牌没有账号，被拒绝（docs/contracts/tokens.md）；用给管理员签发的访问令牌。
    const listTools = (authorization: string) => fetch(origin + '/mcp', {
      method: 'POST', headers: { authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    assert.equal((await listTools(headers.authorization)).status, 403)
    const signedIn = await fetch(origin + '/api/auth', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'Masc-test-Admin-1!' }),
    })
    assert.equal(signedIn.status, 200, await signedIn.clone().text())
    const issued = await fetch(origin + '/api/ui/v1/actions', {
      method: 'POST', headers: { cookie: signedIn.headers.get('set-cookie')!.split(';', 1)[0], 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'tokens.issue', input: { name: 'MCP', lifetime: '30', password: 'Masc-test-Admin-1!', acknowledged: true } }),
    })
    const issuedBody = await issued.json()
    assert.equal(issued.status, 200, JSON.stringify(issuedBody))
    const mcp = await listTools(`Bearer ${issuedBody.data}`)
    assert.equal(mcp.status, 200)
    assert((await mcp.json()).result.tools.some((tool: { name: string }) => tool.name === 'list_scripts'))
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('an unreadable plugin configuration does not block the console from starting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'masc-unreadable-config-'))
  try {
    const store = new Store(root)
    try { store.put('plugin-config', { id: 'scheduler', secret: { version: 1, nonce: '', cipher: '', tag: '' } }) }
    finally { store.close() }
    const token = randomBytes(24).toString('base64url')
    const app = await createApp({ dataDir: root, token })
    try {
      app.server.listen(0, '127.0.0.1')
      await once(app.server, 'listening')
      const address = app.server.address()
      assert(address && typeof address === 'object')
      const headers = await registerAdmin(`http://127.0.0.1:${address.port}`, token)
      const result = await fetch(`http://127.0.0.1:${address.port}/api/ui/v1/query`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'plugins.detail', input: { id: 'scheduler' } }),
      })
      assert.equal(result.status, 200)
      assert.equal((await result.json()).data.status, '配置不可读')
    } finally { await app.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('single process owns the data directory until its storage closes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cordis-mas-lock-'))
  try {
    const first = new Store(root)
    try { assert.throws(() => new Store(root), /已有 MASuzuran 后端/) } finally { first.close() }
    new Store(root).close()
  } finally { await rm(root, { recursive: true, force: true }) }
})
