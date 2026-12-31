import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createApp } from './app.ts'
import { UiRegistry, type Capabilities } from './ui.ts'

// 能力清单与访问令牌（docs/contracts/capabilities.md、tokens.md）。

const password = 'Masc-test-Admin-1!'
type Reply = { status: number; data: any; error?: string; body: any }

async function start(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'masc-capabilities-'))
  const hostToken = randomBytes(24).toString('base64url')
  const app = await createApp({ dataDir: root, token: hostToken, webOrigin: 'https://masc.test' })
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }) })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const { port } = app.server.address() as { port: number }
  const origin = `http://127.0.0.1:${port}`
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply & { response: Response }> => {
    const response = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    const text = await response.text()
    const result = text ? JSON.parse(text) : {}
    return { response, status: response.status, data: result.data, error: result.error, body: result }
  }
  const session = (reply: { response: Response }) => ({ cookie: reply.response.headers.get('set-cookie')!.split(';', 1)[0] })
  const registered = await post('/api/auth/register', { username: 'admin', password }, { authorization: `Bearer ${hostToken}` })
  assert.equal(registered.status, 200, registered.error)
  const caller = (headers: Record<string, string>) => {
    const send = (kind: string) => (id: string, input: unknown = {}) => post(`/api/ui/v1/${kind}`, { id, input }, headers)
    const query = send('query'), act = send('actions')
    return { headers, query, act, page: async (path: string) => (await fetch(`${origin}/api/ui/v1/page?path=${encodeURIComponent(path)}`, { headers })).status,
      must: async (id: string, input: unknown = {}) => { const reply = await act(id, input); assert.equal(reply.status, 200, `${id}: ${reply.error}`); return reply.data } }
  }
  const admin = caller(session(registered))
  const signIn = async (username: string, secret = password) => caller(session(await post('/api/auth', { username, password: secret })))
  const account = async (username: string, level: number) => {
    const { id } = await admin.must('access.account.create', { username, password })
    await admin.must('access.account.level', { userId: id, level: String(level) })
    return { id: id as string, ...await signIn(username) }
  }
  return { root, origin, post, hostToken, admin, caller, signIn, account }
}

test('隐藏或提高等级的页面连同它的操作一起关闭', { timeout: 60_000 }, async t => {
  const app = await start(t)
  const keeper = await app.account('keeper', 3)
  assert.equal((await keeper.query('queues.list')).status, 200)
  await app.admin.must('access.routes.set', { userId: keeper.id, access: 'hidden', routeId: 'page:queues' })
  assert.equal(await keeper.page('/scheduler'), 404)
  assert.equal((await keeper.query('queues.list')).status, 403)
  assert.equal((await keeper.act('queues.run', { id: 'x' })).status, 403)
  assert.equal((await keeper.query('scripts.list')).status, 200, '其他页面不受影响')
  await app.admin.must('access.routes.reset', { userId: keeper.id, routeId: 'page:queues' })
  assert.equal((await keeper.query('queues.list')).status, 200)

  await app.admin.must('access.pages.set', { routeId: 'page:queues', level: '4' })
  assert.equal((await keeper.query('queues.list')).status, 403)
  await app.admin.must('access.pages.reset', { routeId: 'page:queues' })

  // 1、2 级本来就打不开，单独向低等级开放的观察信息照旧。
  const user = await app.account('user', 2)
  assert.equal((await user.query('scheduler.observation')).status, 200)
  assert.equal((await user.query('queues.list')).status, 403)
  // 共用的操作不跟随页面。
  const manager = await app.account('manager', 4)
  await app.admin.must('access.pages.set', { routeId: 'page:plugins', level: '5' })
  assert.equal((await manager.query('plugins.list')).status, 403)
  assert.equal((await manager.query('plugins.detail', { id: 'scheduler' })).status, 200)
})

