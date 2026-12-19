import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { Parser } from 'tar'
import type { Context } from 'cordis'
import { pluginPackagePrefix } from './builtin-sources.ts'
import { catalogByteLimit, createCatalogCache, marketCatalogSources } from './market-catalog.ts'
import type { Feature, FeatureRuntime } from './features.ts'
import { proxyFetch } from './proxy-fetch.ts'
import { Schema } from './schema.ts'
import type { UiRegistry } from './ui.ts'

export const publicNpmRegistry = 'https://registry.npmjs.org/'
const searchTerm = pluginPackagePrefix.slice(0, -1)
const legacyKeyword = 'cordis-mas-plugin'
const searchLimit = 30
const manifestConcurrency = 6
const descriptionLimit = 350
const compressedLimit = 16 * 1024 * 1024
const expandedLimit = 64 * 1024 * 1024
const defaultTimeout = 30_000
const automaticEndpoint = 'auto'
const inflate = promisify(gunzip)
const packageName = /^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const reservedPath = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i

export const marketStatuses = new Map([
  ['stable', '正式版'], ['beta', '测试版'], ['testing-welcome', '欢迎测试'],
  ['developing', '开发中'], ['discouraged', '不推荐'],
])
export const marketCategories = new Map([
  ['adapter', '专项适配'], ['theme', '主题'], ['notification', '通知'],
  ['game-management', '游戏管理'], ['information', '信息拓展'], ['core', '基础功能'], ['utility', '实用工具'],
])

function marketEndpoint(normalize: (address: string) => string) {
  const address = Schema.string().role('link').default(automaticEndpoint)
  return Schema.transform(address, value => {
    const text = value?.trim()
    return !text || text === automaticEndpoint ? automaticEndpoint : normalize(text)
  }, true).default(automaticEndpoint)
}

/** Mirrors the `registry` and `search` sections of Koishi's market configuration. */
export const marketConfig = Schema.object({
  registry: Schema.object({
    endpoint: marketEndpoint(normalizeNpmRegistry).description('插件下载源。auto 或留空时跟随 npm 配置，未配置时使用 npm 官方源。'),
    timeout: Schema.natural().min(1000).max(600_000).step(1000).default(defaultTimeout).description('获取插件数据的超时时间（毫秒）。'),
  }).description('插件源设置'),
  search: Schema.object({
    endpoint: marketEndpoint(normalizeSearchEndpoint).description('插件市场搜索地址。auto 或留空时使用官方插件目录，也可填写自建 JSON 目录或 npm 搜索源。'),
    timeout: Schema.natural().min(1000).max(600_000).step(1000).default(defaultTimeout).description('搜索插件市场的超时时间（毫秒）。'),
    proxyAgent: Schema.string().role('link').default('').description('用于搜索插件市场的代理。'),
  }).description('搜索设置'),
})
export type MarketConfig = ReturnType<typeof marketConfig>

type JsonRecord = Record<string, unknown>
type Archive = Map<string, Buffer | undefined>
type Register = (name: string, source: string) => Promise<unknown>
type Progress = (event: { phase: 'manifest' | 'download' | 'verify'; received?: number; total?: number }) => void
type RequestOptions = { signal?: AbortSignal; timeout?: number; headers?: Record<string, string>; redirects?: number; sameOrigin?: boolean; progress?: (received: number, total?: number) => void }
type SearchCandidate = { name: string; version: string; description: string; publisher: string; updated: string;
  keywords?: string[]; links?: Record<string, string>; downloads?: number; manifest?: JsonRecord }
export type MarketItem = Omit<SearchCandidate, 'manifest'> & ReturnType<typeof describeMarketPackage> & { recommended?: string | null }
export type SearchOptions = {
  /** npm registry base URL, or a static `.json` catalog in npm search response format. */
  endpoint?: string
  /** Registry the version manifests are read from. */
  registry?: string
  timeout?: number
  registryTimeout?: number
}

function object(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {}
}

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 214 && packageName.test(value)
}

export function exactVersion(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 128) return false
  const match = versionPattern.exec(value)
  return Boolean(match && !match[1]?.split('.').some(part => /^0\d+$/.test(part)))
}

/** Orders two exact SemVer versions; prerelease identifiers follow the SemVer precedence rules. */
export function compareVersions(left: string, right: string) {
  const parse = (value: string) => {
    const [core, pre] = value.split('+')[0].split(/-(.*)/su)
    return { core: core.split('.').map(Number), pre: pre ? pre.split('.') : [] }
  }
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < 3; index++) if (a.core[index] !== b.core[index]) return a.core[index] > b.core[index] ? 1 : -1
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index++) {
    const x = a.pre[index]
    const y = b.pre[index]
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    if (x === y) continue
    const numeric = [/^\d+$/.test(x), /^\d+$/.test(y)]
    if (numeric[0] && numeric[1]) return Number(x) > Number(y) ? 1 : -1
    if (numeric[0] !== numeric[1]) return numeric[0] ? -1 : 1
    return x > y ? 1 : -1
  }
  return 0
}

