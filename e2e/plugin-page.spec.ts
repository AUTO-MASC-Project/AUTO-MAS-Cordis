import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { createApp } from '../server/app.ts'
import { registerAdmin } from './auth.ts'

test('a trusted plugin serves its own page and removes it with its Cordis scope', async ({ page }) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mas-client-view-'))
  const token = 'test-client-view-token'
  const app = await createApp({ dataDir, token })
  try {
    app.server.listen(0, '127.0.0.1')
    await once(app.server, 'listening')
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    const address = `http://127.0.0.1:${bound.port}`
    const api = `${address}/api/ui/v1`
    await registerAdmin(page, address, token)
    const plugins = join(dataDir, 'plugins')
    const client = join(plugins, 'client')
    await mkdir(client)
    await writeFile(join(client, 'format.mjs'), 'export const label = value => "插件页数值 " + value')
    await writeFile(join(client, 'entry.mjs'), `
      import { label } from './format.mjs'
      export async function mount(el, context) {
        async function update() { el.textContent = label(await context.query('page-example.count')) }
        await update()
        return { update, dispose: () => sessionStorage.setItem('plugin-page-disposed', 'yes') }
      }
    `)
    await writeFile(join(plugins, 'page-example.mjs'), `
      import { fileURLToPath } from 'node:url'
      export default { inject: ['mas.ui'], apply(ctx) {
        const ui = ctx.get('mas.ui')
        let count = 1
        ui.client(ctx, 'scheduler', { root: fileURLToPath(new URL('./client/', import.meta.url)), entry: 'entry.mjs' })
        ui.scope(ctx, { id: 'page-example', title: '示例插件页面', path: '/page-example', view: 'scheduler', components: [] },
          { 'page-example.count': () => count }, { 'page-example.increase': () => ++count })
      } }
    `)
    const action = async (id: string, input: unknown = {}) => {
      const response = await page.request.post(`${api}/actions`, { data: { id, input }, headers: { authorization: `Bearer ${token}` } })
      expect(response.ok(), await response.text()).toBeTruthy()
      return (await response.json()).data
    }
    const plugin = await action('plugins.install', { name: '示例页面', source: 'page-example.mjs', trusted: true })
    await action('plugins.toggle', { id: plugin.id, enabled: true })
    const response = await page.request.get(`${api}/page?path=/page-example`, { headers: { authorization: `Bearer ${token}` } })
    const { page: descriptor } = await response.json()
    const bundle = `${address}${descriptor.viewModule}`
    expect((await fetch(bundle)).status).toBe(401)
    expect((await page.request.get(bundle.replace('entry.mjs', '%2e%2e%2fpage-example.mjs'))).status()).toBe(404)

    await page.goto(`${address}/page-example`)
    await expect(page.getByRole('navigation').getByRole('link', { name: '示例插件页面' })).toBeVisible()
    await expect(page.getByText('插件页数值 1')).toBeVisible()
    await action('page-example.increase')
    await expect(page.getByText('插件页数值 2')).toBeVisible()
    await action('plugins.toggle', { id: plugin.id, enabled: false })
    await expect(page.getByRole('heading', { name: '找不到页面' })).toBeVisible()
    expect(await page.evaluate(() => sessionStorage.getItem('plugin-page-disposed'))).toBe('yes')
    expect((await page.request.get(bundle)).status()).toBe(404)
  } finally {
    await app.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
