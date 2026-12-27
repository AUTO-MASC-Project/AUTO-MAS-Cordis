import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { startStorage } from '../storage-runtime.ts'
import { CommunitySignIn } from './index.ts'
import { CredentialVault } from './vault.ts'

const token = 'ai=4;ci=1;oi=test-user;ct=placeholder-only;si=abc;bi=hk4e_cn'
const at = () => new Date('2026-11-25T17:30:00.000Z')
const packet = (data: unknown) => Response.json({ retcode: 0, message: 'OK', data })

test('shares one channel credential across game roles and rejects the wrong owner or channel', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-community-shared-'))
  const storage = await startStorage(root)
  const store = storage.database
  const secret = 'shared-channel-secret-fixture'
  const requests: { uid: string | null; server: string | null; game: string | null; cookie: string | null }[] = []
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.hostname, 'api-takumi.mihoyo.com')
    assert.equal(url.pathname, '/event/luna/info')
    assert.equal(init?.method, 'GET')
    const headers = new Headers(init?.headers)
    requests.push({ uid: url.searchParams.get('uid'), server: url.searchParams.get('region'),
      game: headers.get('x-rpc-signgame'), cookie: headers.get('cookie') })
    return packet({ is_sign: true })
  }
  const community = await CommunitySignIn.open(root, store, transport, at)
  try {
    const owner = await community.saveUser({ name: '共享凭据用户' })
    const other = await community.saveUser({ name: '其他用户' })
    const saved = await community.saveCredential({ userId: owner.id, channelId: 'miyoushe', name: '米游社',
      credential: `account_id_v2=123; cookie_token_v2=${secret}` })
    const genshinRole = { profileId: 'miyoushe-genshin', roleUid: '123456789', server: 'cn_gf01' }
    const starRailRole = { profileId: 'miyoushe-hsr', roleUid: '987654321', server: 'prod_gf_cn' }
    const genshin = await community.save({ ...genshinRole, name: '原神', userId: owner.id, credentialId: saved.id })
    const starRail = await community.save({ ...starRailRole, name: '星穹铁道', credentialId: saved.id })
    assert.equal(starRail.userId, owner.id)
    await assert.rejects(community.save({ ...genshinRole, roleUid: '616161', name: '外部用户角色', userId: other.id, credentialId: saved.id }))
    await assert.rejects(community.save({ name: '错误渠道', profileId: 'cloud-genshin', userId: owner.id, credentialId: saved.id }))
    await assert.rejects(async () => community.removeCredential(saved.id))
    assert.equal(community.user(owner.id)?.credentialCount, 1)
    assert.equal(community.credential(saved.id)?.roleCount, 2)
    assert.deepEqual(community.credentials(owner.id).map(row => row.id), [saved.id])
    assert.deepEqual(community.credentials(other.id), [])
    assert.deepEqual(community.list().map(row => row.id), [genshin.id, starRail.id])
    const publiclyVisible = [saved, community.credentials(), community.credential(saved.id), community.list(), community.users()]
    assert.doesNotMatch(JSON.stringify(publiclyVisible), /shared-channel-secret-fixture|"(?:cipher|nonce|tag)":/)
    assert.doesNotMatch(JSON.stringify(await store.list('community-credentials')), /shared-channel-secret-fixture/)
    assert.equal(requests.length, 0)

    assert.equal((await community.run(genshin.id)).status, 'already')
    assert.equal((await community.run(starRail.id)).status, 'already')
    assert.deepEqual(requests.map(({ uid, server, game }) => ({ uid, server, game })), [
      { uid: genshinRole.roleUid, server: genshinRole.server, game: 'hk4e' },
      { uid: starRailRole.roleUid, server: starRailRole.server, game: null },
    ])
    assert.match(requests[0].cookie ?? '', /(?:^|; )cookie_token=shared-channel-secret-fixture(?:;|$)/)
    assert.equal(requests[0].cookie, requests[1].cookie)
    await community.remove(genshin.id)
    await community.remove(starRail.id)
    assert.equal(community.credential(saved.id)?.roleCount, 0)
    await community.removeCredential(saved.id)
    assert.deepEqual(community.credentials(owner.id), [])
  } finally {
    await community.close()
    await storage.close()
    const directory = await realpath(root)
    assert.equal(dirname(directory), await realpath(tmpdir()))
    await rm(directory, { recursive: true, force: true })
  }
})

