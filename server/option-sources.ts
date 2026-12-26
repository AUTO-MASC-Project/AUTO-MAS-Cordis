/**
 * Option sources (docs/contracts/options.md): registered lists behind select / multiselect / json-object fields. The host
 * resolves their inputs, caches results in memory and on disk, falls back to the last good result, reads cloud data for
 * them and checks sourced values before they are saved.
 */
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AccessPrincipal } from './access.ts'
import type { Account, Script } from './execution.ts'
import type { InstallationSnapshot } from './environment/installations.ts'
import {
  FieldError, mergeOptions, selectedValues, visibleFields,
  type Field, type FieldOption, type FieldScalar, type OptionQuery, type OptionResult, type OptionText,
} from './fields.ts'
import type { SchemaNode } from './schema.ts'
import type { Input, UiGuard } from './ui.ts'

export type { OptionQuery, OptionResult } from './fields.ts'

export type CloudFetchOptions = {
  /** Timeout, 10 seconds by default, at most 30 seconds. */
  timeoutMs?: number
  /** Response body limit, 2 MiB by default, at most 16 MiB; larger responses fail. */
  maxBytes?: number
  /** How long a successful response is reused without going to the network, 30 minutes by default. */
  ttlMs?: number
  headers?: Record<string, string>
}

export type CloudFetch = {
  json(url: string, options?: CloudFetchOptions): Promise<unknown>
  text(url: string, options?: CloudFetchOptions): Promise<string>
}

export type OptionContext = {
  /** The submitted OptionQuery.values. */
  values: Readonly<Input>
  /** The saved script values.scriptId names; for sources with `adapter` the host checked it belongs to that adapter. */
  script?: Readonly<Script>
  /** The saved account values.accountId names; the host checked it belongs to `script`. */
  account?: Readonly<Account>
  /** The script program values.installationId names, or else the saved script's (docs/contracts/installations.md). */
  installation?: Readonly<InstallationSnapshot>
  /** The effective script configuration: script.adapterConfig overlaid with the non-empty values except scriptId / accountId. */
  config: Readonly<Input>
  /** OptionQuery.selected, only for sources with `cache: false`. */
  selected?: readonly FieldScalar[]
  /** Who queries from the console, only for sources with `cache: false` (lists filtered per user). Unset for server-side reads. */
  actor?: Readonly<AccessPrincipal>
  /** Aborted when the read (key, watch and resolve together) takes longer than 20 seconds. */
  signal: AbortSignal
  /** Cloud reads, only for sources that declare `cloud` (docs/contracts/options.md §2.6). */
  fetch: CloudFetch
  /** Marks the result stale with a reason, when part of the data could not be read but there is still something to give. */
  stale(message: string): void
}

export type OptionSourceSpec = {
  /** Owning adapter: values.scriptId must be one of its scripts. Filled in by the host for AdapterSpec.optionSources. */
  adapter?: string
  /**
   * Who may query. By default the lowest level that sees one of the adapter's fields using this source, 4 for other
   * sources. A function receives OptionQuery.values. The host also requires access to the script and account in the values.
   */
  access?: UiGuard<Input>
  /** 'options' (default) for select / multiselect; 'schema' for json-object sub forms. */
  output?: 'options' | 'schema'
  /**
   * Caching. false: read on every query, nothing is stored (host entities, plugin storage, live network lists).
   * Default `{}`: cached by key, and the last good result is kept on disk.
   */
  cache?: false | {
    /** Identity of the data, usually the install folder plus the choices that change the result. Defaults to stable JSON of config and values. */
    key?(context: OptionContext): string | Promise<string>
    /** The cache is invalid once the size or modification time of one of these files or folders changes. A folder only counts its own time. */
    watch?(context: OptionContext): string[] | Promise<string[]>
    /** Longest validity in milliseconds. Defaults to unlimited with `watch`, otherwise 60 seconds. */
    ttl?: number
  }
  /** Host names context.fetch may reach; needs an `option.cloud` exception. */
  cloud?: readonly string[]
  /** Parses a private file format of the script; needs an `option.local-format` exception. */
  localFormat?: boolean
  /** Built-in list used when reading fails and there is no last good result; needs an `option.hardcoded` exception. */
  fallback?: readonly FieldOption[]
  /** Reads the options. null means the field does not apply; throw a Chinese message on errors. */
  resolve(context: OptionContext): FieldOption[] | SchemaNode | null | Promise<FieldOption[] | SchemaNode | null>
}

