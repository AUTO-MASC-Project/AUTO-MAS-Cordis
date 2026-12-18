/**
 * Script programs: installed programs that scripts run (MAA, BAAH, MaaFramework projects…). Providers registered by
 * adapter plugins recognise a kind of program, read its version and describe where updates come from; the host checks,
 * downloads and installs updates for all of them, by hand or before a run.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { optionalText } from '../adapters.ts'
import type { SealedField } from '../field-secrets.ts'
import type { MasFiles } from '../files.ts'
import { compareMirrorVersions, type MirrorChannel, type MirrorChyan, type MirrorResource } from '../mirrorchyan.ts'
import type { Row, Store } from '../storage.ts'
import type { Field } from '../ui.ts'
import { downloadVerified } from '../verified-download.ts'
import { contentRoot, extractArchive, installArchive } from './archive.ts'
import { githubDownloadHosts, latestGithubRelease, type GithubResource } from './github.ts'

export type UpdateSource = 'none' | 'mirrorchyan' | 'github'

export type InstallationUpdate = {
  source: UpdateSource
  channel: MirrorChannel
  /** Sealed Mirror酱 CDK of this program. Empty uses the global CDK. */
  cdk?: SealedField
  /** Check and install updates in the run's「更新脚本程序」stage. */
  beforeRun: boolean
}

export type InstallationCheck = { at: number; source?: UpdateSource; latest?: string; available?: boolean; error?: string; note?: string }

export type Installation = Row & {
  name: string
  /** Provider ID. */
  kind: string
  /** Installation directory, or the executable for file providers. */
  path: string
  enabled: boolean
  version?: string
  update: InstallationUpdate
  lastCheck?: InstallationCheck
}

/** What a run snapshot carries as `script.installation`. */
export type InstallationSnapshot = { id: string; name: string; kind: string; path: string; version?: string }

export type InstallArtifact = {
  /** The downloaded archive or installer. */
  file: string
  type: 'full' | 'incremental'
  version: string
  source: 'mirrorchyan' | 'github'
}

export type InstallContext = {
  signal: AbortSignal
  log(line: string): void
  /** Empty working directory of this update, removed afterwards. */
  work: string
  /** Installs an archive the default way: extract, then replace or patch the installation directory with rollback. */
  installArchive(file: string, type: 'full' | 'incremental'): Promise<void>
  /** Extracts a zip or tar.gz archive into a new directory under `work` and returns it, for providers that install selected files. */
  extract(file: string): Promise<string>
}

export type InstallationAction = {
  id: string
  label: string
  confirm?: string
  run(installation: Readonly<Installation>, context: { signal: AbortSignal; log(line: string): void }): Promise<unknown>
}

export type InstallationProvider = {
  label: string
  /** Whether `path` is the installation directory or a program file. */
  pathKind: 'file' | 'directory'
  /** Hint under the path field. */
  pathHint?: string
  /** Recognises the program at `path` and reads its version. Throws when `path` is not this kind of program. */
  inspect(path: string, signal: AbortSignal): Promise<{ version?: string; name?: string }>
  /** Mirror酱 resource of this installation, when the program is published there. */
  mirrorchyan?(installation: Readonly<Installation>): MirrorResource | undefined | Promise<MirrorResource | undefined>
  /** GitHub releases of this installation, used without a CDK or when Mirror酱 has no download. */
  github?(installation: Readonly<Installation>): GithubResource | undefined | Promise<GithubResource | undefined>
  /** Version order when the program does not use semantic versions. Positive when `remote` is newer. */
  compareVersions?(remote: string, current: string): number
  /** Relative paths of user data that updates never delete or overwrite, such as configuration and logs. */
  preserve?: readonly string[]
  /** Replaces the default archive installation, for installers or special layouts. */
  install?(installation: Readonly<Installation>, artifact: InstallArtifact, context: InstallContext): Promise<void>
  /** Steps after the program itself is updated, such as resource updates. Also runs when the program is current. */
  afterUpdate?(installation: Readonly<Installation>, context: { signal: AbortSignal; log(line: string): void }): Promise<void>
  /** Installations found on this host. */
  discover?(signal: AbortSignal): Promise<{ name: string; path: string }[]>
  /** Extra row actions of the installations page. */
  actions?: readonly InstallationAction[]
}

