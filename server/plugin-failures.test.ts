import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Schemastery from 'schemastery'
import { createApp } from './app.ts'
import { failureReason } from './plugin-failures.ts'
import { describeSchema } from './schema.ts'

// 插件载入或启动出错的原因：打码后记进系统日志，4 级及以上在插件详情里看到（docs/plugin-development.md）。

test('出错原因去掉配置密钥、链接里的账号和带名字的凭据', () => {
  const schema = describeSchema(Schemastery.object({ note: Schemastery.string(), apiKey: Schemastery.string().role('secret') }))
  const config = { note: 'shown-note', apiKey: 'sk-private-key' }
  const reason = failureReason(new Error([
    'note shown-note key sk-private-key',
    'url https://alice:private-url@example.com/x',
    'Authorization: Bearer private-bearer',
    'token=private-token password: private-password cdk=private-cdk',
  ].join(' ')), config, schema)
  assert.doesNotMatch(reason, /sk-private-key|private-url|alice|private-bearer|private-token|private-password|private-cdk/)
  assert.match(reason, /shown-note/, '页面上本来就看得到的配置不打码')
  assert.match(reason, /https:\/\/\*{6}@example\.com/)
  assert.match(reason, /token=\*{6}/)
  // 没有配置声明时分不清哪些是密钥，配置里的字符串全部打码。
  assert.doesNotMatch(failureReason(new Error('note shown-note'), config), /shown-note/)
})

test('出错原因带上原因链和聚合错误，去掉控制字符并限制长度', () => {
  const inner = new Error('inner sk-private-key')
  const reason = failureReason(new Error('outer', { cause: new AggregateError([inner, new Error('second\u001b[31m')], 'many') }), { key: 'sk-private-key' })
  assert.match(reason, /^outer（原因：many；inner .+；second\[31m）$/u)
  assert.doesNotMatch(reason, /sk-private-key|\u001b/u)
  const long = failureReason(new Error('x'.repeat(700)))
  assert.equal(long.length, 601)
  assert(long.endsWith('…'))
  assert.equal(failureReason(new Error('')), 'Error')
  assert.equal(failureReason(new Error('\u0007 ')), '未提供错误信息')
  assert.equal(failureReason('plain text'), 'plain text')
  // 按名字打码到拼接处为止，后面的原因链和其他错误留着。
  assert.equal(failureReason(new Error('token=abc', { cause: new Error('上游拒绝 x') })), 'token=****** （原因：上游拒绝 x）')
  assert.equal(failureReason(new AggregateError([new Error('下一条')], 'password=abc')), 'password=****** ；下一条')
  assert.doesNotMatch(failureReason(new Error('无效 token=', { cause: new Error('private-split') })), /private-split/)
})

const schemaKey = 'masc-test-plugin-failures-schema'
const failKey = 'masc-test-plugin-failures-fail'
const password = 'Masc-test-Admin-1!'

async function start(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'masc-plugin-failures-'))
  const token = randomBytes(24).toString('base64url')
  // 本地插件不在仓库里，读不到 schemastery，测试把同一份 Schema 递过去。
  ;(globalThis as Record<string, unknown>)[schemaKey] = Schemastery
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  t.after(async () => {
    try { await app?.close() } finally {
      delete (globalThis as Record<string, unknown>)[schemaKey]
      delete (globalThis as Record<string, unknown>)[failKey]
      await rm(root, { recursive: true, force: true })
    }
  })
  app = await createApp({ dataDir: root, token })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const { port } = app.server.address() as { port: number }
  const origin = `http://127.0.0.1:${port}`
  const post = async (path: string, body: unknown, headers: Record<string, string>) => {
    const response = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    const text = await response.text()
    return { response, status: response.status, text, ...(text ? JSON.parse(text) : {}) as { data?: any; error?: string } }
  }
  const session = (reply: { response: Response }) => ({ cookie: reply.response.headers.get('set-cookie')!.split(';', 1)[0] })
  const registered = await post('/api/auth/register', { username: 'admin', password }, { authorization: `Bearer ${token}` })
  assert.equal(registered.status, 200, registered.error)
  const caller = (headers: Record<string, string>) => ({
    query: (id: string, input: unknown = {}) => post('/api/ui/v1/query', { id, input }, headers),
    act: (id: string, input: unknown = {}) => post('/api/ui/v1/actions', { id, input }, headers),
    must: async (id: string, input: unknown = {}) => {
      const reply = await post('/api/ui/v1/actions', { id, input }, headers)
      assert.equal(reply.status, 200, `${id}: ${reply.error}`)
      return reply.data
    },
  })
  const admin = caller(session(registered))
  const account = async (username: string, level: number) => {
    const { id } = await admin.must('access.account.create', { username, password })
    await admin.must('access.account.level', { userId: id, level: String(level) })
    return caller(session(await post('/api/auth', { username, password }, {})))
  }
  return { root, admin, account }
}

