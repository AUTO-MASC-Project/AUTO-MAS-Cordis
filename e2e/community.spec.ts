import { once } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { expect, test } from '@playwright/test'
import { createApp } from '../server/app.ts'
import { registerAdmin, listenLocally } from './auth.ts'

const adminToken = 'e2e-admin-token'

test('a community user saves a channel credential once and adds more than one game role', async ({ context, page }) => {
  const temp = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temp, 'mas-community-browser-'))
  const app = await createApp({ dataDir, token: adminToken })
  try {
    await listenLocally(app.server)
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    const address = `http://127.0.0.1:${bound.port}`
    await registerAdmin(page, address, adminToken)
    const official = 'https://www.miyoushe.com/'
    await context.route(official, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<h1>官方登录页面测试夹具</h1>' }))

    await page.goto(`${address}/community`)
    await page.getByRole('link', { name: '添加用户', exact: true }).click()
    await page.getByLabel('用户称呼', { exact: true }).fill('我的社区账号')
    await page.getByRole('button', { name: '保存用户', exact: true }).click()
    await expect(page.getByRole('heading', { name: '我的社区账号', exact: true })).toBeVisible()
    const userPage = page.url()

    await page.getByRole('link', { name: '添加凭据', exact: true }).click()
    await expect(page.getByRole('link', { name: /^原神/u })).toHaveCount(0)
    await page.getByRole('link', { name: /^米游社/u }).click()
    const credentialForm = page.getByRole('region', { name: '社区凭据配置', exact: true })
    await expect(credentialForm.getByLabel('角色 UID', { exact: true })).toHaveCount(0)
    await expect(credentialForm.getByLabel('区服', { exact: true })).toHaveCount(0)
    const loginLink = page.getByRole('link', { name: '打开米游社官方登录', exact: true })
    await expect(loginLink).toHaveAttribute('href', official)
    await expect(loginLink).toHaveAttribute('rel', 'noopener noreferrer')
    const externalPage = context.waitForEvent('page')
    await loginLink.click()
    const popup = await externalPage
    await expect(popup).toHaveURL(official)
    await expect(popup.getByRole('heading', { name: '官方登录页面测试夹具' })).toBeVisible()
    await popup.close()
    await credentialForm.getByLabel('凭据称呼', { exact: true }).fill('日常米游社')
    await credentialForm.getByLabel('社区凭据', { exact: true }).fill('account_id_v2=123; cookie_token_v2=fixture-token')
    await credentialForm.getByRole('button', { name: '保存凭据', exact: true }).click()
    await expect(page).toHaveURL(/\/community\/credentials\/[^/]+$/u)
    const credentialPage = page.url()
    const roleForm = page.getByRole('region', { name: '游戏角色配置', exact: true })
    for (const [game, name, uid, server] of [
      [/^原神/u, '原神角色', '123456', '天空岛（官服）'],
      [/^星穹铁道/u, '星铁角色', '654321', '星穹列车（官服）'],
    ] as const) {
      await page.getByRole('link', { name: '添加游戏角色', exact: true }).click()
      await page.getByRole('link', { name: game }).click()
      await expect(roleForm.getByLabel('社区凭据', { exact: true })).toHaveCount(0)
      await roleForm.getByLabel('角色称呼', { exact: true }).fill(name)
      await roleForm.getByLabel('角色 UID', { exact: true }).fill(uid)
      // Channels with known servers offer them as a choice instead of a free-form code.
      const serverField = roleForm.locator('.el-select').filter({ has: page.getByLabel('区服', { exact: true }) })
      await serverField.click()
      await page.locator('.el-select-dropdown__item:visible', { hasText: server }).click()
      await expect(serverField).toContainText(server)
      await roleForm.getByRole('button', { name: '保存角色', exact: true }).click()
      await expect(page).toHaveURL(credentialPage)
    }
    await page.reload()
    const roles = page.getByRole('region', { name: '游戏角色', exact: true })
    await expect(roles.getByText('原神角色', { exact: true })).toBeVisible()
    await expect(roles.getByText('星铁角色', { exact: true })).toBeVisible()

    await page.goto(userPage)
    await page.getByRole('link', { name: '添加凭据', exact: true }).click()
    await page.getByRole('link', { name: /^云原神/u }).click()
    await credentialForm.getByLabel('凭据称呼', { exact: true }).fill('云原神账号')
    await credentialForm.getByLabel('社区凭据', { exact: true }).fill('ct=placeholder-only;si=fixture')
    await credentialForm.getByRole('button', { name: '保存凭据', exact: true }).click()
    await expect(page).toHaveURL(/\/community\/credentials\/[^/]+$/u)
    await page.goto(userPage)
    const credentials = page.getByRole('region', { name: '社区凭据', exact: true })
    const mihoyo = credentials.getByRole('row', { name: /日常米游社/u })
    await expect(mihoyo.getByRole('cell', { name: '2', exact: true })).toBeVisible()
    await expect(credentials.getByText('云原神账号', { exact: true })).toBeVisible()
    await page.goto(`${address}/community`)
    const userRow = page.getByRole('row', { name: /我的社区账号/u })
    await expect(userRow.getByRole('cell', { name: '2', exact: true })).toBeVisible()
    await expect(userRow.getByRole('link', { name: '管理凭据', exact: true })).toHaveAttribute('href', new URL(userPage).pathname)
  } finally {
    await app.close()
    const path = await realpath(dataDir)
    if (dirname(path) === temp && basename(path).startsWith('mas-community-browser-')) await rm(path, { recursive: true, force: true })
  }
})