type Accessors = {
  /** Folder holding `option-cache/`. Without it only the memory cache is used. */
  cacheDir?: string
  script(id: string): Readonly<Script> | undefined
  account(id: string): Readonly<Account> | undefined
  installation?(id: string): Readonly<InstallationSnapshot> | undefined
  /** Replaces globalThis.fetch for cloud reads. */
  fetch?: typeof globalThis.fetch
  /** Runs one cloud read with the fetch that follows the host's proxy setting. Without it cloud reads connect directly. */
  network?<T>(operation: (load: typeof globalThis.fetch) => Promise<T>): Promise<T>
}

type CacheEntry = { result: OptionResult; fingerprint: (string | null)[]; at: number }
type FetchEntry = { key: string; body: string; at: number }

const resolveTimeout = 20_000
/** Entries kept in each memory map; the least recently used go first. */
const memoryLimit = 500
/** Files kept in each disk cache folder, and their longest age. */
const diskLimit = 1000
const diskMaxAge = 30 * 24 * 60 * 60_000
const pruneInterval = 60 * 60_000
const defaultTtl = 60_000
const fetchRetryInterval = 10_000
const maxRedirects = 5
const sourceName = /^[A-Za-z0-9][\w-]*(?:\.[\w-]+)+$/u
const exceptionKinds = [['cloud', 'option.cloud'], ['localFormat', 'option.local-format'], ['fallback', 'option.hardcoded']] as const

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isScalar(value: unknown): value is FieldScalar {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean'
}