export type UpdateResult = {
  updated: boolean
  from?: string
  to?: string
  source?: UpdateSource
  available?: boolean
  /** Why nothing was installed. */
  reason?: string
  cdkProblem?: string
}

type Plan = {
  current?: string; latest?: string; available: boolean; source: UpdateSource; reason?: string; cdkProblem?: string
  fetch?(work: string): Promise<InstallArtifact>
  /** A full package, when an incremental one cannot be applied. */
  full?(work: string): Promise<InstallArtifact>
}

export const builtinExecutable: InstallationProvider = {
  label: '可执行程序', pathKind: 'file', pathHint: '只登记路径，不检查更新。',
  async inspect(path) {
    const info = await stat(path).catch(() => undefined)
    if (!info?.isFile()) throw new Error('请选择存在的程序文件')
    return { name: basename(path).replace(/\.[^.]+$/u, '') }
  },
}

const sourceLabels: Record<UpdateSource, string> = { none: '不更新', mirrorchyan: 'Mirror酱', github: 'GitHub' }
export const updateSourceOptions = Object.entries(sourceLabels).map(([value, label]) => ({ value, label }))
export const channelOptions = [{ value: 'stable', label: '稳定版' }, { value: 'beta', label: '公测版' }, { value: 'alpha', label: '内测版' }]

export type InstallationServices = {
  mirrorchyan(): MirrorChyan | undefined
  /** Reveals the sealed CDK of an installation. */
  revealCdk(installation: Installation): Promise<string | undefined>
  /** Holds the installation's resources against runs while it is updated by hand. */
  claim?(installation: Installation): () => void
}

export class InstallationRegistry {
  private readonly store: Store
  private readonly services: InstallationServices
  private readonly files?: MasFiles
  private readonly providers = new Map<string, InstallationProvider>([['executable', builtinExecutable]])
  /** Progress line of each installation being updated or maintained. */
  private readonly tasks = new Map<string, string>()
  private readonly changed: () => void

  constructor(store: Store, services: InstallationServices, options: { files?: MasFiles; changed?: () => void } = {}) {
    this.store = store
    this.services = services
    this.files = options.files
    this.changed = options.changed ?? (() => {})
  }

  register(kind: string, provider: InstallationProvider) {
    if (!/^[a-z][a-z\d-]{0,47}$/u.test(kind)) throw new Error(`脚本程序类型 ID 无效: ${kind}`)
    if (this.providers.has(kind)) throw new Error(`脚本程序类型已注册: ${kind}`)
    this.providers.set(kind, provider)
    return () => { if (this.providers.get(kind) === provider) this.providers.delete(kind) }
  }

  provider(kind: string | undefined) { return kind ? this.providers.get(kind) : undefined }

  requireProvider(kind: string) {
    const provider = this.providers.get(kind)
    if (!provider) throw new Error(`脚本程序类型 ${kind} 未启用，请启用提供它的插件`)
    return provider
  }

  kinds() { return [...this.providers].map(([kind, provider]) => ({ kind, provider })) }

  label(kind: string | undefined) { return this.provider(kind)?.label ?? kind ?? '' }

  get(id: string) { return this.store.get<Installation>('installations', id) }
  list() { return this.store.list<Installation>('installations') }

  /** Progress of the update or action running on an installation. */
  progress(id: string) { return this.tasks.get(id) }

  /** The directory updates are installed into. */
  root(installation: Pick<Installation, 'kind' | 'path'>) {
    return this.provider(installation.kind)?.pathKind === 'file' ? dirname(installation.path) : installation.path
  }

  snapshot(installation: Installation): InstallationSnapshot {
    return { id: installation.id, name: installation.name, kind: installation.kind, path: installation.path, version: installation.version }
  }