export function validTarballIntegrity(value: unknown): value is string {
  return typeof value === 'string' && /^sha512-[a-zA-Z0-9+/]{86}==$/.test(value)
}

export function normalizeNpmRegistry(value: string): string {
  const url = value.length <= 2048 ? URL.parse(value) : null
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('请输入不带凭据、查询参数和片段的 HTTPS npm 注册表')
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

/** Search endpoints may be plain HTTP mirrors: their results are only hints and every install re-reads the download source. */
export function normalizeSearchEndpoint(value: string): string {
  const url = value.length <= 2048 ? URL.parse(value) : null
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('搜索网址须为不带凭据和片段的 HTTP(S) 地址')
  }
  if (!url.pathname.endsWith('/') && !/(?:\.json|\/download(?:\/content)?)$/u.test(url.pathname)) url.pathname += '/'
  return url.href
}

export function normalizeProxy(value: string): string {
  const url = value.length <= 2048 ? URL.parse(value) : null
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw new Error('代理须为 http:// 或 https:// 地址，例如 http://127.0.0.1:7890')
  }
  return url.href
}

function npmrcValue(source: string, key: string, env: NodeJS.ProcessEnv) {
  let found: string | undefined
  for (const raw of source.split(/\r?\n/u)) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const index = line.indexOf('=')
    if (index < 0 || line.slice(0, index).trim() !== key) continue
    found = line.slice(index + 1).trim().replace(/^(['"])(.*)\1$/u, '$2')
      .replace(/\$\{([^}]+)\}/gu, (_, name: string) => env[name] ?? '')
  }
  return found || undefined
}

async function nearestProject(start: string) {
  for (let directory = resolve(start); ; directory = dirname(directory)) {
    if (await lstat(join(directory, 'package.json')).then(() => true, () => false)) return directory
    if (dirname(directory) === directory) return resolve(start)
  }
}

/**
 * Resolves the registry the way npm does for this project: environment, project
 * `.npmrc`, then user `.npmrc`. Invalid or non-HTTPS values fall back to npm.
 */
export async function npmConfigRegistry(options: { cwd?: string; env?: NodeJS.ProcessEnv; home?: string } = {}) {
  const env = options.env ?? process.env
  const candidates: [string, string | undefined][] = [['环境变量', env.npm_config_registry ?? env.NPM_CONFIG_REGISTRY]]
  const read = (path: string) => readFile(path, 'utf8').then(text => npmrcValue(text, 'registry', env), () => undefined)
  candidates.push(['项目 .npmrc', await read(join(await nearestProject(options.cwd ?? process.cwd()), '.npmrc'))])
  candidates.push(['用户 .npmrc', await read(env.npm_config_userconfig ?? env.NPM_CONFIG_USERCONFIG ?? join(options.home ?? homedir(), '.npmrc'))])
  for (const [source, value] of candidates) {
    if (!value) continue
    try { return { registry: normalizeNpmRegistry(value), source } }
    catch { /* npm accepts HTTP registries, but plugin downloads require HTTPS. */ }
  }
  return { registry: publicNpmRegistry, source: '默认' }
}

function discoverableName(value: unknown): value is string {
  if (!validName(value)) return false
  const basename = value.slice(value.lastIndexOf('/') + 1)
  return basename.startsWith(pluginPackagePrefix) && basename.length > pluginPackagePrefix.length
}

function validMarketPackage(manifest: JsonRecord) {
  // Packages published with the old keyword remain addressable for exact installs and updates.
  return discoverableName(manifest.name) || (Array.isArray(manifest.keywords) && manifest.keywords.includes(legacyKeyword))
}

async function requestBytes(url: URL, maxBytes: number, request: typeof fetch, options: RequestOptions = {}): Promise<Buffer> {
  const timeout = AbortSignal.timeout(options.timeout ?? defaultTimeout)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  let response: Response
  try {
    for (let hops = 0; ; hops++) {
      response = await request(url, { redirect: options.redirects ? 'manual' : 'error', signal, ...(options.headers && { headers: options.headers }) })
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
      if (!options.redirects || !location) break
      await response.body?.cancel()
      const next = URL.parse(location, url)
      // Mirrors such as npmmirror serve tarballs from a CDN. The bytes are still checked against the registry's SHA-512.
      if (!next || next.username || next.password || hops >= options.redirects ||
          (options.sameOrigin ? next.origin !== url.origin : next.protocol !== 'https:')) throw new Error('请求被重定向到不受信任的地址')
      url = next
    }
  } catch (error) {
    if (timeout.aborted) throw new Error(`请求 ${url.host} 超时`)
    throw error
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error(`请求 ${url.host} 失败（HTTP ${response.status}）`)
  }
  const declared = Number(response.headers.get('content-length'))
  const total = Number.isFinite(declared) && declared > 0 ? declared : undefined
  if (total && total > maxBytes) {
    await response.body.cancel()
    throw new Error('响应超出允许的大小')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel()
        throw new Error('npm 响应超出允许的大小')
      }
      chunks.push(value)
      options.progress?.(size, total)
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    if (timeout.aborted) throw new Error(`请求 ${url.host} 超时`)
    throw error
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, size)
}

