/**
 * Mirror酱 (https://mirrorchyan.com) client following MirrorChyan/docs: one `/latest` request per check, `cdk` always
 * sent, platform parameters only when the resource is uploaded per platform, and download links that are used once
 * and never logged. The CDK is the plugin's secret configuration; scripts and installations may override it.
 */
import type { Context } from 'cordis'
import type { Feature } from './features.ts'
import { proxyFetch } from './proxy-fetch.ts'
import { Schema } from './schema.ts'
import { downloadVerified } from './verified-download.ts'
import type { UiRegistry } from './ui.ts'

export type MirrorOs = 'windows' | 'linux' | 'darwin' | 'android'
export type MirrorArch = '386' | 'amd64' | 'arm' | 'arm64'
export type MirrorChannel = 'stable' | 'beta' | 'alpha'

/** A Mirror酱 resource. `platform` is set only when the resource is uploaded per platform, with the official values. */
export type MirrorResource = {
  rid: string
  platform?: { os?: MirrorOs; arch?: MirrorArch }
}

export type MirrorDownload = {
  /** Time-limited link. Use it once and never store or log it. */
  url: string
  sha256?: string
  size?: number
  type: 'full' | 'incremental'
}

export type MirrorCdkState = { state: 'none' | 'valid' | 'problem'; problem?: string; expiresAt?: number }

export type MirrorCheck = {
  version: string
  releaseNote?: string
  /** Present only with a usable CDK. */
  download?: MirrorDownload
  cdk: MirrorCdkState
}

export type MirrorCheckOptions = {
  channel?: MirrorChannel
  /** The installed version. Mirror酱 answers with an incremental package for it when one exists. */
  currentVersion?: string
  /** CDK to use; empty means none. Resolve overrides with `resolveCdk` first. */
  cdk?: string
  signal?: AbortSignal
}

export type MirrorErrorKind = 'cdk' | 'unavailable' | 'parameter' | 'network' | 'service'

export class MirrorChyanError extends Error {
  readonly code?: number
  readonly http?: number
  readonly kind: MirrorErrorKind

  constructor(kind: MirrorErrorKind, message: string, details: { code?: number; http?: number } = {}) {
    super(message)
    this.name = 'MirrorChyanError'
    this.kind = kind
    this.code = details.code
    this.http = details.http
  }
}

export const mirrorChyanUserAgent = 'AutoMascWebui'
export const mirrorChyanSite = 'https://mirrorchyan.com/?source=automasc_webui_settings'
const apiHost = 'mirrorchyan.com'
const maximumDownload = 4 * 1024 ** 3

const messages: Record<number, string> = {
  1001: '获取版本信息的参数不正确',
  7001: 'CDK 已过期',
  7002: 'CDK 错误',
  7003: 'CDK 今日下载次数已达上限',
  7004: 'CDK 类型和待下载的资源不匹配',
  7005: 'CDK 已被封禁',
  8001: '当前系统、架构或更新通道没有可用的资源',
  8002: '系统参数错误',
  8003: '架构参数错误',
  8004: '更新通道参数错误',
  8009: '流程测试 CDK 不能下载资源',
}

function errorKind(code: number): MirrorErrorKind {
  if (code >= 7001 && code <= 7005 || code === 8009) return 'cdk'
  if (code === 8001) return 'unavailable'
  if (code === 1001 || code >= 8002 && code <= 8004) return 'parameter'
  return 'service'
}

/** Removes secrets from a message that may quote a request. */
export function redactSecrets(message: string, ...secrets: (string | undefined)[]) {
  let result = message
  for (const secret of secrets) if (secret && secret.length >= 4) result = result.split(secret).join('***')
  return result.replace(/https?:\/\/\S+/giu, '<链接已隐藏>')
}

const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u

function parseVersion(raw: string) {
  const match = semver.exec(raw.trim().replace(/^[vV]/u, ''))
  if (!match) return undefined
  const prerelease = match[4]?.split('.')
  if (prerelease?.some(item => /^\d+$/u.test(item) && item.length > 1 && item.startsWith('0'))) return undefined
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease }
}

/**
 * Semantic version order of two Mirror酱 versions, following AUTO-MAS `compare_mirrorchyan_versions`. A `v` prefix is
 * ignored and prereleases sort by the semver rules. Positive when `remote` is newer. Versions that cannot be parsed throw.
 */
