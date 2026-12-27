import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Loader } from '@cordisjs/loader'
import { WebSocket } from 'ws'
import { createApp } from './app.ts'
import { primaryAccountId } from './auth.ts'

// 权限服务和界面注册表重建期间，有效会话不能被判为未登录（docs/contracts/access.md）。
// createApp 不暴露 Cordis 上下文，这里装一个只依赖 loader 的探针插件拿到它，再直接停用、启用或重启对应插件。

const probeKey = 'masc-test-access-probe'
const pending = Symbol('pending')

async function start(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'masc-access-reload-'))
  const token = randomBytes(24).toString('base64url')
  const bearer = { authorization: `Bearer ${token}` }
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  t.after(async () => {
    try { await app?.close() } finally {
      delete (globalThis as Record<string, unknown>)[probeKey]
      await rm(root, { recursive: true, force: true })
    }
  })
  app = await createApp({ dataDir: root, token })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const address = app.server.address()
  assert(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  const api = `${origin}/api/ui/v1`
  const registered = await fetch(`${origin}/api/auth/register`, {
    method: 'POST', headers: { ...bearer, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'Masc-test-Admin-1!' }),
  })
  assert.equal(registered.status, 200, await registered.clone().text())
  // 注册返回的会话是普通登录账号，要经权限服务认身份；可信令牌不经过它。
  const cookie = registered.headers.get('set-cookie')!.split(';', 1)[0]
  const call = async (kind: 'query' | 'actions', id: string, input?: unknown) => {
    const response = await fetch(`${api}/${kind}`, {
      method: 'POST', headers: { ...bearer, 'content-type': 'application/json' }, body: JSON.stringify({ id, input }),
    })
    const result = await response.json()
    assert.equal(response.status, 200, JSON.stringify(result))
    return result.data
  }
  await writeFile(join(root, 'plugins', 'access-probe.mjs'), `export default { name: 'access-probe', inject: ['loader'], apply(ctx) {
    globalThis[${JSON.stringify(probeKey)}] = ctx.get('loader')
  } }`)
  const plugin = await call('actions', 'plugins.install', { name: 'Access probe', source: 'access-probe.mjs', trusted: true })
  await call('actions', 'plugins.toggle', { id: plugin.id, enabled: true })
  const loader = (globalThis as Record<string, unknown>)[probeKey] as Loader | undefined
  assert(loader, '探针插件没有拿到 loader')
  const entryOf = (name: string) => {
    for (const entry of loader.entries()) if (entry.options.name === name) return entry
    assert.fail(`找不到插件条目 ${name}`)
  }
  const setDisabled = async (name: string, disabled: boolean) => {
    await loader.update(entryOf(name).id, { disabled })
    await loader.await()
  }
  // loader.ctx 是根上下文，和宿主判断服务是否就绪用的是同一个。
  const service = (name: string) => loader.ctx.get(name)
  const pages = (headers: Record<string, string> = { cookie }) => fetch(`${api}/pages`, { headers })
  return { origin, api, bearer, cookie, call, pages, entryOf, setDisabled, service }
}

async function settled<T>(promise: Promise<T>, ms: number) {
  return Promise.race([promise, delay(ms).then(() => pending)])
}

test('有效会话在认证插件停用和重启期间不掉登录', { timeout: 30_000 }, async t => {
  const app = await start(t)
  assert.equal((await app.pages()).status, 200)

  // 认证插件卸载的空窗：权限服务不随它卸载，有效会话立即照常通过。
  await app.setDisabled('auth', true)
  try {
    assert.equal(app.service('mas.auth'), undefined)
    assert(app.service('mas.access'), '认证插件卸载不应带走权限服务')
    const during = await app.pages()
    assert.equal(during.status, 200, await during.text())
  } finally { await app.setDisabled('auth', false) }
  assert.equal((await app.pages()).status, 200)

  // 真实重启路径：重载请求进行中不断发请求，一次 401 都不能有。
  const statuses: number[] = []
  let reloading = true
  const hammer = (async () => {
    while (reloading) statuses.push((await app.pages()).status)
  })()
  await app.call('actions', 'plugins.reload', { id: 'auth' })
  reloading = false
  await hammer
  assert(!statuses.includes(401), `重载期间出现 401：${statuses.join(',')}`)
  assert.equal((await app.pages()).status, 200)
})

