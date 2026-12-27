import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WebSocket } from 'ws'
import { createApp } from './app.ts'
import { WebAuth } from './auth.ts'
import type { MasDatabase } from './database.ts'
import { startStorage } from './storage-runtime.ts'

const request = (cookie?: string, authorization?: string) => ({ headers: { cookie, authorization }, socket: { remoteAddress: '127.0.0.1' } })
const cookieValue = (cookie: string) => cookie.split(';')[0]

async function withDatabase(callback: (database: MasDatabase) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'auto-masc-auth-'))
  const storage = await startStorage(root)
  try { await callback(storage.database) } finally { await storage.close(); await rm(root, { recursive: true, force: true }) }
}

// The console has no anonymous access: until a password or token login exists, every request is unauthenticated.
test('password setup uses only a verifier and enabling switches login to the password', async () => {
  await withDatabase(async database => {
    const password = 'test-only-password-long'
    let changes = 0
    const auth = new WebAuth(database, { changed: () => { changes++ } })
    assert.deepEqual(auth.status(request()), { required: true, authenticated: false, methods: { password: false, token: false } })
    assert.throws(() => auth.setEnabled(true), /密码/)
    await auth.configure({ username: 'author', password })
    assert.deepEqual(auth.configuration(), { username: 'author', configured: true })
    assert.doesNotMatch(JSON.stringify(await database.list('auth')), new RegExp(password, 'u'))
    auth.setEnabled(true)
    assert.deepEqual(auth.status(request()), { required: true, authenticated: false, methods: { password: true, token: false } })
    const login = await auth.login(request(), { username: 'author', password })
    assert.equal(login.status, 200)
    if (login.status !== 200) return
    assert.match(login.cookie, /HttpOnly; SameSite=Strict/u)
    assert.ok(auth.authenticated(request(cookieValue(login.cookie))))
    await auth.configure({ username: 'author', password: '' })
    assert.ok(auth.authenticated(request(cookieValue(login.cookie))))
    await auth.configure({ username: 'second' })
    assert.equal(auth.authenticated(request(cookieValue(login.cookie))), false)
    assert.equal((await auth.login(request(), { username: 'second', password })).status, 200)
    assert.equal(changes, 2)
  })
})

test('legacy token authentication remains available with expiring revocable sessions', async () => {
  await withDatabase(async database => {
    let now = Date.now()
    const auth = new WebAuth(database, { token: 'synthetic-token', secure: true, now: () => now })
    assert.ok(auth.authenticated(request(undefined, 'Bearer synthetic-token')))
    const first = await auth.login(request(), { token: 'synthetic-token' })
    assert.equal(first.status, 200)
    if (first.status !== 200) return
    const header = cookieValue(first.cookie)
    assert.match(first.cookie, /Max-Age=43200.+Secure/u)
    assert.equal(auth.sessionExpiry(request(header)), now + 43_200_000)
    assert.match(auth.logout(request(header)), /Max-Age=0/u)
    assert.equal(auth.authenticated(request(header)), false)
    const second = await auth.login(request(), { token: 'synthetic-token' })
    assert.equal(second.status, 200)
    if (second.status !== 200) return
    assert.notEqual(first.cookie, second.cookie)
    now += 43_200_001
    assert.equal(auth.authenticated(request(cookieValue(second.cookie))), false)
  })
})

test('browser login throttles invalid attempts while bearer authentication stays available', async () => {
  await withDatabase(async database => {
    let now = Date.now()
    const auth = new WebAuth(database, { token: 'synthetic-token', now: () => now })
    for (let retry = 0; retry < 8; retry++) assert.equal((await auth.login(request(), { token: 'incorrect' })).status, 401)
    assert.equal((await auth.login(request(), { token: 'synthetic-token' })).status, 429)
    assert.equal(auth.authenticated(request(undefined, 'Bearer synthetic-token')), true)
    now += 60_001
    assert.equal((await auth.login(request(), { token: 'synthetic-token' })).status, 200)
  })
})