async function requestJson(url: URL, limit: number, request: typeof fetch, options?: RequestOptions): Promise<JsonRecord> {
  const data = await requestBytes(url, limit, request, options)
  try {
    return object(JSON.parse(data.toString('utf8')))
  } catch {
    throw new Error('npm 注册表返回了无效的 JSON')
  }
}

async function npmVersionManifest(registry: string | URL, name: string, version: string, request: typeof fetch, options?: RequestOptions) {
  const url = new URL(`${encodeURIComponent(name)}/${encodeURIComponent(version)}`, registry)
  const metadata = await requestJson(url, 1024 * 1024, request, options)
  if (metadata.name !== name || metadata.version !== version) throw new Error('npm 注册表返回的包名或版本不符')
  return metadata
}

function httpsLinks(value: unknown) {
  return Object.fromEntries(Object.entries(object(value)).flatMap(([key, link]) =>
    typeof link === 'string' && URL.parse(link)?.protocol === 'https:' && ['npm', 'homepage', 'repository', 'bugs'].includes(key)
      ? [[key, link]] : []))
}

function candidateOf(item: unknown): SearchCandidate[] {
  const entry = object(item)
  const pkg = Object.keys(object(entry.package)).length ? object(entry.package) : entry
  if (!discoverableName(pkg.name) || !exactVersion(pkg.version)) return []
  const publisher = object(pkg.publisher).username
  const downloads = object(entry.downloads).monthly
  const manifest = Object.keys(object(pkg.mas)).length ? pkg : Object.keys(object(entry.manifest)).length ? object(entry.manifest) : undefined
  return [{
    name: pkg.name, version: pkg.version,
    description: typeof pkg.description === 'string' ? pkg.description.slice(0, descriptionLimit) : '',
    publisher: typeof publisher === 'string' ? publisher : '',
    updated: typeof pkg.date === 'string' ? pkg.date.slice(0, 10) : '',
    keywords: Array.isArray(pkg.keywords) ? pkg.keywords.filter((word): word is string => typeof word === 'string').slice(0, 12) : [],
    links: httpsLinks(pkg.links),
    ...(typeof downloads === 'number' && { downloads }),
    ...(manifest && { manifest }),
  }]
}

async function marketSearchPage(base: string, text: string, request: typeof fetch, options: RequestOptions, from = 0) {
  const endpoint = new URL('-/v1/search', base)
  endpoint.searchParams.set('text', text)
  endpoint.searchParams.set('size', String(searchLimit))
  if (from) endpoint.searchParams.set('from', String(from))
  const found = await requestJson(endpoint, 1024 * 1024, request, options)
  if (!Array.isArray(found.objects)) throw new Error('npm 注册表没有返回有效的搜索结果')
  const candidates = found.objects.slice(0, searchLimit).flatMap(candidateOf)
  return { candidates, hasMore: typeof found.total === 'number' && found.total > from + searchLimit }
}

function descriptionText(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, descriptionLimit) : undefined
}

export function describeMarketPackage(manifest: JsonRecord, fallback?: string) {
  const metadata = object(manifest.mas)
  const descriptions = object(metadata.description)
  const description = ['zh-CN', 'zh', 'cn', 'en'].map(locale => descriptionText(descriptions[locale])).find(Boolean)
    ?? descriptionText(manifest.description) ?? Object.values(descriptions).map(descriptionText).find(Boolean)
    ?? descriptionText(fallback) ?? ''
  const category = typeof metadata.category === 'string' ? metadata.category.slice(0, 64) : undefined
  const status = typeof metadata.status === 'string' ? metadata.status.slice(0, 64) : undefined
  return { description,
    ...(category !== undefined && { category: marketCategories.get(category) ?? '其他', categoryId: marketCategories.has(category) ? category : 'other' }),
    ...(status !== undefined && { status: marketStatuses.get(status) ?? '其他', statusId: marketStatuses.has(status) ? status : 'other' }) }
}

async function readMarketItem(candidate: SearchCandidate, registry: string, request: typeof fetch, options: RequestOptions): Promise<MarketItem | undefined> {
  const { manifest: listed, ...rest } = candidate
  const manifest = listed ?? await npmVersionManifest(registry, candidate.name, candidate.version, request, options)
  if (object(manifest.mas).hidden === true) return undefined
  return { ...rest, ...describeMarketPackage(manifest, candidate.description) }
}

