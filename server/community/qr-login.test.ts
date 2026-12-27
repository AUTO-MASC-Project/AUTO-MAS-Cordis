import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startStorage } from '../storage-runtime.ts'
import { desEncryptBlock, encryptDesEcbBase64 } from './des.ts'
import { CommunitySignIn } from './index.ts'
import { encodeQrMatrix, renderQrSvgDataUrl } from './qrcode.ts'

const packet = (data: unknown, retcode = 0, message = 'OK') => Response.json({ retcode, message, data })

test('pure TypeScript DES-ECB matches FIPS 46-3 test vector and zero-padded base64 encoding', () => {
  const key = Buffer.from('133457799bbcdff1', 'hex')
  const plaintext = Buffer.from('0123456789abcdef', 'hex')
  assert.equal(desEncryptBlock(plaintext, key).toString('hex'), '85e813540f0ab405')
  // Zero-padded 8-byte block for "default\0" under key "uy7mzc4h" (Skland Shumei DES rule).
  const expected = desEncryptBlock(Buffer.from('default\0', 'utf8'), Buffer.from('uy7mzc4h', 'utf8')).toString('base64')
  assert.equal(encryptDesEcbBase64('default', 'uy7mzc4h'), expected)
  assert.equal(Buffer.from(encryptDesEcbBase64('https://www.skland.com/', 'y95hjkoo'), 'base64').length, 24)
})

