import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from 'cordis'
import { startStorage } from './storage-runtime.ts'
import { ThemeService, themeAssetPrefix, type ThemeManifest } from './theme.ts'

const manifest: ThemeManifest = {
  schemaVersion: 1, id: 'theme-example', label: '示例主题',
  palettes: { light: { primary: '#112233' }, dark: { primary: '#AABBCC' } },
  assets: { 'brand.avatar': 'images/avatar.png', 'nav.scheduler': 'images/avatar.png' },
}
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR3sAAAAASUVORK5CYII=', 'base64')

async function fixture(t: TestContext) {
  const base = await realpath(tmpdir())
  const temporary = await mkdtemp(join(base, 'masc-theme-'))
  const root = join(temporary, 'assets')
  const storage = await startStorage(join(temporary, 'database'))
  const database = storage.database
  const ctx = new Context()
  let changes = 0
  const service = await ThemeService.create(database, () => changes++)
  t.after(async () => {
    try { await ctx.fiber.dispose() } finally {
      service.dispose()
      await storage.close()
      const target = await realpath(temporary)
      const local = relative(base, target)
      assert(local.startsWith('masc-theme-') && !isAbsolute(local) && !local.includes(sep))
      await rm(target, { recursive: true, force: true })
    }
  })
  await mkdir(join(root, 'images'), { recursive: true })
  await writeFile(join(root, 'images', 'avatar.png'), image)
  return { ctx, root, database, service, changes: () => changes }
}

test('theme selection persists and scoped resources disappear with their plugin', async t => {
  const { ctx, root, database, service, changes } = await fixture(t)
  assert.deepEqual(service.snapshot().preference, { themeId: 'default', mode: 'light' })
  assert.deepEqual(service.snapshot().themes, [{ id: 'default', label: '内置默认', palettes: {}, assets: {} }])
  const plugin = { apply(scope: Context) { service.register(scope, manifest, { root }) } }
  const fiber = await ctx.plugin(plugin).await()
  const appearance = await service.select({ themeId: manifest.id, mode: 'dark' })
  assert.deepEqual(appearance.preference, { themeId: manifest.id, mode: 'dark' })
  assert.equal((await service.select(appearance.preference)).revision, appearance.revision)
  const theme = appearance.themes.find(theme => theme.id === manifest.id)!
  assert.equal(theme.palettes.dark?.primary, '#AABBCC')
  assert.equal(Object.hasOwn(theme, 'surfaces'), false)
  const url = theme.assets['brand.avatar']
  assert(url.startsWith(`${themeAssetPrefix}${manifest.id}/`))
  assert.equal((await service.asset(url))?.type, 'image/png')
  assert.equal((await service.asset(url))?.size, image.length)

  await fiber.dispose()
  assert.equal(await service.asset(url), undefined)
  assert.deepEqual(service.snapshot().preference, { themeId: 'default', mode: 'dark' })
  const restarted = await ThemeService.create(database, () => {})
  try {
    restarted.register(ctx, manifest, { root })
    assert.deepEqual(restarted.snapshot().preference, { themeId: manifest.id, mode: 'dark' })
    assert.notEqual(restarted.snapshot().themes.at(-1)?.assets['brand.avatar'], url)
  } finally { restarted.dispose() }
  assert(changes() >= 3)
})

test('theme snapshots publish independent copies of optional surface settings', async t => {
  const { ctx, root, service } = await fixture(t)
  const surfaces = { panel: { blur: 32, opacity: 0.75 }, card: { blur: 0 }, inset: { opacity: 1 } }
  service.register(ctx, { ...manifest, surfaces }, { root })
  const current = () => service.snapshot().themes.find(theme => theme.id === manifest.id)!.surfaces!

  surfaces.panel.blur = 12
  const snapshot = current()
  assert.deepEqual(snapshot, { panel: { blur: 32, opacity: 0.75 }, card: { blur: 0 }, inset: { opacity: 1 } })
  snapshot.panel!.opacity = 0
  assert.equal(current().panel!.opacity, 0.75)
})