type MarketVersions = { name: string; latest?: string; recommended?: string | null; tags: Record<string, string>; versions: { version: string; deprecated?: boolean }[] }
type CatalogEntry = { item: MarketItem; text: string[]; history?: MarketVersions; legacyRow?: JsonRecord }

function catalogVersions(name: string, row: JsonRecord, current?: string): MarketVersions | undefined {
  if (!Array.isArray(row.versions) || !row.versions.length) return
  const versions = row.versions.map(value => {
    const { version, deprecated } = object(value)
    if (!exactVersion(version) || (deprecated !== undefined && typeof deprecated !== 'string')) throw new Error('插件目录含有无效的版本记录')
    return { version, ...(typeof deprecated === 'string' && { deprecated: true }) }
  }).sort((a, b) => compareVersions(b.version, a.version))
  const published = new Set(versions.map(item => item.version))
  const entries = Object.entries(object(row.distTags))
  const tags = Object.fromEntries(entries.filter((entry): entry is [string, string] => exactVersion(entry[1]) && published.has(entry[1])))
  if (current && (!published.has(current) || published.size !== versions.length || Object.keys(tags).length !== entries.length)) {
    throw new Error('插件目录的版本与标签不一致')
  }
  const available = versions.filter(item => !item.deprecated)
  const recommended = available.find(item => item.version === tags.latest)?.version
    ?? available.find(item => !item.version.includes('-'))?.version ?? available[0]?.version
  return { name, latest: tags.latest ?? recommended, recommended: recommended ?? null, tags, versions }
}

function parseCatalog(bytes: Buffer, official: boolean) {
  const data: unknown = JSON.parse(bytes.toString('utf8'))
  const document = object(data)
  const versioned = document.schemaVersion !== undefined
  const rows = Array.isArray(data) ? data : document.objects
  if (!Array.isArray(rows) || ((official || versioned) && (document.schemaVersion !== 1 ||
      typeof document.generatedAt !== 'string' || !Number.isFinite(Date.parse(document.generatedAt))))) {
    throw new Error('插件目录格式或版本无效')
  }
  const entries = new Map<string, CatalogEntry>()
  for (const value of rows) {
    const row = object(value)
    const pkg = Object.keys(object(row.package)).length ? object(row.package) : row
    if (versioned && (!discoverableName(object(row.package).name) || !exactVersion(pkg.version) ||
        !Array.isArray(row.versions) || !row.versions.length || !row.distTags || typeof row.distTags !== 'object' || Array.isArray(row.distTags))) {
      throw new Error('插件目录包含不完整的包或版本记录')
    }
    const candidate = candidateOf(row)[0]
    if (!candidate) continue
    if (versioned && entries.has(candidate.name)) throw new Error('插件目录含有重复的包')
    if (entries.has(candidate.name)) continue
    if (!versioned && !candidate.manifest) throw new Error('旧插件目录缺少版本清单')
    const { manifest = pkg, ...summary } = candidate
    const history = catalogVersions(candidate.name, row, versioned ? candidate.version : undefined)
    if (object(manifest.mas).hidden === true) continue
    const item = { ...summary, ...describeMarketPackage(manifest, candidate.description), ...(history && { recommended: history.recommended }) }
    const text = [item.name, pkg.description, manifest.description, ...Object.values(object(object(manifest.mas).description)),
      ...(Array.isArray(pkg.keywords) ? pkg.keywords : [])].filter((value): value is string => typeof value === 'string')
      .map(value => value.toLowerCase())
    entries.set(item.name, { item, text, history, ...(!versioned && { legacyRow: row }) })
  }
  return entries
}

function searchCatalog(catalog: Map<string, CatalogEntry>, term: string) {
  const needle = term.toLowerCase()
  return [...catalog.values()].filter(entry => !needle || entry.text.some(value => value.includes(needle))).map(entry => entry.item)
}