test('pure TypeScript QR encoder produces valid matrices and SVG data URLs across URL lengths', () => {
  const urls = [
    'https://user.mihoyo.com/login-platform/mobile.html?app_id=bll8iq97cem8&tk=fixture-ticket-1234567890',
    'hypergryph://scan_login?scanId=fixture-scan-id-abcdef0123456789',
    `https://example.com/${'a'.repeat(230)}`,
  ]
  for (const url of urls) {
    const matrix = encodeQrMatrix(url)
    const size = matrix.length
    assert.equal((size - 17) % 4, 0)
    const version = (size - 17) / 4
    // Top-left, top-right, bottom-left finder centers must be dark.
    assert.equal(matrix[3][3], true)
    assert.equal(matrix[3][size - 4], true)
    assert.equal(matrix[size - 4][3], true)
    // Mandatory dark module at (4*version + 9, 8).
    assert.equal(matrix[4 * version + 9][8], true)
    const dataUrl = renderQrSvgDataUrl(url)
    assert.match(dataUrl, /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/)
    const svg = Buffer.from(dataUrl.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8')
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 \d+ \d+"/)
  }
  assert.throws(() => encodeQrMatrix(''), /不能为空/)
  assert.throws(() => encodeQrMatrix('x'.repeat(500)), /容量上限/)
})

test('MiYouShe App QR login derives full tokens and deviceFp, seals locally, and enables sign-in and notes without leaking secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-qr-miyoushe-app-'))
  const storage = await startStorage(root)
  const store = storage.database
  let pollStep = 0
  let capturedDevice = ''
  const requests: string[] = []
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    requests.push(`${init?.method ?? 'GET'} ${url.hostname}${url.pathname}`)
    const headers = new Headers(init?.headers)
    if (url.pathname === '/account/ma-cn-passport/app/createQRLogin') {
      capturedDevice = headers.get('x-rpc-device_id') ?? ''
      assert.match(headers.get('DS') ?? '', /^\d+,\d{6},[a-f0-9]{32}$/)
      return packet({
        url: 'https://user.mihoyo.com/login-platform/mobile.html?app_id=bll8iq97cem8&tk=secret-app-ticket',
        ticket: 'secret-app-ticket',
      })
    }
    if (url.pathname === '/account/ma-cn-passport/app/queryQRLoginStatus') {
      assert.equal(headers.get('x-rpc-device_id'), capturedDevice)
      assert.deepEqual(JSON.parse(String(init?.body)), { ticket: 'secret-app-ticket' })
      pollStep++
      if (pollStep === 1) return packet({ status: 'Created' })
      if (pollStep === 2) return packet({ status: 'Scanned' })
      return packet({
        status: 'Confirmed',
        user_info: { aid: '100086', mid: 'secret-mid-fixture' },
        tokens: [{ token_type: 1, token: 'v2_secret-stoken-fixture' }],
      })
    }
    if (url.pathname === '/account/auth/api/getLTokenBySToken') {
      assert.match(headers.get('cookie') ?? '', /stoken=v2_secret-stoken-fixture/)
      return packet({ ltoken: 'secret-ltoken-fixture' })
    }
    if (url.pathname === '/auth/api/getCookieAccountInfoBySToken') {
      return packet({ uid: '100086', cookie_token: 'secret-cookie-token-fixture' })
    }
    if (url.pathname === '/device-fp/api/getFp') {
      const body = JSON.parse(String(init?.body))
      assert.equal(body.device_id, capturedDevice.toLowerCase())
      return packet({ device_fp: '38d7fa104e999' })
    }
    if (url.pathname === '/event/luna/info') {
      assert.match(headers.get('cookie') ?? '', /cookie_token=secret-cookie-token-fixture/)
      assert.equal(headers.get('x-rpc-device_id'), capturedDevice)
      assert.equal(headers.get('x-rpc-device_fp'), '38d7fa104e999')
      return packet({ is_sign: true })
    }
    if (url.pathname === '/game_record/app/genshin/api/dailyNote') {
      assert.match(headers.get('cookie') ?? '', /stoken=v2_secret-stoken-fixture/)
      assert.equal(headers.get('x-rpc-device_fp'), '38d7fa104e999')
      return packet({ current_resin: 120, max_resin: 200 })
    }
    throw new Error(`Unexpected request: ${url.href}`)
  }
  const community = await CommunitySignIn.open(root, store, transport, () => new Date('2026-11-27T04:00:00.000Z'))
  try {
    const owner = await community.saveUser({ name: '扫码用户' })
    const started = await community.startQrLogin({ userId: owner.id, channelId: 'miyoushe', name: '扫码米游社' })
    assert.equal(started.channelId, 'miyoushe')
    assert.match(started.qrImage, /^data:image\/svg\+xml;base64,/)
    assert.doesNotMatch(JSON.stringify(started), /secret-app-ticket/)

    assert.equal((await community.pollQrLogin(started.sessionId)).status, 'waiting')
    assert.equal((await community.pollQrLogin(started.sessionId)).status, 'scanned')
    const confirmed = await community.pollQrLogin(started.sessionId)
    assert.equal(confirmed.status, 'confirmed')
    assert.equal(confirmed.credentialName, '扫码米游社')
    assert.doesNotMatch(JSON.stringify(confirmed), /secret-|38d7fa104e999/)
    assert.doesNotMatch(JSON.stringify(await store.list('community-credentials')), /secret-/)

    // Re-polling a completed session reports expired cleanly.
    assert.equal((await community.pollQrLogin(started.sessionId)).status, 'expired')

    const role = await community.save({
      name: '原神主号',
      credentialId: confirmed.credentialId,
      profileId: 'miyoushe-genshin',
      roleUid: '100010001',
      server: 'cn_gf01',
    })
    assert.equal((await community.run(role.id)).status, 'already')
    const activity = await community.refreshActivity(role.id)
    assert.deepEqual(activity.metrics, [{ label: '原粹树脂', value: '120 / 200' }])
    assert.ok(requests.includes('POST public-data-api.mihoyo.com/device-fp/api/getFp'))
  } finally {
    await community.close()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('MiYouShe QR falls back to Passport Web and supplements stoken_v2 from login_ticket', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-qr-miyoushe-web-'))
  const storage = await startStorage(root)
  const store = storage.database
  const transport: typeof fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/account/ma-cn-passport/app/createQRLogin') {
      return Response.json({ retcode: -1, message: 'unavailable' })
    }
    if (url.pathname === '/account/ma-cn-passport/web/createQRLogin') {
      return packet({ url: 'https://user.mihoyo.com/qr_code_in_game.html?ticket=web-ticket-fixture', ticket: 'web-ticket-fixture' })
    }
    if (url.pathname === '/account/ma-cn-passport/web/queryQRLoginStatus') {
      const headers = new Headers({ 'content-type': 'application/json' })
      headers.append('set-cookie', 'account_id_v2=200086; Path=/; HttpOnly')
      headers.append('set-cookie', 'cookie_token_v2=web-cookie-token-fixture; Path=/; HttpOnly')
      headers.append('set-cookie', 'login_ticket=temp-login-ticket-fixture; Path=/; HttpOnly')
      return new Response(JSON.stringify({ retcode: 0, message: 'OK', data: { status: 'Confirmed' } }), { status: 200, headers })
    }
    if (url.pathname === '/auth/api/getMultiTokenByLoginTicket') {
      assert.equal(url.searchParams.get('login_ticket'), 'temp-login-ticket-fixture')
      return packet({ list: [{ name: 'stoken', token: 'v2_web-stoken-fixture', mid: 'web-mid-fixture' }] })
    }
    if (url.pathname === '/account/auth/api/getLTokenBySToken') return packet({ ltoken: 'web-ltoken-fixture' })
    if (url.pathname === '/device-fp/api/getFp') return Response.json({ retcode: -1 })
    if (url.pathname === '/event/luna/info') return packet({ is_sign: true })
    throw new Error(`Unexpected request: ${url.href}`)
  }
  const community = await CommunitySignIn.open(root, store, transport, () => new Date('2026-11-27T04:00:00.000Z'))
  try {
    const started = await community.startQrLogin({ channelId: 'miyoushe', name: '网页回退凭据' })
    const confirmed = await community.pollQrLogin(started.sessionId)
    assert.equal(confirmed.status, 'confirmed')
    assert.equal(community.users().length, 1)
    assert.equal(community.credentials().length, 1)
    const role = await community.save({
      name: '星铁',
      credentialId: confirmed.credentialId,
      profileId: 'miyoushe-hsr',
      roleUid: '200020002',
      server: 'prod_gf_cn',
    })
    assert.equal((await community.run(role.id)).status, 'already')
  } finally {
    await community.close()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('Skland QR login obtains Shumei dId, exchanges scanCode in 3 steps, and rotates an existing credential without losing roles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-qr-skland-'))
  const storage = await startStorage(root)
  const store = storage.database
  let shumeiCalls = 0
  let statusCalls = 0
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    if (url.hostname === 'fp-it.portal101.cn' && url.pathname === '/deviceprofile/v4') {
      shumeiCalls++
      const body = JSON.parse(String(init?.body))
      assert.equal(body.organization, 'UWXspnCCJN4sfYlNfqps')
      assert.equal(body.encode, 5)
      if (shumeiCalls === 1) return Response.json({ code: 1901, message: 'retry' })
      return Response.json({ code: 1100, detail: { deviceId: 'shumei-did-fixture' } })
    }
    if (url.pathname === '/general/v1/gen_scan/login') {
      assert.equal(headers.get('did'), 'Bshumei-did-fixture')
      return Response.json({ status: 0, data: { scanId: 'skland-scan-id', scanUrl: 'hypergryph://scan_login?scanId=skland-scan-id' } })
    }
    if (url.pathname === '/general/v1/scan_status') {
      assert.equal(url.searchParams.get('scanId'), 'skland-scan-id')
      statusCalls++
      if (statusCalls === 1) return Response.json({ status: 100, msg: '未扫码' })
      if (statusCalls === 2) return Response.json({ status: 101, msg: '已扫码，待确认' })
      return Response.json({ status: 0, data: { scanCode: 'secret-scan-code' } })
    }
    if (url.pathname === '/user/auth/v1/token_by_scan_code') {
      assert.deepEqual(JSON.parse(String(init?.body)), { scanCode: 'secret-scan-code' })
      return Response.json({ status: 0, data: { token: 'secret-oauth-token' } })
    }
    if (url.pathname === '/user/oauth2/v2/grant') {
      assert.deepEqual(JSON.parse(String(init?.body)), { appCode: '4ca99fa6b56cc2ba', token: 'secret-oauth-token', type: 0 })
      return Response.json({ status: 0, data: { code: 'secret-grant-code' } })
    }
    if (url.pathname === '/web/v1/user/auth/generate_cred_by_code') {
      assert.deepEqual(JSON.parse(String(init?.body)), { code: 'secret-grant-code', kind: 1 })
      return Response.json({ code: 0, data: { cred: 'rotated-skland-cred', token: 'rotated-skland-sign-token', userId: '888001' } })
    }
    if (url.pathname === '/api/v1/game/attendance') {
      assert.equal(headers.get('cred'), 'rotated-skland-cred')
      assert.equal(headers.get('did'), 'Bshumei-did-fixture')
      return Response.json({ code: 0, data: {} })
    }
    throw new Error(`Unexpected request: ${url.href}`)
  }
  const community = await CommunitySignIn.open(root, store, transport, () => new Date('2026-11-27T04:00:00.000Z'), async () => {})
  try {
    const owner = await community.saveUser({ name: '博士' })
    const existing = await community.saveCredential({
      userId: owner.id,
      channelId: 'skland',
      name: '主号森空岛',
      credential: JSON.stringify({ cred: 'old-cred', signToken: 'old-sign-token', dId: 'old-did' }),
    })
    const role = await community.save({
      name: '官服方舟',
      credentialId: existing.id,
      profileId: 'skland-arknights',
      roleUid: '900012345',
      server: '1',
    })
    await community.schedule(role.id, '08:30')

    const started = await community.startQrLogin({ id: existing.id })
    assert.equal(shumeiCalls, 2)
    assert.equal((await community.pollQrLogin(started.sessionId)).status, 'waiting')
    assert.equal((await community.pollQrLogin(started.sessionId)).status, 'scanned')
    const confirmed = await community.pollQrLogin(started.sessionId)
    assert.equal(confirmed.status, 'confirmed')
    assert.equal(confirmed.credentialId, existing.id)
    assert.doesNotMatch(JSON.stringify(confirmed), /secret-|rotated-skland/)
    assert.doesNotMatch(JSON.stringify(await store.list('community-credentials')), /rotated-skland|secret-oauth-token/)

    assert.equal(community.list()[0].dailyAt, '08:30')
    assert.equal((await community.run(role.id)).status, 'success')
  } finally {
    await community.close()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('QR sessions enforce channel support, local expiration, and explicit cancellation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-qr-lifecycle-'))
  const storage = await startStorage(root)
  const store = storage.database
  let now = new Date('2026-11-27T04:00:00.000Z')
  const transport: typeof fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/account/ma-cn-passport/app/createQRLogin') {
      return packet({
        url: 'https://user.mihoyo.com/login-platform/mobile.html?app_id=bll8iq97cem8&tk=lifecycle-ticket',
        ticket: 'lifecycle-ticket',
      })
    }
    throw new Error(`Unexpected request: ${url.href}`)
  }
  const community = await CommunitySignIn.open(root, store, transport, () => now)
  try {
    await assert.rejects(community.startQrLogin({ channelId: 'cloud-genshin', name: '不支持扫码' }), /暂不支持扫码登录/)
    const first = await community.startQrLogin({ channelId: 'miyoushe', name: '过期测试' })
    now = new Date(now.getTime() + 6 * 60 * 1000)
    assert.equal((await community.pollQrLogin(first.sessionId)).status, 'expired')

    const second = await community.startQrLogin({ channelId: 'miyoushe', name: '取消测试' })
    community.cancelQrLogin(second.sessionId)
    assert.equal((await community.pollQrLogin(second.sessionId)).status, 'expired')
  } finally {
    await community.close()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})