test('themes reject malformed and out-of-range surface settings', async t => {
  const { ctx, root, service } = await fixture(t)
  const invalid = [
    null, [], { modal: { blur: 2 } }, { panel: [] }, { panel: { tint: 0.5 } },
    { panel: { blur: '2' } }, { card: { blur: -1 } }, { inset: { blur: 32.1 } },
    { panel: { opacity: NaN } }, { card: { opacity: -0.1 } }, { inset: { opacity: 1.1 } },
    { panel: { blur: Infinity } }, { card: { opacity: '0.5' } },
  ]
  for (const surfaces of invalid) {
    const invalidManifest = { ...manifest, surfaces } as unknown as ThemeManifest
    assert.throws(() => service.register(ctx, invalidManifest, { root }), /主题卡片/u)
  }
})

test('themes reject invalid declarations and serve only declared images from their asset root', async t => {
  const { ctx, root, service } = await fixture(t)
  await assert.rejects(service.select({ themeId: 'missing', mode: 'light' }))
  await assert.rejects(service.select({ themeId: 'default', mode: 'blue' }))
  assert.throws(() => service.register(ctx, { ...manifest, palettes: { light: { primary: 'url(x)' } } }, { root }))
  assert.throws(() => service.register(ctx, { ...manifest, assets: { 'brand.avatar': '../outside.png' } }, { root }))
  assert.throws(() => service.register(ctx, { ...manifest, assets: { 'brand.avatar': 'images/avatar.svg' } }, { root }))
  assert.throws(() => service.register(ctx, '../manifest.json', { root }))

  await writeFile(join(root, 'images', 'private.png'), image)
  service.register(ctx, manifest, { root })
  const url = service.snapshot().themes.at(-1)!.assets['brand.avatar']
  assert.equal(await service.asset(url.replace('avatar.png', 'private.png')), undefined)
  assert.equal(await service.asset(url.replace('avatar.png', '%2e%2e%2fprivate.png')), undefined)
  const outside = join(root, '..', 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'override.png'), image)
  const link = join(root, 'escape')
  await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    service.register(ctx, { ...manifest, id: 'theme-escape', assets: { 'brand.avatar': 'escape/override.png' } }, { root })
    const escape = service.snapshot().themes.find(theme => theme.id === 'theme-escape')!.assets['brand.avatar']
    assert.equal(await service.asset(escape), undefined)
  } finally { await unlink(link) }
})

test('asset-only HMR applies valid JSON and keeps the last valid theme on a partial write', { timeout: 6000 }, async t => {
  const { ctx, root, service } = await fixture(t)
  ctx.provide('hmr', Object.create(null))
  const path = join(root, 'theme.json')
  await writeFile(path, JSON.stringify(manifest))
  await ctx.plugin({ apply(scope) { service.register(scope, 'theme.json', { root }) } }).await()
  const current = () => service.snapshot().themes.find(theme => theme.id === manifest.id)!
  const waitForRevision = async (url: string) => {
    for (let attempt = 0; attempt < 20 && current().assets['brand.avatar'] === url; ++attempt) await delay(75)
    assert.notEqual(current().assets['brand.avatar'], url)
  }
  const before = current().assets['brand.avatar']
  await writeFile(path, '{')
  await delay(350)
  assert.equal(current().palettes.light?.primary, '#112233')
  assert.equal(current().assets['brand.avatar'], before)

  await writeFile(path, JSON.stringify({ ...manifest, palettes: { light: { primary: '#445566' } }, surfaces: { card: { blur: 5.5, opacity: 0 } } }))
  await waitForRevision(before)
  assert.equal(current().palettes.light?.primary, '#445566')
  assert.deepEqual(current().surfaces, { card: { blur: 5.5, opacity: 0 } })
  assert.equal(await service.asset(before), undefined)

  const afterManifest = current().assets['brand.avatar']
  await writeFile(join(root, 'images', 'avatar.png'), image)
  await waitForRevision(afterManifest)
  assert.equal(await service.asset(afterManifest), undefined)
  assert.equal((await service.asset(current().assets['brand.avatar']))?.type, 'image/png')
})