  /** Checks a path for a kind and returns what the provider recognised. */
  async inspect(kind: string, path: string, signal = AbortSignal.timeout(20_000)) {
    if (!isAbsolute(path)) throw new Error('请选择主机上的绝对路径')
    return this.requireProvider(kind).inspect(path, signal)
  }

  async discover(kind: string, signal = AbortSignal.timeout(30_000)) {
    const provider = this.requireProvider(kind)
    if (!provider.discover) throw new Error(`${provider.label}不支持自动发现`)
    const known = new Set(this.list().map(item => item.path.toLowerCase()))
    const found = (await provider.discover(signal)).filter(item => isAbsolute(item.path) && !known.has(item.path.toLowerCase()))
    let count = 0
    for (const item of found) {
      const detected = await provider.inspect(item.path, signal).catch(() => undefined)
      if (!detected) continue
      this.store.put<Installation>('installations', { id: randomUUID(), name: optionalText(item.name) || detected.name || provider.label, kind, path: item.path,
        enabled: true, version: detected.version, update: { source: provider.mirrorchyan ? 'mirrorchyan' : provider.github ? 'github' : 'none', channel: 'stable', beforeRun: false } })
      count++
    }
    return { count }
  }

  private compare(provider: InstallationProvider, remote: string, current: string) {
    try { return (provider.compareVersions ?? compareMirrorVersions)(remote, current) }
    catch { return remote.replace(/^v/iu, '') === current.replace(/^v/iu, '') ? 0 : 1 }
  }

  private async plan(installation: Installation, signal: AbortSignal, log: (line: string) => void): Promise<Plan> {
    const provider = this.requireProvider(installation.kind)
    const current = (await provider.inspect(installation.path, signal).catch(() => undefined))?.version ?? installation.version
    const { source, channel } = installation.update
    if (source === 'none') return { current, available: false, source, reason: '未设置更新源' }
    const newer = (latest: string) => !current || this.compare(provider, latest, current) > 0
    const github = async (cdkProblem?: string): Promise<Plan> => {
      const resource = await provider.github?.(installation)
      if (!resource) throw new Error(cdkProblem ? `Mirror酱无法下载（${cdkProblem}），且该程序没有 GitHub 更新源` : '该程序没有 GitHub 更新源')
      const release = await latestGithubRelease(resource, channel, signal)
      const available = newer(release.version)
      const plan: Plan = { current, latest: release.version, available, source: 'github', cdkProblem, reason: available ? undefined : '已是最新版本' }
      if (!available) return plan
      const asset = release.assets.find(item => resource.asset(item.name))
      if (!asset) return { ...plan, reason: 'GitHub 发行版缺少适用于当前系统且带 SHA-256 的安装包' }
      plan.fetch = async work => ({ file: await downloadVerified({ url: asset.url, directory: work, name: asset.name.replace(/[^\w.-]/gu, '_'), sha256: asset.sha256, size: asset.size,
        maxBytes: asset.size, signal, hosts: githubDownloadHosts, headers: { 'User-Agent': 'AutoMascWebui' } }), type: 'full', version: release.version, source: 'github' })
      return plan
    }
    if (source === 'github') return github()
    const mirror = this.services.mirrorchyan()
    const resource = await provider.mirrorchyan?.(installation)
    if (!resource) return github()
    if (!mirror) {
      if (provider.github) return github('Mirror酱插件未启用')
      throw new Error('请启用 Mirror酱插件')
    }
    const cdk = mirror.resolveCdk(await this.services.revealCdk(installation))
    const check = await mirror.check(resource, { channel, currentVersion: current, cdk, signal })
    const available = newer(check.version)
    const cdkProblem = check.cdk.problem ?? (cdk ? undefined : '未填写 CDK')
    if (!available) return { current, latest: check.version, available, source: 'mirrorchyan', cdkProblem: check.cdk.problem, reason: '已是最新版本' }
    const download = check.download
    if (!download) {
      if (provider.github) {
        log(`Mirror酱无法下载（${cdkProblem}），改用 GitHub`)
        return github(cdkProblem)
      }
      return { current, latest: check.version, available, source: 'mirrorchyan', cdkProblem, reason: `需要可用的 Mirror酱 CDK（${cdkProblem}）` }
    }
    const fetchFull = async (work: string): Promise<InstallArtifact> => {
      const again = await mirror.check(resource, { channel, cdk, signal })
      if (!again.download) throw new Error('Mirror酱未返回完整包')
      return { file: await mirror.download(again.download, work, { name: 'full.zip', signal }), type: 'full', version: again.version, source: 'mirrorchyan' }
    }
    return { current, latest: check.version, available, source: 'mirrorchyan',
      fetch: async work => ({ file: await mirror.download(download, work, { signal }), type: download.type, version: check.version, source: 'mirrorchyan' }),
      full: download.type === 'incremental' ? fetchFull : undefined }
  }