export function compareMirrorVersions(remote: string, current: string): number {
  if (!remote.trim() || !current.trim()) throw new Error('远端版本或本地版本为空，无法比较版本')
  const left = parseVersion(remote)
  const right = parseVersion(current)
  if (!left || !right) throw new Error(`版本号无法比较：本地 ${current}，远端 ${remote}`)
  for (let index = 0; index < 3; index++) {
    if (left.core[index] !== right.core[index]) return Math.sign(left.core[index] - right.core[index])
  }
  if (!left.prerelease) return right.prerelease ? 1 : 0
  if (!right.prerelease) return -1
  for (let index = 0; index < Math.min(left.prerelease.length, right.prerelease.length); index++) {
    const a = left.prerelease[index]
    const b = right.prerelease[index]
    if (a === b) continue
    const numericA = /^\d+$/u.test(a)
    const numericB = /^\d+$/u.test(b)
    if (numericA && numericB) return Math.sign(Number(a) - Number(b))
    if (numericA !== numericB) return numericA ? -1 : 1
    return a > b ? 1 : -1
  }
  return Math.sign(left.prerelease.length - right.prerelease.length)
}

/** Official platform values of the current host, for resources uploaded per platform. */
export function hostMirrorPlatform(): { os?: MirrorOs; arch?: MirrorArch } {
  const os = ({ win32: 'windows', linux: 'linux', darwin: 'darwin', android: 'android' } as Record<string, MirrorOs>)[process.platform]
  const arch = ({ ia32: '386', x64: 'amd64', arm: 'arm', arm64: 'arm64' } as Record<string, MirrorArch>)[process.arch]
  return { os, arch }
}

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

function secureDownloadUrl(raw: string) {
  let url: URL
  try { url = new URL(raw) } catch { throw new MirrorChyanError('service', 'Mirror酱返回了无效的下载地址') }
  if (url.protocol !== 'https:' || url.username || url.password) throw new MirrorChyanError('service', 'Mirror酱下载地址必须使用 HTTPS')
  return url
}

type Settings = { cdk: string; proxy: string }
type Loader = typeof fetch

export class MirrorChyan {
  private readonly settings: Settings
  private readonly load?: Loader
  private status: MirrorCdkState & { checkedAt?: number } = { state: 'none' }

  constructor(settings: Partial<Settings> = {}, load?: Loader) {
    this.settings = { cdk: settings.cdk ?? '', proxy: settings.proxy ?? '' }
    this.load = load
  }

  /** The CDK of a script or installation when set, otherwise the global CDK. Undefined when neither is set. */
  resolveCdk(override?: string) {
    return text(override) || text(this.settings.cdk) || undefined
  }

  hasGlobalCdk() { return !!text(this.settings.cdk) }

  compareVersions(remote: string, current: string) { return compareMirrorVersions(remote, current) }

  /** The CDK state seen by the most recent query that used the global CDK. */
  cdkStatus() { return { ...this.status } }

  private async loader<T>(operation: (load: Loader) => Promise<T>) {
    if (this.load) return operation(this.load)
    const proxy = text(this.settings.proxy)
    if (!proxy) return operation(fetch)
    const client = proxyFetch(proxy)
    try { return await operation(client.request) } finally { client.close() }
  }

