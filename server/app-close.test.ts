import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createApp } from './app.ts'

// 关闭不被没发完请求的连接拖住，处理中的请求仍能收到回应。
// 浏览器的预连接就是这种连接：连上后什么也不发，或者请求只发一半。

async function start(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'masc-app-close-'))
  const token = randomBytes(24).toString('base64url')
  const app = await createApp({ dataDir: root, token })
  const sockets: Socket[] = []
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await app.close()
    await rm(root, { recursive: true, force: true })
  })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const { port } = app.server.address() as { port: number }
  // allowHalfOpen 的客户端收到对方结束后自己不断开，像不守规矩的客户端那样一直挂着。
  const raw = async (text = '', allowHalfOpen = false) => {
    const socket = connect({ port, host: '127.0.0.1', allowHalfOpen })
    sockets.push(socket)
    let received = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => { received += chunk })
    socket.on('error', () => {})
    const ended = once(socket, 'close')
    const finished = once(socket, 'end')
    await once(socket, 'connect')
    if (text) socket.write(text)
    return { socket, received: () => received, ended, finished }
  }
  /** 关闭所用的毫秒数，超过 limit 判为卡住。 */
  const timedClose = async (limit: number) => {
    const started = Date.now()
    const result = await Promise.race([app.close().then(() => 'closed'), delay(limit).then(() => 'stuck')])
    assert.equal(result, 'closed', `关闭超过 ${limit} 毫秒仍未完成`)
    return Date.now() - started
  }
  return { app, port, token, raw, timedClose }
}

test('连上后什么也不发、请求头只发一半的连接不拖住关闭', { timeout: 30_000 }, async t => {
  const app = await start(t)
  const idle = await app.raw()
  const partial = await app.raw('GET /api/auth HTTP/1.1\r\nHost: 127.0.0.1\r\n')
  await delay(100)
  assert(await app.timedClose(3_000) < 3_000)
  // 服务端主动断开，不等客户端。
  await Promise.all([idle.ended, partial.ended])
})

test('握手被拒的事件连接在客户端不断开时不拖住关闭', { timeout: 30_000 }, async t => {
  const app = await start(t)
  const refused = await app.raw([
    'GET /api/ui/v1/events HTTP/1.1', 'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket',
    'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, '', '',
  ].join('\r\n'), true)
  // 没有登录会话，服务端回 403；客户端收到后不断开，关闭也不能等它。
  await refused.finished
  assert.match(refused.received(), /^HTTP\/1\.1 403 /u)
  assert(await app.timedClose(3_000) < 3_000)
})

test('关闭时正在处理的请求发完后仍能收到回应', { timeout: 30_000 }, async t => {
  const app = await start(t)
  const body = JSON.stringify({ username: 'admin', password: 'Masc-test-Admin-1!' })
  const half = Math.floor(body.length / 2)
  const pending = await app.raw([
    'POST /api/auth/register HTTP/1.1', 'Host: 127.0.0.1', `Authorization: Bearer ${app.token}`,
    'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`, '', body.slice(0, half),
  ].join('\r\n'))
  await delay(200)
  const closing = app.timedClose(10_000)
  await delay(200)
  pending.socket.write(body.slice(half))
  await closing
  await pending.ended
  // 关闭时服务已在停下，回应可能是 503，但要是完整的回应，而不是连接被直接断开。
  const reply = pending.received()
  assert.match(reply, /^HTTP\/1\.1 (200|503) /u, reply.slice(0, 200))
  assert(reply.endsWith('0\r\n\r\n') || /content-length: \d+/iu.test(reply), '回应没有发完')
})