test('existing role records retain game data refresh and credentials stay private', async ({ page }) => {
  const temp = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temp, 'mas-community-browser-'))
  const token = 'ct=placeholder-only;si=fixture'
  const genshinSession = JSON.stringify({
    cookie: 'account_id_v2=123; cookie_token_v2=fixture; stoken=v2_note-fixture; mid=mid-fixture',
    deviceId: 'device-id-fixture', deviceFp: 'device-fp-fixture',
  })
  const outbound: string[] = []
  const fetch = globalThis.fetch
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    // 替换要保持到用例结束：插件在请求时才读 globalThis.fetch。只放行本机回环地址，其余都由替身应答。
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url)
      if (url.hostname === '127.0.0.1') return fetch(input, init)
      outbound.push(url.pathname)
      if (url.hostname === 'api-cloudgame.mihoyo.com' && url.pathname.endsWith('/wallet/wallet/get')) {
        return Response.json({ retcode: 0, message: 'OK', data: { free_time: { free_time: 3660 } } })
      }
      if (url.hostname === 'api-takumi-record.mihoyo.com' && url.searchParams.get('role_id') === '123456'
        && url.pathname.endsWith('/genshin/api/dailyNote')) {
        return Response.json({ retcode: 0, data: { current_resin: 10, max_resin: 200, daily_task: { progress: '2/4' } } })
      }
      throw new Error('Unexpected outbound request in community fixture')
    }
    app = await createApp({ dataDir, token: adminToken })
    await listenLocally(app.server)
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    const address = `http://127.0.0.1:${bound.port}`
    await registerAdmin(page, address, adminToken)

    async function saveLegacyRole(input: Record<string, string>) {
      const response = await page.request.post(`${address}/api/ui/v1/actions`, { data: { id: 'community.save', input } })
      expect(response.ok(), await response.text()).toBeTruthy()
      return (await response.json()).data as { id: string; credentialId: string }
    }
    await saveLegacyRole({ name: '测试原神', profileId: 'miyoushe-genshin', roleUid: '123456', server: 'cn_gf01', credential: genshinSession })
    const cloud = await saveLegacyRole({ name: '测试云原神', credential: token })
    await page.goto(`${address}/community/activity`)
    const activityList = page.getByRole('region', { name: '可查询游戏信息的账号' })
    await activityList.getByRole('row', { name: /测试云原神/u }).getByRole('link', { name: '查看数据' }).click()
    const metrics = page.getByRole('region', { name: '游戏数据', exact: true })
    await expect(metrics.getByText('剩余免费时长', { exact: true })).toHaveCount(0)
    expect(outbound).toHaveLength(0)
    const activity = page.getByRole('region', { name: '更新记录', exact: true })
    await activity.getByRole('button', { name: '刷新游戏信息', exact: true }).click()
    await expect(metrics.getByText('剩余免费时长', { exact: true })).toBeVisible()
    await expect(metrics.getByText('1 小时 1 分钟', { exact: true })).toBeVisible()
    expect(outbound).toEqual(['/hk4e_cg_cn/wallet/wallet/get'])

    await page.goto(`${address}/community/credentials/${cloud.credentialId}/edit`)
    const form = page.getByRole('region', { name: '社区凭据配置', exact: true })
    await expect(form.getByLabel('凭据称呼', { exact: true })).toHaveValue('测试云原神')
    await expect(form.getByLabel('社区凭据', { exact: true })).toHaveValue('')
    const descriptor = await page.request.get(`${address}/api/ui/v1/page`, { params: { path: new URL(page.url()).pathname } })
    expect(descriptor.ok()).toBeTruthy()
    expect(await descriptor.text()).not.toContain(token)
    const list = await page.request.post(`${address}/api/ui/v1/query`, { data: { id: 'community.list', input: {} } })
    expect(list.ok()).toBeTruthy()
    const publicList = await list.text()
    expect(publicList).not.toContain(token)
    expect(publicList).not.toContain('v2_note-fixture')
    await page.goto(`${address}/community/activity`)
    await activityList.getByRole('row', { name: /测试原神.*米游社/u }).getByRole('link', { name: '查看数据' }).click()
    await activity.getByRole('button', { name: '刷新游戏信息', exact: true }).click()
    await expect(metrics.getByText('原粹树脂', { exact: true })).toBeVisible()
    await expect(metrics.getByText('10 / 200', { exact: true })).toBeVisible()
    await expect(metrics.getByText('2 / 4', { exact: true })).toBeVisible()
    expect(outbound).toEqual(['/hk4e_cg_cn/wallet/wallet/get', '/game_record/app/genshin/api/dailyNote'])
    await page.setViewportSize({ width: 390, height: 850 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  } finally {
    await app?.close()
    globalThis.fetch = fetch
    const path = await realpath(dataDir)
    if (dirname(path) === temp && basename(path).startsWith('mas-community-browser-')) await rm(path, { recursive: true, force: true })
  }
})