function isEmpty(value: unknown) {
  return value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length)
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (record(value)) {
    return `{${Object.keys(value).sort().filter(key => value[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function hash(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

function reason(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function localTime(at: number) {
  return new Date(at).toLocaleString('zh-CN', { hour12: false })
}

function mib(bytes: number) {
  return Math.round(bytes / 1024 / 1024 * 100) / 100
}

const localeName = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u

/** The well-formed texts of FieldOption.translations, or undefined when there are none. */
function cleanTranslations(value: unknown): FieldOption['translations'] {
  if (!record(value)) return
  const entries = Object.entries(value).flatMap(([locale, texts]): [string, OptionText][] => {
    if (!localeName.test(locale) || !record(texts)) return []
    const kept = (['label', 'group', 'description'] as const).flatMap(key => typeof texts[key] === 'string' && texts[key] ? [[key, texts[key]]] : [])
    return kept.length ? [[locale, Object.fromEntries(kept) as OptionText]] : []
  })
  return entries.length ? Object.fromEntries(entries) : undefined
}

/** Validates what a source returned, keeping only well-formed options. */
function cleanOptions(value: unknown): FieldOption[] {
  if (!Array.isArray(value)) throw new Error('选项源返回的不是选项列表')
  return value.flatMap(option => {
    if (!record(option) || !isScalar(option.value)) return []
    const label = typeof option.label === 'string' && option.label ? option.label : String(option.value)
    const translations = cleanTranslations(option.translations)
    return [{ label, value: option.value,
      ...typeof option.group === 'string' && option.group ? { group: option.group } : {},
      ...typeof option.description === 'string' && option.description ? { description: option.description } : {},
      ...option.disabled === true ? { disabled: true } : {},
      ...translations ? { translations } : {} }]
  })
}

/** Reads an OptionQuery from untrusted input. */
export function optionQuery(input: unknown): OptionQuery {
  if (input === undefined || input === null) return {}
  if (!record(input)) throw new Error('选项查询格式无效')
  const { values, selected, refresh } = input
  if (values !== undefined && !record(values)) throw new Error('选项查询的 values 必须是对象')
  if (selected !== undefined && (!Array.isArray(selected) || !selected.every(isScalar))) throw new Error('选项查询的 selected 必须是值列表')
  if (refresh !== undefined && typeof refresh !== 'boolean') throw new Error('选项查询的 refresh 必须是布尔值')
  return { ...values ? { values } : {}, ...selected ? { selected } : {}, ...refresh ? { refresh } : {} }
}

/** Checks a source's name and the exceptions its cloud / localFormat / fallback need. Throws on the first problem. */
export function checkOptionSource(name: string, spec: OptionSourceSpec,
  exceptions: readonly { kind: string; scope?: readonly string[] }[] = []) {
  if (typeof name !== 'string' || !sourceName.test(name)) throw new Error(`选项源名称无效：${String(name)}，应为 <前缀>.<名称>`)
  if (spec.adapter !== undefined && !name.startsWith(`${spec.adapter}.`)) throw new Error(`专项 ${spec.adapter} 的选项源 ${name} 必须以 ${spec.adapter}. 开头`)
  if (typeof spec.resolve !== 'function') throw new Error(`选项源 ${name} 缺少 resolve`)
  if (spec.output !== undefined && spec.output !== 'options' && spec.output !== 'schema') throw new Error(`选项源 ${name} 的 output 无效`)
  if (spec.cloud !== undefined && (!Array.isArray(spec.cloud) || !spec.cloud.length || !spec.cloud.every(host => typeof host === 'string' && host))) {
    throw new Error(`选项源 ${name} 的 cloud 必须是非空的主机名列表`)
  }
  for (const [property, kind] of exceptionKinds) {
    const used = property === 'localFormat' ? spec.localFormat === true : spec[property] !== undefined
    if (used && !exceptions.some(exception => exception.kind === kind && exception.scope?.includes(name))) {
      throw new Error(`选项源 ${name} 使用了 ${property}，但没有声明 scope 包含它的 ${kind} 例外`)
    }
  }
}

const failed = (message: string): OptionResult => ({ applicable: true, state: 'failed', options: [], message })

/** The built-in fallback when there is nothing better (§2.5 step 4), otherwise failed. */
function fallbackOr(spec: OptionSourceSpec, message: string): OptionResult {
  return spec.fallback ? { applicable: true, state: 'stale', options: cleanOptions(spec.fallback), message } : failed(message)
}

/** Sets `key` as the most recently used entry of `map` and drops the oldest beyond the limit. */
function remember<K, V>(map: Map<K, V>, key: K, value: V) {
  map.delete(key)
  map.set(key, value)
  for (const oldest of map.keys()) {
    if (map.size <= memoryLimit) break
    map.delete(oldest)
  }
}

/** Response headers that make a cloud response personal: such responses are not written to disk. */
const privateHeaders = new Set(['authorization', 'cookie', 'proxy-authorization'])

export class OptionSources {
  private readonly specs = new Map<string, OptionSourceSpec>()
  private readonly memory = new Map<string, CacheEntry>()
  private readonly pending = new Map<string, Promise<OptionResult>>()
  private readonly responses = new Map<string, FetchEntry>()
  private readonly attempts = new Map<string, number>()
  private readonly accessors: Accessors
  private lastPrune = 0

  constructor(accessors: Accessors) {
    this.accessors = accessors
  }

  has(name: string) { return this.specs.has(name) }

  get(name: string) { return this.specs.get(name) }

  /** Adds a checked source. Returns the function that removes it. */
  add(name: string, spec: OptionSourceSpec) {
    if (this.specs.has(name)) throw new Error(`重复注册选项源: ${name}`)
    this.specs.set(name, spec)
    return () => {
      if (this.specs.get(name) === spec) this.specs.delete(name)
    }
  }

  /** The options of `name` for `query`, following the read order of docs/contracts/options.md §2.5. Never throws for read errors. */
  async resolve(name: string, query: OptionQuery = {}, actor?: AccessPrincipal): Promise<OptionResult> {
    const spec = this.specs.get(name)
    if (!spec) throw new Error(`选项源不存在：${name}`)
    const values: Input = { ...query.values }
    let script: Readonly<Script> | undefined
    let account: Readonly<Account> | undefined
    if (!isEmpty(values.scriptId)) {
      script = typeof values.scriptId === 'string' ? this.accessors.script(values.scriptId) : undefined
      if (!script || spec.adapter !== undefined && script.adapter !== spec.adapter) return failed('未找到对应托管')
    }
    if (!isEmpty(values.accountId)) {
      account = typeof values.accountId === 'string' ? this.accessors.account(values.accountId) : undefined
      if (!account || !script || account.scriptId !== script.id) return failed('账号不属于该托管')
    }
    const overlay = Object.fromEntries(Object.entries(values).filter(([key, value]) => key !== 'scriptId' && key !== 'accountId' && !isEmpty(value)))
    const config = { ...script?.adapterConfig as Input | undefined, ...overlay }
    const installationId = typeof values.installationId === 'string' && values.installationId.trim() ? values.installationId.trim() : script?.installationId
    const installation = installationId ? this.accessors.installation?.(installationId) : undefined
    const cache = spec.cache === false ? undefined : spec.cache ?? {}
    const controller = new AbortController()
    let staleMessage: string | undefined
    const context: OptionContext = {
      values, config, signal: controller.signal,
      ...script ? { script } : {}, ...account ? { account } : {}, ...installation ? { installation } : {},
      ...!cache && query.selected ? { selected: query.selected } : {},
      ...!cache && actor ? { actor } : {},
      fetch: this.cloud(name, spec, query.refresh === true, controller.signal, message => { staleMessage ??= message }),
      stale: message => { staleMessage ??= String(message) },
    }
    // One 20 second budget covers key, watch and resolve of this read.
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error('读取选项超时'))
        reject(new Error('读取选项超时'))
      }, resolveTimeout)
    })
    timeout.catch(() => {})
    const bounded = <T>(work: T | Promise<T>) => Promise.race([Promise.resolve(work), timeout])
    const read = async (): Promise<OptionResult> => {
      const value = await bounded(spec.resolve(context))
      const resolvedAt = new Date().toISOString()
      const result: OptionResult = value === null ? { applicable: false, state: 'fresh', options: [], resolvedAt }
        : spec.output === 'schema' ? { applicable: true, state: 'fresh', options: [], schema: value as SchemaNode, resolvedAt }
        : { applicable: true, state: 'fresh', options: cleanOptions(value), resolvedAt }
      if (staleMessage !== undefined) Object.assign(result, { state: 'stale', message: staleMessage })
      return result
    }
    try {
      if (!cache) {
        try { return await read() } catch (error) { return failed(reason(error)) }
      }
      let file: string
      try { file = hash(`${name}\0${cache.key ? await bounded(cache.key(context)) : stableJson({ config, values })}`) }
      catch (error) { return fallbackOr(spec, reason(error)) }
      // A manual refresh never joins a normal read: that one may answer from the cache.
      const pendingKey = `${file}:${query.refresh === true}`
      const running = this.pending.get(pendingKey)
      if (running) return await running
      const task = (async (): Promise<OptionResult> => {
        let fingerprint: (string | null)[] = []
        let entry: CacheEntry | undefined
        try {
          fingerprint = await this.fingerprint(cache.watch ? await bounded(cache.watch(context)) : [])
          entry = this.memory.get(file) ?? await this.readEntry(file)
          const ttl = cache.ttl ?? (cache.watch ? Infinity : defaultTtl)
          // A stale result is retried sooner, so data that was missing once does not stay missing.
          const limit = entry?.result.state === 'stale' ? Math.min(ttl, defaultTtl) : ttl
          if (!query.refresh && entry && Date.now() - entry.at <= limit && stableJson(entry.fingerprint) === stableJson(fingerprint)) {
            remember(this.memory, file, entry)
            return entry.result
          }
          const result = await read()
          const saved: CacheEntry = { result, fingerprint, at: Date.now() }
          remember(this.memory, file, saved)
          // An empty list is no use as an offline fallback; keeping it would only grow the disk cache (e.g. a half typed path).
          if (result.options.length || result.schema) await this.writeEntry(file, saved)
          return result
        } catch (error) {
          const message = reason(error)
          entry ??= this.memory.get(file) ?? await this.readEntry(file)
          if (entry) return { ...entry.result, state: 'stale', message }
          return fallbackOr(spec, message)
        }
      })().finally(() => this.pending.delete(pendingKey))
      this.pending.set(pendingKey, task)
      return await task
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Checks sourced values before they are saved (docs/contracts/options.md §2.8). Only visible select / multiselect fields
   * with a source are checked; stored values, static options and custom values pass without asking the source.
   * `unread: 'ignore'` lets values pass while their source cannot be read, for checks before a run.
   */
  async checkSourcedValues(fields: readonly Field[], input: Readonly<Input>,
    options: { context?: Readonly<Input>; previous?: Readonly<Input>; keys?: readonly string[]; unread?: 'ignore' } = {}): Promise<void> {
    const context = options.context ?? input
    for (const field of visibleFields(fields, input, context)) {
      const kind = field.kind ?? 'text'
      if (!field.source || (kind !== 'select' && kind !== 'multiselect')) continue
      if (options.keys && !options.keys.includes(field.key)) continue
      const chosen = selectedValues(field, input[field.key])
      if (!chosen?.length) continue
      const stored = options.previous?.[field.key]
      const kept = (value: FieldScalar) => Array.isArray(stored) ? stored.includes(value) : stored === value
      const statics = mergeOptions(field)
      const fresh = chosen.filter(value => !kept(value) && !statics.some(option => option.value === value))
      if (!fresh.length || field.allowCustom) continue
      if (!this.specs.has(field.source)) throw new FieldError(field.key, `${field.label}的选项源不可用：${field.source}（提供它的插件可能未启用）`)
      const values: Input = {}
      for (const key of [field.sourceBy, ...field.sourceInputs ?? []]) {
        if (!key) continue
        const value = Object.hasOwn(input, key) ? input[key] : context[key]
        if (!isEmpty(value)) values[key] = value
      }
      for (const key of ['scriptId', 'accountId']) if (!isEmpty(context[key])) values[key] = context[key]
      const result = await this.resolve(field.source, { values })
      if (result.state === 'failed' && options.unread === 'ignore') continue
      if (result.state === 'failed') throw new FieldError(field.key, `暂时无法读取${field.label}的选项（${result.message ?? '未知错误'}），请刷新选项后重试`)
      if (!result.applicable) throw new FieldError(field.key, `${field.label}当前不适用`)
      for (const value of fresh) {
        const option = result.options.find(item => item.value === value)
        if (!option) throw new FieldError(field.key, `${field.label}的选项无效：${String(value)}`)
        if (option.disabled) throw new FieldError(field.key, `${field.label}的选项当前不可用：${option.label}`)
      }
    }
  }

  private async fingerprint(paths: readonly string[]) {
    return Promise.all(paths.map(async path => {
      try {
        const info = await stat(path)
        return `${info.size}:${info.mtimeMs}`
      } catch { return null }
    }))
  }

  private cachePath(...parts: string[]) {
    return this.accessors.cacheDir ? join(this.accessors.cacheDir, 'option-cache', ...parts) : undefined
  }

  private async readJson(path: string | undefined): Promise<unknown> {
    if (!path) return undefined
    try { return JSON.parse(await readFile(path, 'utf8')) } catch { return undefined }
  }

  private async writeJson(path: string | undefined, value: unknown) {
    if (!path) return
    // The disk cache is only a speed-up and offline fallback; failing to write it must not fail the read.
    try {
      await mkdir(join(path, '..'), { recursive: true })
      const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
      await writeFile(temporary, JSON.stringify(value))
      await rename(temporary, path)
    } catch { /* ignored */ }
    void this.prune()
  }

  /** Drops disk cache files older than 30 days and the oldest beyond the count limit, at most once an hour. */
  private async prune() {
    const root = this.cachePath()
    if (!root || Date.now() - this.lastPrune < pruneInterval) return
    this.lastPrune = Date.now()
    for (const folder of [root, join(root, 'fetch')]) {
      try {
        const files = await Promise.all((await readdir(folder, { withFileTypes: true }))
          .filter(item => item.isFile() && item.name.endsWith('.json'))
          .map(async item => ({ path: join(folder, item.name), at: (await stat(join(folder, item.name))).mtimeMs })))
        files.sort((a, b) => b.at - a.at)
        const now = Date.now()
        await Promise.all(files.filter((file, index) => index >= diskLimit || now - file.at > diskMaxAge)
          .map(file => rm(file.path, { force: true })))
      } catch { /* a missing or busy folder is pruned next time */ }
    }
  }

  private async readEntry(file: string): Promise<CacheEntry | undefined> {
    const entry = await this.readJson(this.cachePath(`${file}.json`))
    if (!record(entry) || !record(entry.result) || !Array.isArray(entry.fingerprint) || typeof entry.at !== 'number') return
    const result = entry.result as OptionResult
    if (typeof result.applicable !== 'boolean' || !Array.isArray(result.options)) return
    return { result: { ...result, options: cleanOptions(result.options) }, fingerprint: entry.fingerprint as (string | null)[], at: entry.at }
  }

  private writeEntry(file: string, entry: CacheEntry) {
    return this.writeJson(this.cachePath(`${file}.json`), entry)
  }

  /** context.fetch of one read. */
  private cloud(name: string, spec: OptionSourceSpec, refresh: boolean, signal: AbortSignal, stale: (message: string) => void): CloudFetch {
    const text = async (url: string, options: CloudFetchOptions = {}, parse?: (body: string) => unknown) => {
      if (!spec.cloud?.length) throw new Error(`选项源 ${name} 没有声明 cloud，不能读取云端数据`)
      const target = this.allowedUrl(spec, url)
      // Responses are per source and per request headers, so one source never gets a response fetched with another's credentials.
      const headers = Object.fromEntries(Object.entries(options.headers ?? {}).map(([header, value]) => [header.toLowerCase(), value]))
      const key = hash(`${name}\0${target.href}\0${stableJson(headers)}`)
      const personal = Object.keys(headers).some(header => privateHeaders.has(header))
      const ttl = Math.max(0, options.ttlMs ?? 30 * 60_000)
      const path = personal ? undefined : this.cachePath('fetch', `${key}.json`)
      let cached = this.responses.get(key)
      if (!cached) {
        const saved = await this.readJson(path)
        if (record(saved) && saved.key === key && typeof saved.body === 'string' && typeof saved.at === 'number') {
          cached = { key, body: saved.body, at: saved.at }
          remember(this.responses, key, cached)
        }
      }
      const now = Date.now()
      const recent = now - (this.attempts.get(key) ?? -Infinity) < fetchRetryInterval
      if (cached && (!refresh && now - cached.at <= ttl || refresh && recent)) return cached.body
      remember(this.attempts, key, now)
      try {
        const body = await this.download(spec, target, options, signal)
        parse?.(body)
        const entry = { key, body, at: Date.now() }
        remember(this.responses, key, entry)
        await this.writeJson(path, entry)
        return body
      } catch (error) {
        const cause = signal.aborted ? '请求超时' : reason(error)
        if (!cached) throw new Error(`云端数据获取失败：${cause}`)
        stale(`云端数据暂不可用（${cause}），使用 ${localTime(cached.at)} 的缓存`)
        return cached.body
      }
    }
    const parseJson = (body: string) => {
      try { return JSON.parse(body) as unknown } catch { throw new Error('响应不是有效的 JSON') }
    }
    return {
      text: (url, options) => text(url, options),
      json: async (url, options) => parseJson(await text(url, options, parseJson)),
    }
  }

  private allowedUrl(spec: OptionSourceSpec, url: string | URL) {
    let target: URL
    try { target = new URL(url) } catch { throw new Error(`云端地址无效：${String(url)}`) }
    if (target.protocol !== 'https:') throw new Error(`云端地址必须使用 https：${target.href}`)
    const host = target.hostname.toLowerCase()
    if (!spec.cloud?.some(allowed => allowed.toLowerCase() === host)) throw new Error(`云端地址的主机不在选项源声明的 cloud 列表中：${host}`)
    return target
  }

  /** GET with manual redirects (every hop is checked against `cloud`), a timeout and a streamed size limit. */
  private download(spec: OptionSourceSpec, url: URL, options: CloudFetchOptions, parent: AbortSignal): Promise<string> {
    const read = (load: typeof globalThis.fetch) => this.downloadWith(load, spec, url, options, parent)
    if (this.accessors.fetch) return read(this.accessors.fetch)
    return this.accessors.network ? this.accessors.network(read) : read(globalThis.fetch)
  }

  private async downloadWith(fetcher: typeof globalThis.fetch, spec: OptionSourceSpec, url: URL, options: CloudFetchOptions, parent: AbortSignal) {
    const timeoutMs = Math.min(Math.max(1, options.timeoutMs ?? 10_000), 30_000)
    const maxBytes = Math.min(Math.max(1, options.maxBytes ?? 2 * 1024 * 1024), 16 * 1024 * 1024)
    const signal = AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)])
    let target = url
    for (let hop = 0; ; hop++) {
      let response: Response
      try {
        response = await fetcher(target, { headers: options.headers, redirect: 'manual', signal })
      } catch (error) {
        if (signal.aborted) throw new Error('请求超时')
        throw new Error(`网络错误：${reason(error)}`)
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {})
        const location = response.headers.get('location')
        if (!location || hop >= maxRedirects) throw new Error('重定向过多或缺少目标地址')
        target = this.allowedUrl(spec, new URL(location, target))
        continue
      }
      // A fetch that followed redirects itself still reports where it ended.
      if (response.url) this.allowedUrl(spec, response.url)
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`HTTP ${response.status}`)
      }
      const declared = Number(response.headers.get('content-length'))
      const tooLarge = () => new Error(`响应超过 ${mib(maxBytes)} MiB`)
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel().catch(() => {})
        throw tooLarge()
      }
      if (!response.body) return ''
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let size = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.byteLength
          if (size > maxBytes) {
            await reader.cancel().catch(() => {})
            throw tooLarge()
          }
          chunks.push(value)
        }
      } catch (error) {
        if (signal.aborted) throw new Error('请求超时')
        throw error
      }
      return Buffer.concat(chunks).toString('utf8')
    }
  }
}