async function fetchCatalog(url: URL, request: typeof fetch, options: RequestOptions & { legacySearch?: string }, official: boolean, registry: () => Promise<string>,
  registryTimeout?: number, lastCatalog?: () => Promise<Map<string, CatalogEntry> | undefined>) {
  const bytes = await requestBytes(url, catalogByteLimit, request, { ...options, redirects: 3, sameOrigin: true })
  if (official) return bytes
  const data: unknown = JSON.parse(bytes.toString('utf8'))
  if (object(data).schemaVersion !== undefined) return bytes
  const rows = Array.isArray(data) ? data : object(data).objects
  if (!Array.isArray(rows)) throw new Error('插件目录缺少 objects 列表')
  const needle = options.legacySearch
  // Unversioned npm-style indexes may omit mas.hidden and localized descriptions.
  // Resolve missing metadata once before caching, so offline filtering uses the same visibility.
  const resolved: unknown[] = []
  let previous: Promise<Map<string, CatalogEntry> | undefined> | undefined
  let missing = false
  for (let offset = 0; offset < rows.length; offset += manifestConcurrency) {
    const batch = await Promise.all(rows.slice(offset, offset + manifestConcurrency).map(async value => {
      const row = object(value)
      const candidate = candidateOf(row)[0]
      if (!candidate) return
      // A standalone search only needs manifests for matching rows. The Runtime caches the entire catalog.
      if (needle) {
        const fields = [candidate.name, candidate.description, candidate.manifest?.description, ...(candidate.keywords ?? []),
          ...Object.values(object(object(candidate.manifest?.mas).description))]
        if (!fields.some(field => typeof field === 'string' && field.toLowerCase().includes(needle))) return
      }
      if (candidate.manifest) return value
      missing = true
      try {
        options.signal?.throwIfAborted()
        const metadata = await npmVersionManifest(await registry(), candidate.name, candidate.version, request, { signal: options.signal, timeout: registryTimeout })
        return { ...row, manifest: { name: candidate.name, version: candidate.version, description: metadata.description, mas: metadata.mas } }
      } catch {
        // Keep the last verified version of this listed package. An unverified version may be hidden.
        previous ??= lastCatalog?.()
        return (await previous)?.get(candidate.name)?.legacyRow
      }
    }))
    for (const row of batch) if (row) resolved.push(row)
  }
  if (!missing && !needle) return bytes
  if (missing && !resolved.length && !await previous) throw new Error('插件目录中的版本信息无法验证')
  return Buffer.from(JSON.stringify(resolved))
}

export async function searchMarket(search = '', request: typeof fetch = fetch, options: SearchOptions = {}): Promise<MarketItem[]> {
  const term = search.trim().slice(0, 120)
  const query = (prefix: string) => term ? `${prefix} ${term}` : prefix
  const registry = normalizeNpmRegistry(options.registry ?? publicNpmRegistry)
  const endpoint = normalizeSearchEndpoint(options.endpoint ?? registry)
  const signal = AbortSignal.timeout(options.timeout ?? defaultTimeout)
  const searchRequest = { signal, timeout: options.timeout }
  const manifestRequest = { signal, timeout: options.registryTimeout }
  const rows: MarketItem[] = []
  const seen = new Set<string>()
  let verified = 0

  async function append(candidates: SearchCandidate[], limit: number) {
    const pending = candidates.filter(({ name }) => {
      if (seen.has(name)) return false
      seen.add(name)
      return true
    })
    for (let offset = 0; offset < pending.length && rows.length < limit && !signal.aborted; offset += manifestConcurrency) {
      const batch = pending.slice(offset, offset + manifestConcurrency)
      const results = await Promise.allSettled(batch.map(candidate => readMarketItem(candidate, registry, request, manifestRequest)))
      for (const result of results) {
        if (result.status !== 'fulfilled') continue
        ++verified
        if (result.value) rows.push(result.value)
      }
    }
  }

  try {
    if (marketCatalogSources(endpoint).length) {
      const bytes = await fetchCatalog(new URL(endpoint), request, { ...searchRequest, legacySearch: term.toLowerCase() }, false, async () => registry, options.registryTimeout)
      return searchCatalog(parseCatalog(bytes, false), term)
    }

    async function appendPage(text: string, from = 0) {
      const page = await marketSearchPage(endpoint, text, request, searchRequest, from).catch(error => {
        if (!seen.size) throw error
      })
      if (page) await append(page.candidates, searchLimit)
    }

    // npm's full-text search can rank unrelated packages highly. Start with the
    // plugin keyword and use one full-text page to catch valid names without it.
    const indexedQuery = query(`keywords:${searchTerm}`)
    const indexed = await marketSearchPage(endpoint, indexedQuery, request, searchRequest)
    await append(indexed.candidates, searchLimit)
    if (rows.length < searchLimit && indexed.hasMore && !signal.aborted) await appendPage(indexedQuery, searchLimit)
    if (rows.length < searchLimit && !signal.aborted) await appendPage(query(searchTerm))
  } catch (error) {
    if (signal.aborted && !rows.length) throw new Error('搜索插件市场超时')
    if (!rows.length) throw error
  }
  if (seen.size && !verified) throw new Error('npm 注册表没有返回可验证的插件版本信息')
  return rows.slice(0, searchLimit)
}