test('serializes shared credential rotation with active roles and retains their history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-community-rotation-'))
  const storage = await startStorage(root)
  const store = storage.database
  const entered = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const cookies: string[] = []
  const credential = (secret: string) => JSON.stringify({
    cookie: `account_id_v2=123; cookie_token_v2=${secret}; stoken=v2_rotation-fixture; mid=rotation-user-fixture`,
    deviceId: 'rotation-device-fixture', deviceFp: 'rotation-fp-fixture',
  })
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const cookie = new Headers(init?.headers).get('cookie')
    if (url.pathname === '/event/luna/info') return packet({ is_sign: true })
    assert.equal(init?.method, 'GET')
    cookies.push(cookie ?? '')
    if (url.pathname === '/game_record/app/genshin/api/dailyNote') return packet({ current_resin: 50, max_resin: 200 })
    assert.equal(url.pathname, '/game_record/app/hkrpg/api/note')
    entered.resolve()
    await released.promise
    return packet({ current_stamina: 45, max_stamina: 240 })
  }
  const community = await CommunitySignIn.open(root, store, transport, at)
  try {
    const owner = await community.saveUser({ name: '凭据更新用户' })
    const saved = await community.saveCredential({ userId: owner.id, channelId: 'miyoushe', name: '米游社',
      credential: credential('previous-token-fixture') })
    const first = await community.save({ credentialId: saved.id, name: '原神', profileId: 'miyoushe-genshin', roleUid: '123', server: 'cn_gf01' })
    const second = await community.save({ credentialId: saved.id, name: '星穹铁道', profileId: 'miyoushe-hsr', roleUid: '456', server: 'prod_gf_cn' })
    await community.schedule(first.id, '09:00')
    await community.schedule(second.id, '12:00')
    assert.equal((await community.run(first.id)).status, 'already')
    assert.equal((await community.run(second.id)).status, 'already')
    const savedResults = await store.list('community-results')
    const firstSnapshot = await community.refreshActivity(first.id)
    const pending = community.refreshActivity(second.id)
    await Promise.race([entered.promise, pending.then(() => assert.fail('the provider request must stay in flight'))])
    const rotation = { id: saved.id, name: saved.name, credential: credential('rotated-token-fixture') }
    await assert.rejects(community.saveCredential(rotation))
    released.resolve()
    const secondSnapshot = await pending
    assert.equal(secondSnapshot.status, 'success')
    assert.match(cookies[0], /previous-token-fixture/)
    assert.equal(cookies[0], cookies[1])

    await community.saveCredential(rotation)
    assert.deepEqual(community.list().map(role => role.dailyAt), ['09:00', '12:00'])
    assert.deepEqual(await store.list('community-results'), savedResults)
    assert.deepEqual(community.activity(first.id), firstSnapshot)
    assert.deepEqual(community.activity(second.id), secondSnapshot)
    assert.equal((await community.refreshActivity(first.id)).status, 'success')
    assert.match(cookies[2], /rotated-token-fixture/)
  } finally {
    released.resolve()
    await community.close()
    await storage.close()
    const directory = await realpath(root)
    assert.equal(dirname(directory), await realpath(tmpdir()))
    await rm(directory, { recursive: true, force: true })
  }
})