for (const [id, label] of [['storage', '配置存储'], ['webui', '控制台']] as const) {
  test(`有效会话在${label}插件停用和重启期间等服务回来再判身份`, { timeout: 30_000 }, async t => {
    const app = await start(t)
    assert.equal((await app.pages()).status, 200)
    const socket = new WebSocket(app.api.replace('http:', 'ws:') + '/events', { headers: { cookie: app.cookie } })
    t.after(() => socket.terminate())
    await once(socket, 'open')
    let closed: number | undefined
    socket.on('close', code => { closed = code })

    // 服务停在空窗里：请求挂起等待，不回 401；服务回来后按原身份通过。
    await app.setDisabled(id, true)
    let request: Promise<Response> | undefined
    try {
      assert(!app.service('mas.access') || !app.service('mas.ui'), '停用后权限服务或界面注册表应已卸载')
      request = app.pages()
      assert.equal(await settled(request, 500), pending, '服务重建中的请求应等待，而不是立即回应')
    } finally { await app.setDisabled(id, false) }
    const response = await request!
    assert.equal(response.status, 200, await response.text())
    assert.equal(closed, undefined, '服务重建期间事件连接不应被关闭')

    // 真实重启路径：重载请求进行中不断发请求，一次 401 都不能有。
    const statuses: number[] = []
    let reloading = true
    const hammer = (async () => {
      while (reloading) statuses.push((await app.pages()).status)
    })()
    await app.call('actions', 'plugins.reload', { id })
    reloading = false
    await hammer
    assert(!statuses.includes(401), `重载期间出现 401：${statuses.join(',')}`)
    assert.equal((await app.pages()).status, 200)
    await delay(400)
    assert.equal(closed, undefined, '重载后事件连接不应被关闭')
  })
}

test('服务一直回不来时返回 503 而不是 401', { timeout: 30_000 }, async t => {
  const app = await start(t)
  await app.setDisabled('storage', true)
  try {
    const started = Date.now()
    const response = await app.pages()
    assert.equal(response.status, 503, await response.text())
    // 宿主最多等 10 秒才放弃。
    assert(Date.now() - started >= 9_000, `过早放弃等待：${Date.now() - started}ms`)
  } finally { await app.setDisabled('storage', false) }
  assert.equal((await app.pages()).status, 200)
})

test('已登录但无权预览所指账号时返回 403，未登录预览仍是 401', { timeout: 30_000 }, async t => {
  const app = await start(t)
  const preview = (target: string, headers: Record<string, string>) => app.pages({ ...headers, 'x-mas-preview': target })
  // 超级管理员是 5 级，只能预览比自己低的账号。
  const own = await preview(primaryAccountId, { cookie: app.cookie })
  assert.equal(own.status, 403, await own.text())
  const trusted = await preview(primaryAccountId, app.bearer)
  assert.equal(trusted.status, 403, await trusted.text())
  // 未保存等级的账号按 2 级算，可以预览。
  assert.equal((await preview('masc-test-user', { cookie: app.cookie })).status, 200)
  // 查询和操作接口同样按 403 拒绝。
  const query = await fetch(`${app.api}/query`, {
    method: 'POST', headers: { cookie: app.cookie, 'x-mas-preview': primaryAccountId, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'plugins.list' }),
  })
  assert.equal(query.status, 403, await query.text())
  assert.equal((await preview(primaryAccountId, {})).status, 401)
  assert.equal((await preview('masc-test-user', { cookie: 'masc-test=invalid' })).status, 401)
})