/** Reads the published versions of one package, newest first. */
export async function packageVersions(name: string, request: typeof fetch = fetch, options: { registry?: string; timeout?: number; signal?: AbortSignal } = {}) {
  if (!validName(name)) throw new Error('请输入有效的 npm 包名')
  const registry = normalizeNpmRegistry(options.registry ?? publicNpmRegistry)
  const packument = await requestJson(new URL(encodeURIComponent(name), registry), 32 * 1024 * 1024, request,
    { timeout: options.timeout, signal: options.signal, headers: { accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8' } })
  if (packument.name !== name) throw new Error('npm 注册表返回的包名不符')
  const tags = Object.fromEntries(Object.entries(object(packument['dist-tags'])).filter(([, version]) => exactVersion(version))) as Record<string, string>
  const versions = Object.entries(object(packument.versions)).filter(([version]) => exactVersion(version))
    .map(([version, manifest]) => ({ version, ...(typeof object(manifest).deprecated === 'string' && { deprecated: true }) }))
    .sort((a, b) => compareVersions(b.version, a.version)).slice(0, 100)
  return { name, latest: tags.latest ?? versions.find(item => !item.version.includes('-'))?.version ?? versions[0]?.version, tags, versions }
}

function archivePath(path: string, directory: boolean): string[] {
  const value = directory ? path.replace(/\/$/, '') : path
  const [root, ...parts] = value.split('/')
  if (root !== 'package' || (!parts.length && !directory) || parts.length > 32 || value.length > 4096
    || parts.some(part => !part || part === '.' || part === '..' || part.length > 255 || /[<>:"|?*\\\x00-\x1f]/.test(part)
      || /[. ]$/.test(part) || reservedPath.test(part))) {
    throw new Error('npm 插件归档包含不安全的路径')
  }
  return parts
}

async function archiveContents(compressed: Buffer): Promise<Archive> {
  try {
    const data = await inflate(compressed, { maxOutputLength: expandedLimit })
    return await new Promise<Archive>((resolve, reject) => {
      const result: Archive = new Map()
      const spellings = new Map<string, string>()
      let count = 0
      let eof = false
      const put = (path: string, contents?: Buffer) => {
        const key = path.normalize('NFC').toLowerCase()
        const previous = spellings.get(key)
        if (previous !== undefined && (previous !== path || contents !== undefined || result.get(path) !== undefined)) {
          throw new Error('归档路径冲突')
        }
        spellings.set(key, path)
        result.set(path, contents)
      }
      const parser = new Parser({ strict: true, onReadEntry(entry) {
        const isDir = entry.type === 'Directory'
        if (++count > 4096 || (!isDir && entry.type !== 'File' && entry.type !== 'OldFile')) throw new Error('归档项目超量或类型不支持')
        const parts = archivePath(entry.path, isDir)
        for (let index = 1; index < parts.length; index++) put(parts.slice(0, index).join('/'))
        if (isDir && parts.length) put(parts.join('/'))
        if (!isDir) {
          const chunks: Buffer[] = []
          entry.on('data', chunk => chunks.push(chunk))
          entry.on('end', () => put(parts.join('/'), Buffer.concat(chunks)))
        }
        entry.resume()
      } })
      parser.once('ignoredEntry', () => reject(new Error('归档含有不支持的项目')))
      parser.once('error', reject)
      parser.once('eof', () => { eof = true })
      parser.once('end', () => eof ? resolve(result) : reject(new Error('归档不完整')))
      parser.end(data)
    })
  } catch {
    throw new Error('npm 插件归档无效、过大或包含不安全的项目')
  }
}

function exportEntry(value: unknown, depth = 0): string | undefined {
  if (typeof value === 'string') return value
  if (depth > 8) return undefined
  const conditions = object(value)
  for (const name of ['.', 'node', 'import', 'default']) {
    if (!Object.hasOwn(conditions, name)) continue
    const entry = exportEntry(conditions[name], depth + 1)
    if (entry) return entry
  }
  return undefined
}

function pluginEntry(contents: Archive, names: readonly string[], version: string) {
  const source = contents.get('package.json')
  if (!source || source.length > 512 * 1024) throw new Error('npm 插件归档缺少有效的 package.json')
  let metadata: JsonRecord
  try {
    metadata = object(JSON.parse(source.toString('utf8')))
  } catch {
    throw new Error('npm 插件的 package.json 无效')
  }
  if (typeof metadata.name !== 'string' || !names.includes(metadata.name) || metadata.version !== version || !validMarketPackage(metadata)) {
    throw new Error('npm 插件归档的名称、版本或命名规范不符')
  }
  const optional = object(metadata.optionalDependencies)
  for (const dependency of Object.keys(object(metadata.dependencies))) {
    if (!Object.hasOwn(optional, dependency) && !contents.get(`node_modules/${dependency}/package.json`)) {
      throw new Error('npm 插件需要未随包发布的依赖，请选择已打包依赖的版本')
    }
  }
  const entry = (exportEntry(metadata.exports) ?? (typeof metadata.main === 'string' ? metadata.main : 'index.js')).replace(/^\.\//, '')
  archivePath(`package/${entry}`, false)
  if (!['.js', '.mjs'].includes(posix.extname(entry)) || !contents.get(entry)) throw new Error('npm 插件归档缺少 .mjs 或 .js 入口文件')
  return { name: metadata.name, entry }
}

async function info(path: string) {
  return lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
}

async function matchesStage(root: string, archive: Archive, signal?: AbortSignal) {
  const seen = new Set<string>()
  async function visit(dir: string, prefix: string): Promise<boolean> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      signal?.throwIfAborted()
      const path = join(dir, entry.name)
      const key = `${prefix}${entry.name}`
      const expected = archive.get(key)
      if (!archive.has(key)) return false
      seen.add(key)
      if (entry.isDirectory() && expected === undefined) {
        if (!await visit(path, `${key}/`)) return false
      } else if (!entry.isFile() || expected === undefined || (await lstat(path)).size !== expected.length || !(await readFile(path)).equals(expected)) {
        return false
      }
    }
    return true
  }
  return await visit(root, '') && seen.size === archive.size
}

export async function fetchPluginTarball(name: string, version: string, request: typeof fetch = fetch,
  options: { registry?: string; integrity?: string; signal?: AbortSignal; timeout?: number; progress?: Progress } = {}) {
  if (!validName(name)) throw new Error('请输入有效的 npm 包名')
  if (!exactVersion(version)) throw new Error('请输入完整的 SemVer 版本，例如 1.2.3')
  const registry = new URL(normalizeNpmRegistry(options.registry ?? publicNpmRegistry))
  const { signal, timeout, progress } = options
  progress?.({ phase: 'manifest' })
  const metadata = await npmVersionManifest(registry, name, version, request, { signal, timeout })
  if (!validMarketPackage(metadata)) throw new Error(`市场插件包名应为 ${pluginPackagePrefix}<名称>`)
  const dist = object(metadata.dist)
  const tarball = typeof dist.tarball === 'string' ? URL.parse(dist.tarball) : null
  if (!tarball || tarball.origin !== registry.origin || !tarball.pathname.startsWith(registry.pathname) ||
      tarball.username || tarball.password || tarball.search || tarball.hash || !tarball.pathname.endsWith('.tgz')) {
    throw new Error('npm 插件下载地址必须属于所选注册表')
  }
  if (!validTarballIntegrity(dist.integrity)) throw new Error('npm 插件没有可验证的 SHA-512 完整性摘要')
  if (options.integrity && options.integrity !== dist.integrity) throw new Error('npm 插件 SHA-512 完整性摘要与清单不符')
  progress?.({ phase: 'download', received: 0 })
  const body = await requestBytes(tarball, compressedLimit, request,
    { signal, timeout, redirects: 5, progress: (received, total) => progress?.({ phase: 'download', received, total }) })
  progress?.({ phase: 'verify' })
  if (!timingSafeEqual(createHash('sha512').update(body).digest(), Buffer.from(dist.integrity.slice(7), 'base64'))) {
    throw new Error('npm 插件完整性校验失败')
  }
  return body
}

export async function stagePluginArchive(directory: string, expectedName: string | readonly string[], version: string, body: Buffer,
  register: (directory: string, entry: string, key: string) => Promise<unknown>, signal?: AbortSignal) {
  const names = typeof expectedName === 'string' ? [expectedName] : expectedName
  if (!names.length || !names.every(validName) || !exactVersion(version)) throw new Error('插件名称或完整版本号无效')
  if (body.byteLength > compressedLimit) throw new Error('npm 插件归档过大')
  const archive = await archiveContents(body)
  signal?.throwIfAborted()
  const { entry, name } = pluginEntry(archive, names, version)

  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory()) throw new Error('插件暂存目录无效')
  const market = await realpath(directory)
  const id = createHash('sha256').update(`${name}@${version}`).digest('hex')
  const stage = join(market, id)
  let created = false
  const existing = await info(stage)
  if (existing) {
    if (!existing.isDirectory() || !await matchesStage(stage, archive, signal)) throw new Error('暂存插件已被更改，请先检查市场目录')
  } else {
    const temporary = await mkdtemp(join(market, '.stage-'))
    try {
      for (const [path, contents] of archive) {
        signal?.throwIfAborted()
        const target = join(temporary, ...path.split('/'))
        if (contents === undefined) await mkdir(target, { mode: 0o700 })
        else await writeFile(target, contents, { flag: 'wx', mode: 0o600 })
      }
      await rename(temporary, stage)
      created = true
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }
  try {
    signal?.throwIfAborted()
    await register(stage, entry, id)
  } catch (error) {
    if (created) await rm(stage, { recursive: true, force: true })
    throw error
  }
  return { key: id, entry, name }
}

export async function installMarketPlugin(dataDir: string, name: string, version: string, register: Register, request: typeof fetch = fetch,
  options: { registry?: string; timeout?: number; archive?: Buffer; progress?: Progress; signal?: AbortSignal } = {}) {
  const body = options.archive ?? await fetchPluginTarball(name, version, request, options)
  let restartRequired = false
  const { key, entry } = await stagePluginArchive(join(dataDir, 'plugins', 'market'), name, version, body, async (_directory, entry, key) => {
    const result = object(await register(`${name}@${version}`, `market/${key}/${entry}`))
    restartRequired = result.restartRequired === true
  }, options.signal)
  if (restartRequired) return { name, version, source: `market/${key}/${entry}`, restartRequired, message: '已暂存，重启后应用新版本' }
  return { name, version, source: `market/${key}/${entry}`, enabled: false, message: '已安装，请在插件中心审核后启用' }
}

/** Verified archives kept by the "download" action so a later install can run offline. */
export class MarketDownloads {
  private readonly root: string

  constructor(root: string) {
    this.root = root
  }

  private key(name: string, version: string) {
    if (!validName(name) || !exactVersion(version)) throw new Error('插件名称或完整版本号无效')
    return createHash('sha256').update(`${name}@${version}`).digest('hex')
  }

  async list() {
    const files = await readdir(this.root).catch(() => [] as string[])
    const rows = await Promise.all(files.filter(file => /^[0-9a-f]{64}\.json$/u.test(file)).map(async file => {
      try {
        const record = object(JSON.parse(await readFile(join(this.root, file), 'utf8')))
        if (!validName(record.name) || !exactVersion(record.version) || this.key(record.name, record.version) !== file.slice(0, 64)) return []
        return [{ name: record.name, version: record.version, size: Number(record.size) || 0,
          downloaded: typeof record.downloaded === 'string' ? record.downloaded : '' }]
      } catch { return [] }
    }))
    return rows.flat()
  }

  async save(name: string, version: string, body: Buffer) {
    const key = this.key(name, version)
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const integrity = `sha512-${createHash('sha512').update(body).digest('base64')}`
    const temporary = join(this.root, `.${key}.${randomUUID()}.tgz`)
    await writeFile(temporary, body, { mode: 0o600 })
    await rename(temporary, join(this.root, `${key}.tgz`))
    await writeFile(join(this.root, `${key}.json`), JSON.stringify({ name, version, integrity, size: body.byteLength, downloaded: new Date().toISOString() }), { mode: 0o600 })
  }

  async read(name: string, version: string) {
    const key = this.key(name, version)
    const record = await readFile(join(this.root, `${key}.json`), 'utf8').then(text => object(JSON.parse(text)), () => undefined)
    if (!record) return undefined
    const body = await readFile(join(this.root, `${key}.tgz`)).catch(() => undefined)
    const expected = typeof record.integrity === 'string' && validTarballIntegrity(record.integrity) ? Buffer.from(record.integrity.slice(7), 'base64') : undefined
    if (!body || !expected || !timingSafeEqual(createHash('sha512').update(body).digest(), expected)) {
      await this.remove(name, version)
      return undefined
    }
    return body
  }

  async remove(name: string, version: string) {
    const key = this.key(name, version)
    await Promise.all(['tgz', 'json'].map(extension => rm(join(this.root, `${key}.${extension}`), { force: true })))
  }
}

/** Removes every staged copy of one market package after it has been unregistered. */
export async function removeStagedPackages(dataDir: string, name: string) {
  const root = join(dataDir, 'plugins', 'market')
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  let removed = 0
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[0-9a-f]{64}$/u.test(entry.name)) continue
    const manifest = await readFile(join(root, entry.name, 'package.json'), 'utf8').then(text => object(JSON.parse(text)), () => ({} as JsonRecord))
    if (manifest.name !== name) continue
    await rm(join(root, entry.name), { recursive: true, force: true })
    removed++
  }
  return removed
}

type PluginSummary = { id: string; name: string; label?: string; packageName: string; version?: string; pendingVersion?: string;
  description: string; enabled: boolean; canUninstall?: boolean; marketInstalled?: boolean; required: boolean; status: string }
type PluginManager = { install: Register; uninstall(id: string): Promise<void>; list(): PluginSummary[]; builtinId(name: string): string | undefined;
  useVersion(id: string, version: string, archive?: string, packageName?: string): Promise<unknown>; resetVersion(id: string): unknown;
  resetMarketVersion(name: string): unknown; retainOptionalBundle(): Promise<unknown> }
type OperationKind = 'download' | 'install' | 'update' | 'uninstall' | 'rollback' | 'remove-download'
type Operation = { id: string; name: string; kind: OperationKind; version?: string; state: 'running' | 'success' | 'error'
  steps: { time: string; text: string }[]; progress?: number; message?: string; started: string; finished?: string }

const operationLabels: Record<OperationKind, string> = {
  download: '下载', install: '安装', update: '更新', uninstall: '卸载', rollback: '回退', 'remove-download': '删除下载',
}

export const marketUpgradesService = 'mas.market.upgrades'
export type MarketUpgradeResult = {
  updated: number
  skipped: number
  restartRequired: boolean
  failures: { name: string; reason: string }[]
}
export interface MarketUpgrades {
  upgradeAll(): Promise<MarketUpgradeResult>
}