  /** Asks `/latest` once. A download is returned only with a usable CDK and a version newer than `currentVersion` is not decided here. */
  async check(resource: MirrorResource, options: MirrorCheckOptions = {}): Promise<MirrorCheck> {
    if (!/^[\w.-]{1,64}$/u.test(resource.rid)) throw new MirrorChyanError('parameter', 'Mirror酱资源 ID 无效')
    const cdk = text(options.cdk)
    const query = new URLSearchParams({ current_version: text(options.currentVersion), cdk, channel: options.channel ?? 'stable', user_agent: mirrorChyanUserAgent })
    if (resource.platform?.os) query.set('os', resource.platform.os)
    if (resource.platform?.arch) query.set('arch', resource.platform.arch)
    const url = `https://${apiHost}/api/resources/${encodeURIComponent(resource.rid)}/latest?${query}`
    const signal = AbortSignal.any([options.signal ?? AbortSignal.timeout(20_000), AbortSignal.timeout(20_000)])
    let response: Response
    let body: { code?: unknown; msg?: unknown; data?: unknown }
    try {
      ({ response, body } = await this.loader(async load => {
        const response = await load(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal })
        const raw = await response.text()
        if (raw.length > 1024 * 1024) throw new Error('Mirror酱响应过大')
        let body: { code?: unknown; msg?: unknown; data?: unknown }
        try { body = JSON.parse(raw) } catch { throw new MirrorChyanError('service', `Mirror酱返回了无效响应（HTTP ${response.status}）`, { http: response.status }) }
        return { response, body }
      }))
    } catch (error) {
      if (error instanceof MirrorChyanError) throw error
      if (options.signal?.aborted) throw options.signal.reason
      throw new MirrorChyanError('network', `无法连接 Mirror酱：${redactSecrets(error instanceof Error ? error.message : String(error), cdk)}`)
    }
    const code = typeof body.code === 'number' ? body.code : response.ok ? 0 : -1
    const data = body.data && typeof body.data === 'object' ? body.data as Record<string, unknown> : {}
    const version = text(data.version_name)
    const expires = Number(data.cdk_expired_time)
    const expiresAt = Number.isFinite(expires) && expires > 0 ? expires * 1000 : undefined
    if (code !== 0) {
      const message = code === 1 ? text(body.msg) || '未知错误' : code < 0 ? `Mirror酱服务异常${text(body.msg) ? `：${text(body.msg).slice(0, 200)}` : ''}` : messages[code] ?? `未知错误（${code}）`
      const kind = errorKind(code)
      if (kind === 'cdk') this.remember(cdk, { state: 'problem', problem: message })
      // A refused CDK still tells the version; the check succeeds without a download.
      if (kind === 'cdk' && version) return { version, releaseNote: text(data.release_note) || undefined, cdk: { state: 'problem', problem: message } }
      throw new MirrorChyanError(kind, `Mirror酱 ${message}`, { code, http: response.status })
    }
    if (!version) throw new MirrorChyanError('service', 'Mirror酱未返回版本号', { http: response.status })
    const state: MirrorCdkState = cdk ? { state: 'valid', expiresAt } : { state: 'none' }
    this.remember(cdk, state)
    const link = text(data.url)
    const sha256 = text(data.sha256).toLowerCase()
    const size = Number(data.filesize)
    const download = cdk && link ? {
      url: secureDownloadUrl(link).href,
      sha256: /^[a-f\d]{64}$/u.test(sha256) ? sha256 : undefined,
      size: Number.isSafeInteger(size) && size > 0 ? size : undefined,
      type: data.update_type === 'incremental' ? 'incremental' as const : 'full' as const,
    } : undefined
    return { version, releaseNote: text(data.release_note) || undefined, download, cdk: state }
  }

  private remember(cdk: string, state: MirrorCdkState) {
    if (cdk && cdk === text(this.settings.cdk)) this.status = { ...state, checkedAt: Date.now() }
  }

  /** Downloads over one connection into `directory`, checking size and SHA-256. A failed download leaves no file. */
  async download(download: MirrorDownload, directory: string, options: { name?: string; signal?: AbortSignal; onBytes?(current: number, total?: number): void } = {}) {
    // The archive type comes from the download path; Linux packages may be tarballs.
    let extension = '.zip'
    try { if (/\.(?:tar\.gz|tgz)$/iu.test(new URL(download.url).pathname)) extension = '.tar.gz' } catch {}
    const name = (options.name ?? (download.type === 'incremental' ? 'incremental' : 'package')).replace(/\.(?:zip|tar\.gz|tgz)$/iu, '') + extension
    try {
      return await this.loader(load => downloadVerified({ url: download.url, directory, name, sha256: download.sha256, size: download.size,
        maxBytes: maximumDownload, load, signal: options.signal ?? AbortSignal.timeout(60 * 60_000), headers: { 'User-Agent': mirrorChyanUserAgent }, onBytes: options.onBytes }))
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason
      throw new MirrorChyanError('network', `下载更新包失败：${redactSecrets(error instanceof Error ? error.message : String(error))}`)
    }
  }
}

const config = Schema.object({
  cdk: Schema.string().role('secret').default('').description(`Mirror酱 CDK。脚本程序和托管未单独填写时使用；留空时只检查版本，下载改用 GitHub 等其它来源。获取 CDK：${mirrorChyanSite}`),
  proxy: Schema.string().default('').description('访问 Mirror酱和下载更新包时使用的 HTTP(S) 代理，例如 http://127.0.0.1:7890。留空直连。'),
})

function formatTime(at?: number) {
  return at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '—'
}

export function createMirrorChyanFeature(): Feature {
  return { id: 'mirrorchyan', name: 'Mirror酱', description: '通过 Mirror酱查询和下载脚本程序的更新，保存全局 CDK', component: {
    Config: config, inject: ['mas.ui'], provide: ['mas.mirrorchyan'], apply(ctx: Context, settings: ReturnType<typeof config>) {
      const service = new MirrorChyan(settings)
      ctx.provide('mas.mirrorchyan', service)
      const ui = ctx.get('mas.ui') as UiRegistry
      ui.panel(ctx, 'mirrorchyan', [
        { type: 'metrics', title: 'CDK 状态', query: 'mirrorchyan.status' },
        { type: 'text', title: '获取 CDK', text: `在 Mirror酱网站购买或查看 CDK：${mirrorChyanSite}` },
      ], {
        'mirrorchyan.status': () => {
          const status = service.cdkStatus()
          const state = !service.hasGlobalCdk() ? '未填写' : status.state === 'valid' ? '可用' : status.state === 'problem' ? status.problem ?? '不可用' : '尚未验证'
          return [{ label: '全局 CDK', value: state }, { label: 'CDK 到期', value: formatTime(status.expiresAt) },
            { label: '最近验证', value: formatTime(status.checkedAt) }]
        },
      }, {}, { capability: 'workspace.manage' })
    },
  } }
}