test('migrates old encrypted roles with their original IDs, schedules and results', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-community-'))
  const storage = await startStorage(root)
  const store = storage.database
  let controller: CommunitySignIn | undefined
  try {
    const calls: string[] = []
    const transport: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      assert.equal(url.origin, 'https://api-cloudgame.mihoyo.com')
      assert.equal(new Headers(init?.headers).get('x-rpc-combo_token'), token)
      assert.equal(init?.redirect, 'error')
      calls.push(`${init?.method} ${url.pathname}`)
      if (url.pathname.endsWith('/wallet/get')) return packet({ free_time: { free_time: calls.length === 1 ? 60 : 960 } })
      if (url.pathname.endsWith('/listNotifications')) {
        assert.equal(url.searchParams.get('status'), 'NotificationStatusUnread')
        assert.equal(url.searchParams.get('type'), 'NotificationTypePopup')
        return packet({ list: [{ id: 123 }, { id: 123 }] })
      }
      assert.equal(init?.body, '{"id":123}')
      return packet({})
    }
    const id = 'legacy-cloud-role-fixture'
    const originalCredential = await new CredentialVault(root).seal(id, token)
    await store.put('community-accounts', { id, name: 'Fixture', enabled: true, dailyAt: '13:45', credential: originalCredential })
    const previousTime = '2026-11-25T02:00:00Z'
    const previousResult = { id, day: '2026-11-25', time: previousTime, status: 'success', message: '签到成功', gainSeconds: 300 }
    const previousActivity = { id, time: previousTime, snapshotTime: previousTime, status: 'success',
      metrics: [{ label: '剩余免费时长', value: '5 分钟' }] }
    await store.put('community-results', previousResult)
    await store.put('community-activity', previousActivity)
    assert.equal((await readFile(join(root, '.community-key'))).length, 32)

    controller = await CommunitySignIn.open(root, store, transport, at, async () => {})
    const [account] = controller.list()
    assert.equal(account.id, id)
    assert.equal(account.profileId, 'cloud-genshin')
    assert.equal(account.userId, id)
    assert.equal(account.dailyAt, '13:45')
    assert.equal(account.enabled, true)
    assert.equal(controller.user(id)?.name, 'Fixture')
    assert.equal(controller.user(id)?.credentialCount, 1)
    assert.equal((await store.get('community-accounts', id))?.credential, undefined)
    assert.deepEqual((await store.get('community-credentials', account.credentialId))?.credential, originalCredential)
    const shared = await controller.saveCredential({ userId: id, channelId: 'cloud-genshin', name: '共享云原神', credential: token })
    const attached = await controller.save({ id, name: account.name, credentialId: shared.id })
    assert.equal(attached.id, id)
    assert.equal(attached.credentialId, shared.id)
    assert.equal(attached.dailyAt, '13:45')
    assert.deepEqual(await store.get('community-results', id), previousResult)
    assert.deepEqual(controller.activity(id), previousActivity)
    const completed = await controller.run(id)
    assert.equal(completed.status, 'success')
    assert.equal(completed.gainSeconds, 900)
    assert.equal(completed.day, '2026-11-26')
    assert.deepEqual(calls.map(item => item.split('/').at(-1)), ['get', 'listNotifications', 'ackNotification', 'get'])
    assert.equal((await controller.run(id)).status, 'already')
    assert.equal(calls.length, 4)
    assert.doesNotMatch(JSON.stringify(controller.list()), /placeholder-only/)
  } finally {
    await controller?.close()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('groups multiple providers under one community user and moves an entry with its schedule and results', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-community-users-'))
  const storage = await startStorage(root)
  const store = storage.database
  const credential = JSON.stringify({
    cookie: 'account_id_v2=123; cookie_token_v2=group-sign-fixture; stoken=v2_group-notes-fixture; mid=group-user-fixture',
    deviceId: 'group-device-fixture', deviceFp: 'group-fp-fixture',
  })
  let requests = 0
  const fetchFixture: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    requests++
    assert.equal(init?.method, 'GET')
    assert.match(new Headers(init?.headers).get('cookie') ?? '', /group-sign-fixture/)
    if (url.pathname.endsWith('/info')) return packet({ is_sign: true })
    assert.equal(url.pathname, '/game_record/app/genshin/api/dailyNote')
    return packet({ current_resin: 50, max_resin: 200 })
  }
  let community = await CommunitySignIn.open(root, store, fetchFixture, at)
  try {
    const first = await community.saveUser({ name: '测试账号组' })
    const second = await community.saveUser({ name: '次账号组' })
    await assert.rejects(async () => community.saveUser({ id: '', name: '无效用户' }), /用户不存在/)
    await assert.rejects(community.save({ name: '无效凭据', credential: token, userId: '' }), /用户不存在/)
    assert.equal(community.user('missing'), undefined)
    assert.equal(community.user(first.id)?.credentialCount, 0)
    const cloud = await community.save({ name: '测试云原神', credential: token, userId: first.id })
    const genshin = await community.save({ name: '测试原神', credential, userId: first.id,
      profileId: 'miyoushe-genshin', roleUid: '123456', server: 'cn_gf01' })
    assert.deepEqual(community.list().map(entry => entry.userId), [first.id, first.id])
    const grouped = community.user(first.id)!
    assert.equal(grouped.credentialCount, 2)
    assert.deepEqual([...grouped.providers].sort(), ['云原神', '米游社'].sort())
    assert.doesNotMatch(JSON.stringify(community.users()), /placeholder-only|group-sign-fixture|group-device-fixture/)
    await assert.rejects(async () => community.removeUser(first.id))
    const renamed = await community.saveUser({ id: first.id, name: '修改后的账号组' })
    assert.equal(renamed.id, first.id)
    assert.equal(community.user(first.id)?.name, '修改后的账号组')
    assert.equal(community.user(first.id)?.credentialCount, 2)

    await community.schedule(genshin.id, '09:30')
    assert.equal((await community.run(genshin.id)).status, 'already')
    const signResult = await store.get('community-results', genshin.id)
    const activity = await community.refreshActivity(genshin.id)
    const encrypted = (await store.get('community-credentials', genshin.credentialId))?.credential
    assert.ok(signResult)
    assert.ok(encrypted)
    assert.equal(requests, 2)
    assert.deepEqual(activity.metrics, [{ label: '原粹树脂', value: '50 / 200' }])

    await assert.rejects(community.save({ id: genshin.id, name: genshin.name, userId: 'missing' }))
    assert.equal(community.list().find(entry => entry.id === genshin.id)?.userId, first.id)
    const moved = await community.save({ id: genshin.id, name: genshin.name, userId: second.id })
    assert.equal(moved.userId, second.id)
    assert.equal(moved.dailyAt, '09:30')
    assert.equal(community.user(first.id)?.credentialCount, 1)
    assert.equal(community.user(second.id)?.credentialCount, 1)
    assert.deepEqual((await store.get('community-credentials', moved.credentialId))?.credential, encrypted)
    assert.deepEqual(await store.get('community-results', genshin.id), signResult)
    assert.deepEqual(community.activity(genshin.id), activity)
    assert.equal(requests, 2)

    await community.close()
    community = await CommunitySignIn.open(root, store, fetchFixture, at)
    assert.equal(community.list().find(entry => entry.id === genshin.id)?.userId, second.id)
    assert.equal(community.user(second.id)?.credentialCount, 1)
    assert.equal((await community.run(genshin.id)).status, 'already')
    assert.equal(requests, 2)
    await community.remove(cloud.id)
    await community.removeUser(first.id)
    assert.equal(community.user(first.id), undefined)
    assert.equal(community.user(second.id)?.credentialCount, 1)
  } finally {
    await community.close()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('rejects an in-flight credential write after its empty community user is removed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-community-owner-race-'))
  const storage = await startStorage(root)
  const store = storage.database
  const community = await CommunitySignIn.open(root, store, async () => assert.fail('credential storage must stay local'), at)
  try {
    const owner = await community.saveUser({ name: '待删除用户' })
    const pending = community.save({ name: '待保存凭据', credential: token, userId: owner.id })
    // Save yields to the credential vault before inserting the attached entry.
    await community.removeUser(owner.id)
    await assert.rejects(pending, /用户不存在/)
    assert.equal(community.user(owner.id), undefined)
    assert.deepEqual(community.list(), [])
  } finally {
    await community.close()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('dispatches community profiles independently and keeps the latest good snapshot until the role changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-community-activity-'))
  const storage = await startStorage(root)
  const store = storage.database
  const credential = JSON.stringify({
    cookie: 'account_id_v2=123; cookie_token_v2=sign-fixture; stoken=v2_notes-fixture; mid=notes-user-fixture',
    deviceId: 'device-id-fixture', deviceFp: 'device-fp-fixture',
  })
  const calls: string[] = []
  let blocked = false
  let now = at()
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    calls.push(url.origin + url.pathname)
    assert.equal(init?.method, 'GET')
    if (url.hostname === 'api-cloudgame.mihoyo.com') return packet({ free_time: { free_time: 0 } })
    assert.equal(url.searchParams.get('role_id') ?? url.searchParams.get('uid'), '123456')
    if (url.pathname.endsWith('/info')) return packet({ is_sign: true })
    assert.equal(url.pathname, '/game_record/app/genshin/api/dailyNote')
    return blocked
      ? Response.json({ message: credential }, { status: 429 })
      : packet({ current_resin: 0, max_resin: 200, finished_task_num: 4, total_task_num: 4, private_data: credential })
  }
  let community = await CommunitySignIn.open(root, store, transport, () => now)
  try {
    const cloud = await community.save({ name: '云原神测试', credential: token })
    const genshin = await community.save({ name: '原神测试', credential, profileId: 'miyoushe-genshin', roleUid: '123456', server: 'cn_gf01' })
    assert.equal(community.activity(genshin.id), undefined)
    assert.deepEqual(calls, [])
    assert.equal((await community.run(genshin.id)).status, 'already')
    assert.deepEqual((await community.refreshActivity(cloud.id)).metrics, [{ label: '剩余免费时长', value: '0 秒' }])
    const first = await Promise.all([community.refreshActivity(genshin.id), community.refreshActivity(genshin.id)])
    assert.deepEqual(first[0], first[1])
    assert.equal(first[0].status, 'success')
    assert.deepEqual(first[0].metrics, [{ label: '原粹树脂', value: '0 / 200' }, { label: '每日委托', value: '4 / 4' }])
    assert.equal(calls.length, 3)

    await community.close()
    community = await CommunitySignIn.open(root, store, transport, () => now)
    assert.deepEqual(community.activity(genshin.id), first[0])
    now = new Date(now.getTime() + 60000)
    blocked = true
    const stale = await community.refreshActivity(genshin.id)
    assert.equal(stale.status, 'verification')
    assert.equal(stale.snapshotTime, first[0].snapshotTime)
    assert.notEqual(stale.time, stale.snapshotTime)
    assert.deepEqual(stale.metrics, first[0].metrics)
    assert.doesNotMatch(JSON.stringify([community.list(), ...await store.list('community-activity')]), /notes-fixture|device-fp-fixture/)

    await community.save({ id: genshin.id, name: genshin.name, roleUid: '987654' })
    assert.equal(community.activity(genshin.id), undefined)
    assert.equal(community.list().find(account => account.id === genshin.id)?.status, undefined)
    assert.equal(community.activity(cloud.id)?.status, 'success')
  } finally {
    await community.close()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('stops on a provider challenge without retrying or recording upstream credential text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-community-verification-'))
  const storage = await startStorage(root)
  const store = storage.database
  let count = 0
  const controller = await CommunitySignIn.open(root, store, async () => {
    count++
    return Response.json({ challenge: true, message: token }, { status: 429 })
  }, at)
  try {
    const account = await controller.save({ name: 'Fixture', credential: token })
    const result = await controller.run(account.id)
    assert.equal(result.status, 'verification')
    assert.equal(count, 1)
    assert.doesNotMatch(JSON.stringify(result), /placeholder-only/)
    assert.doesNotMatch(JSON.stringify(await store.list('community-results')), /placeholder-only/)
    await controller.toggle(account.id)
    await assert.rejects(controller.run(account.id), /停用/)
    await controller.remove(account.id)
    assert.deepEqual(controller.list(), [])
  } finally {
    await controller.close()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('daily schedules opt in, run in Shanghai time, and record failed attempts across restarts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-community-schedule-'))
  const storage = await startStorage(root)
  const store = storage.database
  let now = new Date('2026-11-26T01:00:00.000Z')
  let count = 0
  const transport: typeof fetch = async () => {
    count++
    return Response.json({ challenge: true }, { status: 429 })
  }
  let controller = await CommunitySignIn.open(root, store, transport, () => now)
  try {
    const account = await controller.save({ name: 'Fixture', credential: token })
    await controller.tickSchedule()
    assert.equal(count, 0)
    await assert.rejects(controller.schedule(account.id, '24:00'), /时间/)
    await controller.schedule(account.id, '09:15')
    await controller.tickSchedule()
    assert.equal(count, 0)

    now = new Date('2026-11-26T01:15:00.000Z')
    await Promise.all([controller.tickSchedule(), controller.tickSchedule()])
    assert.equal(count, 1)
    assert.equal(controller.list()[0].status, '需要验证')
    await controller.close()

    controller = await CommunitySignIn.open(root, store, transport, () => now)
    now = new Date('2026-11-26T06:00:00.000Z')
    await controller.tickSchedule()
    assert.equal(count, 1)
    await controller.run(account.id)
    assert.equal(count, 2, 'A failed automatic attempt does not prevent an explicit manual run')
    now = new Date('2026-11-27T06:00:00.000Z')
    await controller.tickSchedule()
    assert.equal(count, 3)
    await controller.schedule(account.id)
    now = new Date('2026-11-28T06:00:00.000Z')
    await controller.tickSchedule()
    assert.equal(count, 3)
  } finally {
    await controller.close()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})