/** 经反向代理登记的 HTTPS 地址访问。fetch 不能改 Host，用底层请求。 */
function proxied(origin: string, path: string, headers: Record<string, string>, body: unknown) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const request = httpRequest(origin + path, { method: 'POST', headers: { host: 'masc.test', 'x-forwarded-for': '203.0.113.9', 'content-type': 'application/json', ...headers } }, response => {
      let text = ''
      response.on('data', chunk => { text += chunk }).on('end', () => resolve({ status: response.statusCode!, body: JSON.parse(text) }))
    })
    request.on('error', reject).end(JSON.stringify(body))
  })
}

test('访问令牌的权限就是所属账号的权限', { timeout: 60_000 }, async t => {
  const app = await start(t)
  const script = await app.admin.must('scripts.create', { name: 'S', command: process.execPath, args: '["-e","0"]' })
  const a = await app.admin.must('accounts.create', { scriptId: script.id, name: 'A' })
  const b = await app.admin.must('accounts.create', { scriptId: script.id, name: 'B' })
  const user = await app.account('user', 2)
  await app.admin.must('access.hosted.grant', { userId: user.id, scriptId: script.id, accountId: a.id, editable: true, runNow: false })

  assert.match((await user.act('tokens.issue', { name: 'x', lifetime: '30', password: 'wrong' })).error!, /密码不正确/)
  const value: string = await user.must('tokens.issue', { name: '测试', lifetime: '30', password })
  assert.match(value, /^masc_[\w-]{43}$/)
  const token = app.caller({ authorization: `Bearer ${value}` })
  const own = { scriptId: script.id, accountId: a.id }, other = { scriptId: script.id, accountId: b.id }
  for (const who of [user, token]) {
    assert.deepEqual((await who.query('hosted-access.list')).data.map((row: { id: string }) => row.id), [a.id])
    assert.equal((await who.query('hosted-access.overview', own)).status, 200)
    assert.equal((await who.query('hosted-access.overview', other)).status, 403)
    assert.equal((await who.act('hosted-access.run', own)).status, 403)
    assert.equal((await who.query('scripts.list')).status, 403)
    assert.equal(await who.page(`/my-hosted/${a.id}/edit`), 200)
    assert.equal(await who.page(`/my-hosted/${b.id}/edit`), 404)
  }
  // 授权变化立即生效。
  await app.admin.must('access.hosted.editable', { id: `${user.id}:${script.id}:${a.id}`, value: false })
  assert.equal(await token.page(`/my-hosted/${a.id}/edit`), 404)
  await app.admin.must('access.hosted.revoke', { userId: user.id, ...own })
  assert.equal((await token.query('hosted-access.overview', own)).status, 403)

  // 登记的 HTTPS 地址接受访问令牌，不接受宿主令牌。
  const list = { id: 'hosted-access.list' }
  assert.equal((await proxied(app.origin, '/api/ui/v1/query', { authorization: `Bearer ${value}` }, list)).status, 200)
  assert.equal((await proxied(app.origin, '/api/ui/v1/query', { authorization: `Bearer ${app.hostToken}` }, list)).status, 401)

  // 令牌不能签发令牌，可以撤销。
  const refused = await token.act('tokens.issue', { name: 'y', password })
  assert.equal(refused.status, 403)
  assert.match(refused.error!, /本人/)
  const [row] = (await token.query('tokens.list')).data
  assert.equal(row.name, '测试')
  assert(!JSON.stringify(row).includes(value))
  await token.must('tokens.revoke', { id: row.id })
  assert.equal((await token.query('hosted-access.list')).status, 401)
  // 令牌无效时不退回到 Cookie。
  assert.equal((await app.caller({ ...user.headers, authorization: `Bearer ${value}` }).query('hosted-access.list')).status, 401)
  assert.equal((await user.query('hosted-access.list')).status, 200)
})

