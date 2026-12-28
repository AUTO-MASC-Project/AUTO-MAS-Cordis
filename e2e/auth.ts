import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import type { Server } from 'node:http'
import { join } from 'node:path'
import type { APIRequestContext } from '@playwright/test'
import { createApp } from '../server/app.ts'

// A fresh data directory holds the console behind the first-run registration gate: until the super admin exists,
// every API call answers 401 and every page redirects to /login. Each spec therefore registers one before it starts.
export const adminUsername = 'admin'
export const adminPassword = 'Masc-e2e-Admin-1!'

// Chromium 拒绝连接的端口（net/base/port_util.cc 里 1024 以上的部分）。listen(0) 分到它们时页面打不开，报 ERR_UNSAFE_PORT。
const browserBlockedPorts = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080])

/** 在本机随机端口上监听，避开浏览器禁用的端口。 */
export async function listenLocally(server: Server) {
  for (;;) {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string' || !browserBlockedPorts.has(address.port)) return
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
}

type AppOptions = Parameters<typeof createApp>[0]
/** Anything that carries a cookie jar shared with the browser: a Page, a BrowserContext or the `request` fixture. */
type CookieJar = { request: APIRequestContext } | APIRequestContext
export type StartOptions = Omit<AppOptions, 'dataDir'> & {
  /** Owned by the caller when given. Otherwise a temporary directory is created and removed on close. */
  dataDir?: string
  /** Logged in right after registration, so its pages open past the login gate. */
  page?: CookieJar
}
export type StartedApp = Awaited<ReturnType<typeof startApp>>

/**
 * Registers the super admin through the bearer token and keeps the session cookie in `jar`, for specs that start
 * their own app. The app must have been created with the same `token`.
 */
export async function registerAdmin(jar: CookieJar, address: string, token: string) {
  const request = 'request' in jar ? jar.request : jar
  const response = await request.post(`${address}/api/auth/register`, {
    data: { username: adminUsername, password: adminPassword }, headers: { authorization: `Bearer ${token}` } })
  const body = await response.json().catch(() => undefined)
  if (!response.ok() || !body?.authenticated) throw new Error(`注册超级管理员失败：${response.status()} ${JSON.stringify(body)}`)
}

/** Signs `jar` in as the admin that {@link registerAdmin} created, the same way the login page does. */
export async function loginAdmin(jar: CookieJar, address: string) {
  const request = 'request' in jar ? jar.request : jar
  const response = await request.post(`${address}/api/auth`, { data: { username: adminUsername, password: adminPassword } })
  const body = await response.json().catch(() => undefined)
  if (!response.ok() || !body?.authenticated) throw new Error(`登录失败：${response.status()} ${JSON.stringify(body)}`)
}

export async function startApp(options: StartOptions = {}) {
  const { page, dataDir: given, ...rest } = options
  const token = rest.token ?? randomBytes(24).toString('base64url')
  const dataDir = given ?? await mkdtemp(join(await realpath(tmpdir()), 'masc-e2e-'))
  const removeData = () => given ? Promise.resolve() : rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  let app: Awaited<ReturnType<typeof createApp>>
  try { app = await createApp({ ...rest, dataDir, token }) } catch (error) {
    await removeData()
    throw error
  }
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => { try { await app.close() } finally { await removeData() } })()
  try {
    await listenLocally(app.server)
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    const address = `http://127.0.0.1:${bound.port}`
    const headers = { authorization: `Bearer ${token}` }

    const post = async (path: string, data: unknown) => {
      const response = await fetch(address + path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(data) })
      const text = await response.text()
      if (!response.ok) throw new Error(`POST ${path} 失败：${response.status} ${text}`)
      return text ? JSON.parse(text) : undefined
    }
    // The bearer token is trusted, so the registration code is not needed.
    const registered = await post('/api/auth/register', { username: adminUsername, password: adminPassword })
    if (!registered?.authenticated) throw new Error(`注册超级管理员后未登录：${JSON.stringify(registered)}`)

    /** Signs the browser in with the admin password, the same way the login page does. */
    const login = async (jar: CookieJar) => {
      const request = 'request' in jar ? jar.request : jar
      const response = await request.post(`${address}/api/auth`, { data: { username: adminUsername, password: adminPassword } })
      const body = await response.json().catch(() => undefined)
      if (!response.ok() || !body?.authenticated) throw new Error(`登录失败：${response.status()} ${JSON.stringify(body)}`)
      return body as { authenticated: true; principal: { role: string } }
    }
    if (page) await login(page)

    const call = async <T>(kind: 'actions' | 'query', id: string, input: unknown = {}) =>
      (await post(`/api/ui/v1/${kind}`, { id, input }))?.data as T
    return {
      app, address, token, dataDir, headers, login, close,
      /** Runs a UI action as the trusted admin and returns its `data`. Throws with the response body on failure. */
      action: <T = unknown>(id: string, input: unknown = {}) => call<T>('actions', id, input),
      /** Runs a UI query as the trusted admin and returns its `data`. Throws with the response body on failure. */
      query: <T = unknown>(id: string, input: unknown = {}) => call<T>('query', id, input),
    }
  } catch (error) {
    await close()
    throw error
  }
}
