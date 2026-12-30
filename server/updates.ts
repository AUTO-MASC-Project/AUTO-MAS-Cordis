import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Feature } from './features.ts'
import type { MasDatabase } from './database.ts'
import { network } from './network.ts'
import { DownloadFile, UiRegistry } from './ui.ts'

type Asset = { platform: string; arch: string; name: string; url: string; sha256: string; size: number }
const maximum = 1024 * 1024 * 1024

type UpdateRecord = { id: 'settings'; url: string } | { id: 'staged'; version: string; path: string; name: string }

declare module './database.ts' {
  interface MasTables { updates: UpdateRecord }
}

function secureUrl(value: string): URL {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('更新发布源必须使用 HTTPS 地址')
  return url
}

function versionParts(value: string): number[] {
  const parts = /^(?:v)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.(0|[1-9]\d*))?$/.exec(value)
  if (!parts) throw new Error('发行清单版本格式无效')
  const numbers = [Number(parts[1]), Number(parts[2]), Number(parts[3]), ['alpha', 'beta', 'rc', undefined].indexOf(parts[4]), Number(parts[5] || 0)]
  if (numbers.some(value => !Number.isSafeInteger(value))) throw new Error('发行清单版本超出范围')
  return numbers
}

function newer(candidate: string, installed: string) {
  const left = versionParts(candidate)
  const right = versionParts(installed)
  const index = left.findIndex((value, index) => value !== right[index])
  return index >= 0 && left[index] > right[index]
}

function validateAsset(asset: Asset) {
  if (!asset || typeof asset.name !== 'string' || !/^[a-z0-9][\w .-]{0,100}\.(?:exe|dmg|zip|deb|appimage|tar\.gz)$/i.test(asset.name)) throw new Error('安装包文件名无效')
  secureUrl(asset.url)
  if (!/^[a-f0-9]{64}$/i.test(asset.sha256) || !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > maximum) throw new Error('发行清单缺少有效的 SHA-256 或文件大小')
}

async function fetchHttps(address: string, load: typeof fetch, signal: AbortSignal): Promise<Response> {
  let url = secureUrl(address)
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await load(url, { redirect: 'manual', signal })
    if (response.ok) return response
    const location = response.headers.get('location')
    await response.body?.cancel()
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) throw new Error(`更新发布源返回 HTTP ${response.status}`)
    url = secureUrl(new URL(location, url).href)
  }
  throw new Error('更新发布源重定向次数过多')
}

export async function fetchRelease(address: string, installed: string, platform: string, arch: string, load: typeof fetch, signal = AbortSignal.timeout(15000)) {
  const response = await fetchHttps(address, load, signal)
  const parts: Uint8Array[] = []
  let size = 0
  if (!response.body) throw new Error('发布清单为空')
  const reader = response.body.getReader()
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > 128 * 1024) throw new Error('发布清单过大')
      parts.push(chunk.value)
    }
  } finally { await reader.cancel() }
  const manifest = JSON.parse(Buffer.concat(parts).toString())
  if (typeof manifest?.version !== 'string' || !Array.isArray(manifest.assets)) throw new Error('发布清单结构无效')
  const available = newer(manifest.version, installed)
  const asset: Asset | null = manifest.assets.find((item: Partial<Asset> | null) => item?.platform === platform && item.arch === arch) ?? null
  if (asset) validateAsset(asset)
  return { version: manifest.version as string, available, asset }
}

export async function stageAsset(directory: string, asset: Asset, load: typeof fetch, signal = AbortSignal.timeout(600000)) {
  validateAsset(asset)
  await mkdir(directory, { recursive: true })
  const staging = await mkdtemp(join(directory, '.stage-'))
  try {
    const temp = join(staging, asset.name)
    const response = await fetchHttps(asset.url, load, signal)
    if (!response.body) throw new Error('安装包下载正文为空')
    const reader = response.body.getReader()
    const file = await open(temp, 'wx')
    const hash = createHash('sha256')
    let size = 0
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        size += chunk.value.byteLength
        if (size > asset.size) throw new Error('安装包大小与发布清单不一致')
        hash.update(chunk.value)
        await file.writeFile(chunk.value)
      }
    } finally { await reader.cancel(); await file.close() }
    if (size !== asset.size) throw new Error('安装包大小与发布清单不一致')
    if (hash.digest('hex') !== asset.sha256.toLowerCase()) throw new Error('安装包 SHA-256 校验失败')
    const target = join(directory, `${asset.sha256.toLowerCase()}-${asset.name}`)
    await rename(temp, target)
    return target
  } finally { await rm(staging, { recursive: true, force: true }) }
}

