import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createApp } from './app.ts'
import type { DesktopHost, DesktopPreferences, DesktopStatus } from './desktop-host.ts'

async function serve(t: TestContext, desktopHost?: DesktopHost) {
  const temp = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temp, 'masc-desktop-test-'))
  const token = randomBytes(24).toString('base64url')
  const app = await createApp({ dataDir, desktopHost, token })
  t.after(async () => {
    try { await app.close() } finally {
      const path = await realpath(dataDir)
      assert.equal(dirname(path), temp)
      assert.match(basename(path), /^masc-desktop-test-/u)
      await rm(path, { recursive: true, force: true })
    }
  })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const bound = app.server.address()
  assert(bound && typeof bound === 'object')
  const api = `http://127.0.0.1:${bound.port}/api/ui/v1`
  // 新数据目录先要注册超级管理员才能调用接口。注册后可信令牌按管理员访问。
  const headers = { authorization: `Bearer ${token}` }
  const registered = await fetch(`http://127.0.0.1:${bound.port}/api/auth/register`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'Masc-test-Admin-1!' }),
  })
  assert.equal(registered.status, 200, await registered.text())
  return async (kind: 'query' | 'actions', id: string, input?: unknown, expected = 200) => {
    const response = await fetch(`${api}/${kind}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ id, input }) })
    const reply = await response.json() as { data?: unknown; error?: string }
    assert.equal(response.status, expected, JSON.stringify(reply))
    return reply.data
  }
}

test('the managed desktop plugin applies defaults, reconfigures and releases with Cordis', async t => {
  const changes: { owner: string; preferences?: DesktopPreferences }[] = []
  let owner: string | undefined
  let status: DesktopStatus = { platform: 'win32', tray: false, closeToTray: false, login: 'disabled', trayError: false }
  const request = await serve(t, {
    async apply(next, preferences) {
      owner = next
      changes.push({ owner, preferences })
      status = { ...status, tray: preferences.tray, closeToTray: preferences.tray && preferences.closeToTray,
        login: preferences.openAtLogin ? 'enabled' : 'disabled' }
      return status
    },
    async release(previous) {
      assert.equal(previous, owner)
      changes.push({ owner: previous })
      owner = undefined
    },
    async status() { return status },
  })
  assert.deepEqual(changes.map(change => change.preferences), [{ tray: true, closeToTray: true, openAtLogin: false }])
  const initial = await request('query', 'desktop.status')
  assert.match(JSON.stringify(initial), /隐藏到托盘/u)
  await request('actions', 'plugins.save', { id: 'desktop', config: { tray: false, closeToTray: true, openAtLogin: true } })
  assert.deepEqual(changes.map(change => change.preferences), [
    { tray: true, closeToTray: true, openAtLogin: false },
    { tray: false, closeToTray: true, openAtLogin: true },
  ])
  assert.equal(changes[0].owner, changes[1].owner)
  assert.match(JSON.stringify(await request('query', 'desktop.status')), /"登录启动","value":"已启用"/u)
  await request('actions', 'plugins.toggle', { id: 'desktop', enabled: false })
  assert.equal(owner, undefined)
  assert.equal(changes.length, 3)
  await request('query', 'desktop.status', undefined, 404)
})

test('standalone Web starts without a desktop host and exposes unsupported status if enabled', async t => {
  const request = await serve(t)
  await request('query', 'desktop.status', undefined, 404)
  await request('actions', 'plugins.toggle', { id: 'desktop', enabled: true })
  assert.match(JSON.stringify(await request('query', 'desktop.status')), /独立 Web 后端/u)
})