test('enabling password auth revokes token-cookie sessions and keeps explicit trusted bearer access', async () => {
  await withDatabase(async database => {
    const auth = new WebAuth(database, { token: 'synthetic-token' })
    const login = await auth.login(request(), { token: 'synthetic-token' })
    assert.equal(login.status, 200)
    if (login.status !== 200) return
    await auth.configure({ username: 'user', password: 'sample-password-okay' })
    auth.setEnabled(true)
    assert.equal(auth.authenticated(request(cookieValue(login.cookie))), false)
    assert.equal(auth.status(request()).methods.token, false)
    assert.equal((await auth.login(request(), { token: 'synthetic-token' })).status, 401)
    assert.ok(auth.authenticated(request(undefined, 'Bearer synthetic-token')))
  })
})

// A fresh data directory is gated by first-run registration. Registering the super admin enables password login;
// changing its credentials closes authenticated sockets, and account sessions survive a restart.
test('registering the super admin gates the console, credential changes close sockets and sessions survive restarts', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-masc-auth-http-'))
  const token = 'synthetic-http-token'
  const bearer = { authorization: `Bearer ${token}` }
  const password = 'session-test-password'
  const changed = 'session-test-password-changed'
  let app = await createApp({ dataDir: root, token })
  let socket: WebSocket | undefined
  async function listen() {
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    const address = app.server.address()
    assert(address && typeof address !== 'string')
    return `http://127.0.0.1:${address.port}`
  }
  const post = (url: string, data: unknown, headers: Record<string, string> = {}) => fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(data),
  })
  const login = async (origin: string, secret: string) => {
    const response = await post(origin + '/api/auth', { username: 'owner', password: secret })
    assert.equal(response.status, 200)
    return cookieValue(response.headers.get('set-cookie')!)
  }
  try {
    let origin = await listen()
    let actions = origin + '/api/ui/v1/actions'
    const status = await fetch(origin + '/api/auth').then(response => response.json())
    assert.deepEqual(status, { required: true, authenticated: false, methods: { password: false, token: true }, registration: { tokenRequired: true } })
    assert.equal((await fetch(origin + '/api/ui/v1/pages')).status, 401)
    assert.equal((await post(origin + '/api/auth/register', { username: 'owner', password })).status, 403)

    const registered = await post(origin + '/api/auth/register', { username: 'owner', password }, bearer)
    assert.equal(registered.status, 200)
    assert.equal((await registered.json()).authenticated, true)
    assert.equal((await post(origin + '/api/auth/register', { username: 'other', password }, bearer)).status, 409)
    assert.equal((await post(origin + '/api/auth', { token })).status, 401)
    const first = cookieValue(registered.headers.get('set-cookie')!)
    assert.equal((await fetch(origin + '/api/ui/v1/pages', { headers: { cookie: first } })).status, 200)

    socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/ui/v1/events', { headers: { cookie: first } })
    await once(socket, 'open')
    const closed = once(socket, 'close')
    assert.equal((await post(actions, { id: 'plugins.save', input: { id: 'auth', config: { username: 'owner', password: changed } } }, bearer)).status, 200)
    assert.equal((await closed)[0], 4001)
    assert.equal((await fetch(origin + '/api/ui/v1/pages', { headers: { cookie: first } })).status, 401)
    assert.equal((await post(origin + '/api/auth', { username: 'owner', password })).status, 401)

    const second = await login(origin, changed)
    assert.equal((await fetch(origin + '/api/ui/v1/pages', { headers: { cookie: second } })).status, 200)
    assert.equal((await post(origin + '/api/auth/logout', {}, { cookie: second })).status, 200)
    assert.equal((await fetch(origin + '/api/ui/v1/pages', { headers: { cookie: second } })).status, 401)
    const kept = await login(origin, changed)

    await app.close()
    app = await createApp({ dataDir: root, token })
    origin = await listen()
    actions = origin + '/api/ui/v1/actions'
    assert.equal((await fetch(origin + '/api/ui/v1/pages', { headers: { cookie: kept } })).status, 200)
    assert.equal((await post(actions, { id: 'plugins.toggle', input: { id: 'auth', enabled: false } })).status, 401)
    assert.equal((await post(origin + '/api/auth', { username: 'owner', password: changed })).status, 200)
  } finally {
    socket?.terminate()
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})