test('停用、重置密码、总开关和到期使令牌失效', { timeout: 60_000 }, async t => {
  const app = await start(t)
  const user = await app.account('user', 2)
  const issue = async () => app.caller({ authorization: `Bearer ${await app.admin.must('tokens.issue', { userId: user.id, name: 'n', lifetime: 'never', password })}` })
  const token = await issue()
  const status = async () => (await token.query('tokens.list')).status
  assert.equal(await status(), 200)
  await app.admin.must('access.account.toggle', { id: user.id, value: false })
  assert.equal(await status(), 401)
  await app.admin.must('access.account.toggle', { id: user.id, value: true })
  assert.equal(await status(), 200)
  await app.admin.must('tokens.switch', { enabled: false })
  assert.equal(await status(), 401)
  await app.admin.must('tokens.switch', { enabled: true })
  await app.admin.must('access.account.level', { userId: user.id, level: '1' })
  assert.equal(await status(), 401)
  // 提升为管理员前必须确认。
  assert.match((await app.admin.act('access.account.level', { userId: user.id, level: '4' })).error!, /确认风险/)
  await app.admin.must('access.account.level', { userId: user.id, level: '4', acknowledged: true })
  assert.equal(await status(), 200)
  await app.admin.must('access.account.reset-password', { userId: user.id, password: 'Another-pass-2!' })
  assert.equal(await status(), 401)
  // 反复用失效令牌只限制它自己。
  for (let i = 0; i < 10; i++) await status()
  assert.equal(await status(), 429)
  assert.equal((await app.post('/api/auth', { username: 'admin', password })).status, 200)
  const stored = await readFile(join(app.root, 'mas.sqlite')).catch(() => undefined)
  if (stored) assert(!stored.includes(token.headers.authorization.slice(7)))
})

test('管理员令牌也不能做只能本人做的事', { timeout: 60_000 }, async t => {
  const app = await start(t)
  assert.match((await app.admin.act('tokens.issue', { name: 'n', password })).error!, /风险/)
  const token = app.caller({ authorization: `Bearer ${await app.admin.must('tokens.issue', { name: 'n', password, acknowledged: true })}` })
  const user = await app.account('user', 2)
  assert.equal((await token.query('plugins.list')).status, 200)
  for (const [id, input] of [['tokens.issue', { name: 'x', password, acknowledged: true }], ['tokens.switch', { enabled: false }],
    ['access.account.create', { username: 'z', password }], ['access.account.reset-password', { userId: user.id, password }],
    ['plugins.toggle', { id: 'auth', enabled: false }], ['plugins.save', { id: 'auth', config: { username: 'admin', password: 'x' } }]] as const) {
    const reply = await token.act(id, input)
    assert.equal(reply.status, 403, id)
    assert.match(reply.error!, /本人/, id)
  }
  assert.equal((await token.act('access.account.level', { userId: user.id, level: '3' })).status, 409, '等级影响整台主机，要先确认')
  const reveal = await app.post('/api/ui/v1/reveal', { source: 'plugins.secret', input: {} }, token.headers)
  assert.equal(reveal.status, 403)
  assert.match(reveal.error!, /本人/)
  // 4 级本人也不能停用登录认证。
  const manager = await app.account('manager', 4)
  assert.equal((await manager.act('plugins.toggle', { id: 'auth', enabled: false })).status, 403)
  assert.equal((await manager.query('tokens.list', { userId: user.id })).status, 200)
  assert.equal((await user.query('tokens.list', { userId: manager.id })).status, 400)
})

/** 一条返回能力清单的路由，像 MCP 插件那样由宿主交给它调用者的权限。 */
async function withCapabilities(t: TestContext) {
  let ui!: UiRegistry, context!: Parameters<UiRegistry['scope']>[0]
  const scope = UiRegistry.prototype.scope
  UiRegistry.prototype.scope = function (...args) { ui = this; context ??= args[0]; return scope.apply(this, args) }
  const app = await start(t).finally(() => { UiRegistry.prototype.scope = scope })
  ui.route(context, '/capabilities-test', async (_request, response, _data, _actor, access) => {
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(ui.capabilities(access!)))
  }, 2)
  return { ...app, ui, context, capabilities: async (headers: Record<string, string>): Promise<Capabilities> => {
    const response = await fetch(`${app.origin}/capabilities-test`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' })
    assert.equal(response.status, 200)
    return await response.json() as Capabilities
  } }
}