  private record(id: string, check: InstallationCheck, version?: string) {
    const current = this.get(id)
    if (current) this.store.put<Installation>('installations', { ...current, ...version ? { version } : {}, lastCheck: check })
  }

  /** Looks for a newer version without installing anything. */
  async check(id: string, signal = AbortSignal.timeout(60_000)): Promise<UpdateResult> {
    const installation = this.require(id)
    try {
      const plan = await this.plan(installation, signal, () => {})
      this.record(id, { at: Date.now(), source: plan.source, latest: plan.latest, available: plan.available, note: plan.reason ?? (plan.cdkProblem ? `CDK：${plan.cdkProblem}` : undefined) }, plan.current)
      return { updated: false, from: plan.current, to: plan.latest, source: plan.source, available: plan.available, reason: plan.reason, cdkProblem: plan.cdkProblem }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.record(id, { at: Date.now(), source: installation.update.source, error: message })
      throw error
    }
  }

  private require(id: unknown) {
    const installation = this.get(optionalText(id))
    if (!installation) throw new Error('脚本程序不存在')
    return installation
  }

  /**
   * Checks and installs an update. `claimed` is set when the caller already holds the installation's resources (a run).
   * Throws on failure; the previous version stays installed.
   */
  async update(id: string, options: { signal: AbortSignal; log(line: string): void; claimed?: boolean }): Promise<UpdateResult> {
    const installation = this.require(id)
    const provider = this.requireProvider(installation.kind)
    if (this.tasks.has(installation.id)) throw new Error('该脚本程序正在更新')
    const release = options.claimed ? undefined : this.services.claim?.(installation)
    const report = options.log
    const log = (line: string) => {
      this.tasks.set(installation.id, line)
      this.changed()
      report(line)
    }
    this.tasks.set(installation.id, '正在检查更新')
    this.changed()
    options = { ...options, log }
    let work: string | undefined
    try {
      const plan = await this.plan(installation, options.signal, options.log)
      this.record(installation.id, { at: Date.now(), source: plan.source, latest: plan.latest, available: plan.available, note: plan.reason }, plan.current)
      const context = { signal: options.signal, log: options.log }
      if (!plan.available || !plan.fetch) {
        if (!plan.available) await provider.afterUpdate?.(installation, context)
        return { updated: false, from: plan.current, to: plan.latest, source: plan.source, available: plan.available, reason: plan.reason, cdkProblem: plan.cdkProblem }
      }
      work = this.files ? await this.files.forPlugin('environment').data('updates', randomUUID()) : join(dirname(this.root(installation)), `.masc-update-${randomUUID()}`)
      await mkdir(work, { recursive: true })
      const directory = work
      options.log(`正在下载 ${installation.name} ${plan.latest}（${sourceLabels[plan.source]}）`)
      const installOne = async (artifact: InstallArtifact) => {
        const archive = async (file: string, type: 'full' | 'incremental') => {
          const extracted = await extractArchive(file, join(directory, `content-${randomUUID()}`))
          await installArchive({ target: this.root(installation), content: type === 'incremental' ? extracted : await contentRoot(extracted), type, preserve: provider.preserve })
        }
        const extract = (file: string) => extractArchive(file, join(directory, `content-${randomUUID()}`))
        if (provider.install) await provider.install(installation, artifact, { ...context, work: directory, installArchive: archive, extract })
        else await archive(artifact.file, artifact.type)
      }
      let artifact = await plan.fetch(directory)
      try { await installOne(artifact) }
      catch (error) {
        if (artifact.type !== 'incremental' || !plan.full) throw error
        options.log(`增量包无法应用，改用完整包：${error instanceof Error ? error.message : String(error)}`)
        artifact = await plan.full(directory)
        await installOne(artifact)
      }
      await provider.afterUpdate?.(installation, context)
      const version = (await provider.inspect(installation.path, options.signal).catch(() => undefined))?.version ?? artifact.version
      this.record(installation.id, { at: Date.now(), source: plan.source, latest: artifact.version, available: false }, version)
      options.log(`${installation.name} 已更新到 ${version}`)
      return { updated: true, from: plan.current, to: version, source: plan.source }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const current = this.get(installation.id)
      if (current) this.store.put<Installation>('installations', { ...current, lastCheck: { ...current.lastCheck, at: Date.now(), error: message } })
      throw error
    } finally {
      this.tasks.delete(installation.id)
      this.changed()
      release?.()
      if (work) await rm(work, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** Starts an update in the background; progress shows in `progress(id)` and the result in `lastCheck`. */
  startUpdate(id: unknown) {
    const installation = this.require(id)
    if (this.tasks.has(installation.id)) throw new Error('该脚本程序正在更新')
    // Claimed here so that an installation a run is using fails the request rather than the background task.
    const release = this.services.claim?.(installation)
    void this.update(installation.id, { signal: AbortSignal.timeout(2 * 60 * 60_000), log: () => {}, claimed: true })
      .catch(() => {}).finally(() => release?.())
    return { started: true }
  }

  async runAction(id: unknown, action: unknown, signal = AbortSignal.timeout(30 * 60_000)) {
    const installation = this.require(id)
    const provider = this.requireProvider(installation.kind)
    const declared = provider.actions?.find(item => item.id === action)
    if (!declared) throw new Error('不支持的脚本程序操作')
    if (this.tasks.has(installation.id)) throw new Error('该脚本程序正在更新')
    const release = this.services.claim?.(installation)
    this.tasks.set(installation.id, `正在${declared.label}`)
    this.changed()
    const lines: string[] = []
    try {
      const result = await declared.run(installation, { signal, log: line => {
        lines.push(line)
        this.tasks.set(installation.id, line)
        this.changed()
      } })
      return result ?? (lines.length ? lines.join('\n') : { ok: true })
    } finally {
      this.tasks.delete(installation.id)
      this.changed()
      release?.()
    }
  }
}

export function sourceLabel(source: UpdateSource | undefined) { return source ? sourceLabels[source] : '' }

/** Fields of the update settings, shared by the new and edit pages. */
export function updateFields(): Field[] {
  return [
    { key: 'source', label: '更新源', kind: 'select', default: 'mirrorchyan', options: updateSourceOptions, section: '更新',
      hint: '没有发布在 Mirror酱 的程序（如 maa-cli）选择 Mirror酱 时改用 GitHub。' },
    { key: 'channel', label: '更新通道', kind: 'select', default: 'stable', options: channelOptions, section: '更新', visibleWhen: { not: { key: 'source', equals: 'none' } } },
    { key: 'cdk', label: 'Mirror酱 CDK（可选）', kind: 'password', section: '更新', visibleWhen: { key: 'source', equals: 'mirrorchyan' },
      hint: '留空使用 Mirror酱插件中的全局 CDK。没有 CDK 时只检查版本，下载改用 GitHub。' },
    { key: 'beforeRun', label: '运行前更新', kind: 'boolean', default: false, section: '更新', visibleWhen: { not: { key: 'source', equals: 'none' } },
      hint: '托管运行前检查并安装更新，失败时沿用当前版本继续运行。' },
  ]
}
