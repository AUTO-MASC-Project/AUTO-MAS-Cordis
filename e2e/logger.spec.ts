import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { expect, test } from '@playwright/test'
import { createApp } from '../server/app.ts'
import { registerAdmin } from './auth.ts'

const adminToken = 'e2e-admin-token'

type LogBatch = {
  entries: { source: string; level: string; text: string }[]
  cursor: number
}

test('show Cordis startup and live plugin logs, then remove the console on disable', async ({ page }) => {
  const temporary = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temporary, 'masc-logger-browser-'))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    app = await createApp({ dataDir, logWebAddress: true, token: adminToken })
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    const origin = `http://127.0.0.1:${bound.port}`
    await registerAdmin(page, origin, adminToken)
    const api = `${origin}/api/ui/v1`
    const call = async <T>(kind: 'actions' | 'query', id: string, input: unknown = {}) => {
      const response = await page.request.post(`${api}/${kind}`, { data: { id, input } })
      const body = await response.json()
      expect(response.ok(), JSON.stringify(body)).toBeTruthy()
      return body.data as T
    }

    const fixture = 'logger-browser-fixture.mjs'
    const message = 'logger fixture live record'
    await writeFile(join(dataDir, 'plugins', fixture), `
      export default { inject: ['mas.ui'], apply(ctx) {
        ctx.get('mas.ui').scope(ctx, undefined, {
          'logger-fixture.emit': () => {
            ctx.logger('test-logger').info(${JSON.stringify(message)})
            return true
          }
        })
      } }
    `)
    const plugin = await call<{ id: string }>('actions', 'plugins.install', {
      name: '日志浏览器测试插件', source: fixture, trusted: true,
    })
    await call('actions', 'plugins.toggle', { id: plugin.id, enabled: true })

    let logFrames = 0
    page.on('websocket', socket => {
      if (!socket.url().endsWith('/api/ui/v1/events')) return
      socket.on('framereceived', ({ payload }) => {
        if (/"type"\s*:\s*"logger-changed"/u.test(payload.toString())) logFrames++
      })
    })
    await page.goto(origin)
    const nav = page.getByRole('navigation', { name: '控制台页面' })
    const logLink = nav.getByRole('link', { name: '系统日志', exact: true })
    await logLink.click()
    await expect(page).toHaveURL(`${origin}/logs`)
    await expect(page.getByRole('heading', { name: '系统日志', exact: true })).toBeVisible()
    const console = page.getByRole('region', { name: '日志输出' })
    await expect(console).toContainText('apply component')
    await expect(console).toContainText(`AUTO-MASC WebUI: ${origin}`)

    const initial = await call<LogBatch>('query', 'logger.entries')
    expect(initial.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'loader', level: 'info', text: expect.stringContaining('apply component') }),
      expect.objectContaining({ source: 'webui', level: 'info', text: expect.stringContaining(origin) }),
    ]))
    expect(initial.entries.some(entry => entry.text.includes(message))).toBeFalsy()
    const previousFrames = logFrames
    await call('query', 'logger-fixture.emit')
    await expect.poll(() => logFrames).toBeGreaterThan(previousFrames)
    await expect(console).toContainText(message)

    const live = await call<LogBatch>('query', 'logger.entries', { after: initial.cursor, level: 'info', search: message })
    expect(live.entries).toEqual([expect.objectContaining({ source: 'test-logger', level: 'info', text: message })])
    expect(live.cursor).toBeGreaterThan(initial.cursor)
    const afterLive = await call<LogBatch>('query', 'logger.entries', { after: live.cursor, search: message })
    expect(afterLive.entries).toEqual([])

    await page.getByRole('textbox', { name: '搜索日志' }).fill('test-logger')
    await expect(console).not.toContainText('apply component')
    await expect(console).toContainText(message)
    // The level filter is a button group whose buttons count the matching entries.
    await page.getByRole('group', { name: '按级别过滤' }).getByRole('button', { name: /^警告/u }).click()
    await expect(page.getByRole('group', { name: '按级别过滤' }).getByRole('button', { name: /^警告/u })).toHaveAttribute('aria-pressed', 'true')
    await expect(console).toContainText('共 0 行')

    await call('actions', 'plugins.toggle', { id: 'logger', enabled: false })
    await expect(logLink).toHaveCount(0)
    await expect(page.getByRole('heading', { name: '找不到页面', exact: true })).toBeVisible()
    expect((await page.request.get(`${api}/page?path=/logs`)).status()).toBe(404)
    const disabled = await page.request.post(`${api}/query`, { data: { id: 'logger.entries' } })
    expect(disabled.ok()).toBeFalsy()
  } finally {
    try { await app?.close() } finally {
      const path = await realpath(dataDir)
      assert.equal(dirname(path), temporary)
      assert.match(basename(path), /^masc-logger-browser-/u)
      await rm(path, { recursive: true, force: true })
    }
  }
})