test('能力清单由权限推导，不需要另外授予', { timeout: 60_000 }, async t => {
  const app = await withCapabilities(t)
  const script = await app.admin.must('scripts.create', { name: '托管', command: process.execPath, args: '["-e","0"]' })
  const a = await app.admin.must('accounts.create', { scriptId: script.id, name: 'A' })
  await app.admin.must('accounts.create', { scriptId: script.id, name: 'B' })
  const user = await app.account('user', 2)
  await app.admin.must('access.hosted.grant', { userId: user.id, scriptId: script.id, accountId: a.id, editable: true, runNow: false })
  const ids = (list: Capabilities) => new Set(list.operations.map(item => item.id))

  const own = await app.capabilities(user.headers)
  assert.deepEqual(own.accounts, [{ scriptId: script.id, script: '托管', accountId: a.id, account: 'A', edit: true, run: false }])
  for (const id of ['hosted-access.run', 'accounts.create', 'plans.save', 'my-notifications.list', 'runs.logs', 'tokens.list']) assert(ids(own).has(id), id)
  for (const id of ['scripts.list', 'queues.run', 'accounts.delete', 'plans.delete', 'plugins.save', 'scripts.create', 'access.accounts', 'backup']) assert(!ids(own).has(id), id)
  assert(own.operations.every(item => item.name || item.kind === 'option' || !['query', 'action'].includes(item.kind)), JSON.stringify(own.operations.filter(item => !item.name).map(item => item.id)))
  assert(!own.pages.some(page => page.id === 'plugins'))

  // 令牌与本人相同，只少了必须本人做的事。
  const token = { authorization: `Bearer ${await user.must('tokens.issue', { name: 'n', password })}` }
  const viaToken = await app.capabilities(token)
  assert.deepEqual([...ids(own)].filter(id => !ids(viaToken).has(id)), ['tokens.issue'])

  const keeper = await app.account('keeper', 3)
  const steward = await app.capabilities(keeper.headers)
  assert.equal(steward.accounts, 'all')
  assert(ids(steward).has('queues.run') && ids(steward).has('scripts.create') && !ids(steward).has('plugins.load'))
  await app.admin.must('access.routes.set', { userId: keeper.id, access: 'hidden', routeId: 'page:queues' })
  assert(!ids(await app.capabilities(keeper.headers)).has('queues.run'))

  const all = await app.capabilities(app.admin.headers)
  const find = (id: string) => all.operations.find(item => item.id === id && item.kind !== 'query')!
  assert.equal(find('accounts.delete').effect, 'destructive')
  assert.equal(find('plugins.load').effect, 'host')
  assert.deepEqual(find('accounts.delete').params, { type: 'object', properties: { id: { type: 'string', description: '账号 ID' } }, required: ['id'] })
  assert.equal(all.operations.find(item => item.id === 'updates.source' && item.kind === 'query')?.effect ?? 'read', 'read')
  assert.equal((find('history.clear').params as { properties: Record<string, { default?: unknown }> }).properties.days.default, 30)
  // 密码字段不带默认值，清单里没有密文源。
  assert(!JSON.stringify(all).includes('"plugins.secret"'))
  if (process.env.CAPABILITIES_OUT) await writeFile(process.env.CAPABILITIES_OUT, JSON.stringify({ own, steward, all }, null, 1))
})