test('插件启动出错时原因打码后进系统日志和 4 级详情，3 级看不到，成功启动后清掉', { timeout: 60_000 }, async t => {
  const app = await start(t)
  await writeFile(join(app.root, 'plugins', 'failing.mjs'), `const Schema = globalThis[${JSON.stringify(schemaKey)}]
export default {
  name: 'failing-fixture',
  Config: Schema.object({
    note: Schema.string().level(3).default(''),
    apiKey: Schema.string().role('secret').default(''),
  }),
  apply(ctx, config) {
    if (globalThis[${JSON.stringify(failKey)}]) throw new Error('连接 https://alice:private-url@example.com/api 失败，key ' + config.apiKey + '，token=private-token 已过期', { cause: new Error('上游拒绝 ' + config.apiKey) })
  },
}`)
  const plugin = await app.admin.must('plugins.install', { name: 'Failing fixture', source: 'failing.mjs', trusted: true })
  await app.admin.must('plugins.toggle', { id: plugin.id, enabled: true })
  const detail = async (who = app.admin) => {
    const reply = await who.query('plugins.detail', { id: plugin.id })
    assert.equal(reply.status, 200, reply.error)
    return reply
  }
  assert.equal((await detail()).data.error, undefined)

  await app.admin.must('plugins.save', { id: plugin.id, config: { note: 'shown-note', apiKey: 'sk-private-key' } })
  // 保存时启动失败会退回旧配置；外部原因还在，旧配置也启动失败。
  ;(globalThis as Record<string, unknown>)[failKey] = true
  assert.equal((await app.admin.act('plugins.save', { id: plugin.id, config: { note: 'shown-note', apiKey: 'sk-private-key-2' } })).status, 400)
  // 重新加载会再启动一次，出错原因留在详情里，返回给页面的话不带插件抛出的原文。
  const reloaded = await app.admin.act('plugins.reload', { id: plugin.id })
  assert.equal(reloaded.status, 400)
  assert.doesNotMatch(reloaded.text, /sk-private-key|private-url|private-token|alice/)
  const failed = await detail()
  const reason: string = failed.data.error
  assert.equal(typeof reason, 'string', '详情里没有出错原因')
  assert.match(reason, /连接 https:\/\/\*{6}@example\.com\/api 失败/)
  assert.match(reason, /上游拒绝/)
  assert.doesNotMatch(failed.text, /sk-private-key|private-url|private-token|alice/)

  const logs = await app.admin.query('logger.entries', {})
  assert.equal(logs.status, 200, logs.error)
  const rows = (logs.data.entries as { source: string; text: string }[]).filter(row => row.source === 'plugins' && row.text.includes(plugin.id))
  // 日志页面输出时会再按自己的规则打一遍码，这里只看原因在不在、密钥有没有漏。保存新配置、退回旧配置、重新加载各记一条。
  assert.equal(rows.filter(row => /连接 https:\/\/\S+@example\.com\/api 失败.*上游拒绝/u.test(row.text)).length, 3, JSON.stringify(rows))
  assert.doesNotMatch(logs.text, /sk-private-key|private-url|private-token/)

  // 3 级能读开放给它的配置，看不到插件在主机上的状态和出错原因。
  const operator = await app.account('operator', 3)
  const limited = await detail(operator)
  assert.equal(limited.data.config.note, 'shown-note')
  assert.equal('error' in limited.data, false)
  assert.doesNotMatch(limited.text, /sk-private-key|private-url|private-token|example\.com|上游拒绝/)
  assert.match((await detail(await app.account('manager', 4))).data.error, /上游拒绝/)

  delete (globalThis as Record<string, unknown>)[failKey]
  // 原因排除后「重新加载」直接恢复。
  await app.admin.must('plugins.reload', { id: plugin.id })
  assert.equal((await detail()).data.status, '已启用')
  assert.equal((await detail()).data.error, undefined, '成功启动后出错原因应清掉')
})

test('插件模块载入出错时原因打码后进详情', { timeout: 60_000 }, async t => {
  const app = await start(t)
  await writeFile(join(app.root, 'plugins', 'broken.mjs'), `throw new Error('载入 https://bob:private-import@example.com 失败 password=private-password')`)
  const plugin = await app.admin.must('plugins.install', { name: 'Broken fixture', source: 'broken.mjs', trusted: true })
  assert.equal((await app.admin.query('plugins.detail', { id: plugin.id })).data.error, undefined, '还没载入过')
  const toggled = await app.admin.act('plugins.toggle', { id: plugin.id, enabled: true })
  assert.doesNotMatch(toggled.text, /private-import|private-password|bob/)
  const reply = await app.admin.query('plugins.detail', { id: plugin.id })
  assert.equal(reply.status, 200, reply.error)
  assert.match(reply.data.error, /载入 https:\/\/\*{6}@example\.com 失败 password=\*{6}/)
  assert.doesNotMatch(reply.text, /private-import|private-password|bob/)
  // 启用失败后插件仍是停用，重载配置不能报成功。
  assert.equal(reply.data.enabled, false)
  const reloaded = await app.admin.act('plugins.reload', { id: plugin.id })
  assert.equal(reloaded.status, 400)
  assert.equal(reloaded.error, '插件已停用，启用后才能重载配置')
})