test('QR login generates an in-page QR code, polls to confirmation, and seals the credential without exposing tokens to the browser', async ({ page }) => {
  const temp = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temp, 'mas-community-qr-browser-'))
  let pollCount = 0
  const fetch = globalThis.fetch
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  try {
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url)
      if (url.hostname === '127.0.0.1') return fetch(input, init)
      if (url.pathname === '/account/ma-cn-passport/app/createQRLogin') {
        return Response.json({
          retcode: 0,
          message: 'OK',
          data: {
            url: 'https://user.mihoyo.com/login-platform/mobile.html?app_id=bll8iq97cem8&tk=e2e-qr-ticket',
            ticket: 'e2e-qr-ticket',
          },
        })
      }
      if (url.pathname === '/account/ma-cn-passport/app/queryQRLoginStatus') {
        pollCount++
        if (pollCount === 1) return Response.json({ retcode: 0, message: 'OK', data: { status: 'Scanned' } })
        return Response.json({
          retcode: 0,
          message: 'OK',
          data: {
            status: 'Confirmed',
            user_info: { aid: '123456', mid: 'e2e-secret-mid' },
            tokens: [{ token_type: 1, token: 'v2_e2e-secret-stoken' }],
          },
        })
      }
      if (url.pathname === '/account/auth/api/getLTokenBySToken') {
        return Response.json({ retcode: 0, message: 'OK', data: { ltoken: 'e2e-secret-ltoken' } })
      }
      if (url.pathname === '/auth/api/getCookieAccountInfoBySToken') {
        return Response.json({ retcode: 0, message: 'OK', data: { uid: '123456', cookie_token: 'e2e-secret-cookie-token' } })
      }
      if (url.pathname === '/device-fp/api/getFp') {
        return Response.json({ retcode: 0, message: 'OK', data: { device_fp: '38d7fa104e888' } })
      }
      throw new Error(`Unexpected outbound request: ${url.href}`)
    }
    app = await createApp({ dataDir, token: adminToken })
    await listenLocally(app.server)
    const bound = app.server.address()
    if (!bound || typeof bound === 'string') throw new Error('HTTP address is unavailable')
    const address = `http://127.0.0.1:${bound.port}`
    await registerAdmin(page, address, adminToken)

    const observedResponses: string[] = []
    page.on('response', async response => {
      if (response.url().includes('/api/ui/v1/')) {
        observedResponses.push(await response.text().catch(() => ''))
      }
    })

    await page.goto(`${address}/community`)
    await page.getByRole('link', { name: '添加用户', exact: true }).click()
    await page.getByLabel('用户称呼', { exact: true }).fill('扫码测试用户')
    await page.getByRole('button', { name: '保存用户', exact: true }).click()
    await page.getByRole('link', { name: '添加凭据', exact: true }).click()
    await page.getByRole('link', { name: /^米游社/u }).click()
    await page.getByRole('link', { name: '扫码登录获取凭据', exact: true }).click()

    const qrRegion = page.getByRole('region', { name: '扫码登录', exact: true })
    await qrRegion.getByLabel('凭据称呼', { exact: true }).fill('扫码米游社主号')
    await qrRegion.getByRole('button', { name: '生成二维码', exact: true }).click()
    await expect(qrRegion.getByRole('img', { name: '米游社扫码登录二维码', exact: true })).toBeVisible()
    await expect(page).toHaveURL(/\/community\/credentials\/[^/]+$/u, { timeout: 10000 })
    await expect(page.getByRole('heading', { name: '扫码米游社主号', exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: '扫码更新凭据', exact: true })).toBeVisible()

    const allPayloads = observedResponses.join('\n')
    expect(allPayloads).not.toContain('e2e-secret-stoken')
    expect(allPayloads).not.toContain('e2e-secret-cookie-token')
    expect(allPayloads).not.toContain('e2e-secret-ltoken')
    expect(allPayloads).not.toContain('e2e-qr-ticket')
  } finally {
    await app?.close()
    globalThis.fetch = fetch
    const path = await realpath(dataDir)
    if (dirname(path) === temp && basename(path).startsWith('mas-community-qr-browser-')) await rm(path, { recursive: true, force: true })
  }
})