export function createUpdatesFeature(dataDir: string, installed?: string): Feature {
  return { id: 'updates', name: '桌面端更新', description: '检查 MASuzuran 发布清单并验证平台安装包', component: {
    inject: ['mas.ui', 'mas.database', 'mas.network'],
    apply(ctx) {
      if (!installed) return
      const ui = ctx.get('mas.ui') as UiRegistry
      const database = ctx.get('mas.database') as MasDatabase
      const { fetch } = network(ctx)
      const lifetime = new AbortController()
      let pending: Promise<unknown> | undefined
      const readSettings = async () => {
        const row = await database.get('updates', 'settings')
        return row?.id === 'settings' ? row : undefined
      }
      const readStaged = async () => {
        const row = await database.get('updates', 'staged')
        return row?.id === 'staged' ? row : undefined
      }
      const check = async () => {
        const address = (await readSettings())?.url
        if (typeof address !== 'string' || !address) throw new Error('请先配置 MASuzuran 发布清单')
        return fetchRelease(address, installed, process.platform, process.arch, fetch, AbortSignal.any([lifetime.signal, AbortSignal.timeout(15000)]))
      }
      ctx.effect(() => async () => { lifetime.abort(); await pending?.catch(() => {}) })
      ui.panel(ctx, 'updates', [
        { type: 'metrics', title: '版本状态', query: 'updates.status' },
        { type: 'form', title: '发布源', action: 'updates.source', query: 'updates.source', submitLabel: '保存发布源', fields: [
          { key: 'url', label: '发布清单 HTTPS 地址', required: true, hint: '使用 MASuzuran 的发行清单。' },
        ] },
        { type: 'form', title: '检查新版', action: 'updates.check', result: true, submitLabel: '检查更新' },
        { type: 'form', title: '下载安装包到主机', action: 'updates.stage', result: true, submitLabel: '下载并校验' },
        { type: 'text', title: '安装', text: '校验通过后可在浏览器下载。关闭应用，再运行对应平台的安装包。', download: '/api/ui/v1/download/installer', downloadAvailableQuery: 'updates.hasStaged', binaryDownload: true },
        { type: 'text', title: 'Runtime 与插件', text: '请在插件市场预检并更新整个 npm 环境。' },
      ], {
        'updates.source': async () => ({ url: (await readSettings())?.url ?? '' }),
        'updates.hasStaged': async () => !!(await readStaged())?.path,
        'updates.status': async () => [{ label: '当前版本', value: installed }, { label: '运行平台', value: `${process.platform} ${process.arch}` },
          { label: '已校验版本', value: (await readStaged())?.version ?? '暂无' }],
      }, {
        'updates.source': async input => {
          if (pending) throw new Error('更新下载正在进行')
          const url = secureUrl(String(input.url ?? '')).href
          await database.transaction(async tx => {
            await tx.put('updates', { id: 'settings', url })
            await tx.remove('updates', 'staged')
          })
          return { url }
        },
        'updates.check': async () => {
          const version = await check()
          return { 当前版本: installed, 发布版本: version.version, 有新版: version.available, 平台安装包: version.asset?.name ?? '暂无' }
        },
        'updates.stage': () => {
          if (pending) throw new Error('更新下载正在进行')
          pending = (async () => {
            const release = await check()
            if (!release.available || !release.asset) throw new Error('没有适用于本机的新版安装包')
            const file = await stageAsset(join(dataDir, 'updates'), release.asset, fetch, AbortSignal.any([lifetime.signal, AbortSignal.timeout(600000)]))
            await database.put('updates', { id: 'staged', version: release.version, path: file, name: release.asset.name })
            return { 版本: release.version, 文件: release.asset.name, SHA256: release.asset.sha256 }
          })().finally(() => { pending = undefined })
          return pending
        },
      }, { operations: {
        'updates.status': { name: '查看版本状态' }, 'updates.source': { name: '设置发布源', description: '安装包从这个地址下载。只使用官方的发行清单。', effect: 'host' },
        'updates.check': { name: '检查新版', effect: 'read' }, 'updates.stage': { name: '下载新版安装包', description: '下载到主机并校验，不会安装。' },
      } })
      ui.download(ctx, 'installer', async () => {
        const file = await readStaged()
        if (typeof file?.path !== 'string' || typeof file.name !== 'string') throw new Error('请先下载并校验安装包')
        return new DownloadFile(file.path, file.name)
      })
    },
  } }
}