test('令牌做无法撤销的事要先确认，操作都有记录', { timeout: 60_000 }, async t => {
  const app = await withCapabilities(t)
  const script = await app.admin.must('scripts.create', { name: '托管', command: process.execPath, args: '["-e","0"]' })
  const a = await app.admin.must('accounts.create', { scriptId: script.id, name: 'A' })
  const b = await app.admin.must('accounts.create', { scriptId: script.id, name: 'B' })
  const token = app.caller({ authorization: `Bearer ${await app.admin.must('tokens.issue', { name: 'Agent', password, acknowledged: true })}` })
  const call = (input: unknown, confirmation?: string) => app.post('/api/ui/v1/actions', { id: 'accounts.delete', input, confirmation }, token.headers)

  const asked = await call({ id: a.id })
  assert.equal(asked.status, 409)
  const { code, ...shown } = asked.body.confirmation
  assert.equal(shown.name, '删除账号')
  assert.match(shown.description, /不能恢复/)
  assert.deepEqual(shown.targets, [{ label: '托管', value: '托管' }, { label: '账号', value: 'A' }])
  assert((await app.admin.query('accounts.list', { scriptId: script.id })).data.some((row: { id: string }) => row.id === a.id))
  // 换了对象、换了令牌、重复使用都无效。
  assert.match((await call({ id: b.id }, code)).error!, /确认码无效/)
  assert.match((await call({ id: a.id }, code)).error!, /确认码无效/)
  const other = await app.admin.must('tokens.issue', { name: '另一个', password, acknowledged: true })
  const next = (await call({ id: a.id })).body.confirmation.code
  assert.equal((await app.post('/api/ui/v1/actions', { id: 'accounts.delete', input: { id: a.id }, confirmation: next }, { authorization: `Bearer ${other}` })).status, 409)
  assert.equal((await call({ id: a.id }, next)).status, 200)
  assert.equal((await call({ id: a.id }, next)).status, 409)
  // 本人在网页上不经过这一步，普通修改也不用确认。
  assert.equal((await token.act('accounts.toggle', { id: b.id, value: false })).status, 200)
  assert.equal((await app.admin.act('accounts.delete', { id: b.id })).status, 200)

  const user = await app.account('user', 2)
  assert.equal((await user.query('scripts.list')).status, 403)
  assert.equal((await user.query('scripts.list')).status, 403)
  assert.equal((await app.admin.act('scripts.create', { name: '', adapter: 'none', password: 'super-secret-value' })).status, 400)
  const rows = (await app.admin.query('operation-records.list')).data as Record<string, string>[]
  const deleted = rows.filter(row => row.operation === 'accounts.delete')
  assert.deepEqual(deleted.map(row => [row.result, row.token]), [['成功', ''], ['失败', 'Agent'], ['成功', 'Agent'], ['失败', '另一个'], ['等待确认', 'Agent'], ['失败', 'Agent'], ['失败', 'Agent'], ['等待确认', 'Agent']])
  assert.equal(rows.filter(row => row.who === 'user' && row.result === '已拒绝').length, 1, '短时间内重复的拒绝只记一次')
  assert(!JSON.stringify(rows).includes('super-secret-value') && !JSON.stringify(rows).includes(password))
  assert(rows.find(row => row.operation === 'scripts.create' && row.result === '失败')!.fields.includes('password'))
  const own = (await user.query('operation-records.list')).data as Record<string, string>[]
  assert(own.length > 0 && own.every(row => row.who === 'user'))
  assert.equal((await user.act('operation-records.clear', { confirmed: true })).status, 403)
  assert.equal((await token.act('operation-records.clear', { confirmed: true })).status, 403)
  await app.admin.must('operation-records.clear', { confirmed: true })
  assert.equal((await user.query('operation-records.list')).data.length, 0)
})

test('手动启动的运行记录发起者', { timeout: 60_000 }, async t => {
  const app = await start(t)
  const script = await app.admin.must('scripts.create', { name: '托管', command: process.execPath, args: '["-e","0"]' })
  const account = await app.admin.must('accounts.create', { scriptId: script.id, name: 'A' })
  const token = app.caller({ authorization: `Bearer ${await app.admin.must('tokens.issue', { name: 'Agent', password, acknowledged: true })}` })
  await token.must('runs.start', { kind: 'script', targetId: script.id })
  let runs: any[] = []
  for (let i = 0; i < 100 && !runs[0]?.finished; i++) {
    await new Promise(resolve => setTimeout(resolve, 100))
    runs = (await app.admin.query('history.list')).data
  }
  assert.equal(runs[0].initiator.username, 'admin')
  assert.equal(runs[0].initiator.token.name, 'Agent')
  // 账号的主人看不到是谁启动的。
  const user = await app.account('user', 2)
  await app.admin.must('access.hosted.grant', { userId: user.id, scriptId: script.id, accountId: account.id })
  const seen = (await user.query('history.list')).data
  assert(seen.length && !JSON.stringify(seen).includes('Agent'))
})
