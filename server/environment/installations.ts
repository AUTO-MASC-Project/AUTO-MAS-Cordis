/**
 * Script programs: installed programs that scripts run (MAA, BAAH, MaaFramework projects…). Providers registered by
 * adapter plugins recognise a kind of program, read its version and describe where updates come from; the host checks,
 * downloads and installs updates for all of them, by hand or before a run.
 */
import { randomUUID } from 'node:crypto'
import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { optionalText } from '../adapters.ts'
import type { SealedField } from '../field-secrets.ts'
import type { MasFiles } from '../files.ts'
import { compareMirrorVersions, type MirrorChannel, type MirrorChyan, type MirrorResource } from '../mirrorchyan.ts'
import type { DatabaseMirror, MasDatabase, Row } from '../database.ts'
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
  /** Daily background check: `check` only records what is new, `install` also installs it while no task runs. */
  auto?: AutoUpdate
}

export type AutoUpdate = 'off' | 'check' | 'install'

export type CdkCheck = { state: 'none' | 'valid' | 'problem'; problem?: string; expiresAt?: number }

export type InstallationCheck = {
  at: number; source?: UpdateSource; latest?: string; available?: boolean; error?: string; note?: string
  /** Release notes of `latest`, as Mirror酱 or GitHub publish them. */
  releaseNote?: string
  /** Channel, system and architecture Mirror酱 answered for. */
  channel?: MirrorChannel; platform?: string
  /** State of the CDK used, checked without spending a download. */
  cdk?: CdkCheck
}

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
  /** Releases that can be installed fresh into an empty directory. */
  catalog?: readonly CatalogEntry[]
  /** Update source preselected for this kind. Defaults to Mirror酱, then GitHub, when the provider has them. */
  defaultSource?: UpdateSource
}

/** A release a provider can install from scratch. */
export type CatalogEntry = {
  id: string
  label: string
  description?: string
  mirrorchyan?: MirrorResource
  github?: GithubResource
}

export type InstallRequest = {
  /** ID of the installation to create; a sealed CDK in `update` must already belong to it. */
  id: string
  kind: string
  /** Catalog entry of the provider. */
  entry: string
  /** Absolute directory that does not exist yet or is empty. */
  directory: string
  name?: string
  update: InstallationUpdate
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
  cdk?: CdkCheck; releaseNote?: string; channel?: MirrorChannel; platform?: string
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
export const autoOptions = [
  { value: 'off', label: '关闭' },
  { value: 'check', label: '只检查', description: '每天检查一次，有新版本时在列表中提示' },
  { value: 'install', label: '自动安装', description: '每天检查一次，有新版本时在没有任务运行的时段安装' },
]
export const channelOptions = [
  { value: 'stable', label: '稳定版', description: '只跟随正式版' },
  { value: 'beta', label: '公测版', description: '正式版和公测版中较新的一个' },
  { value: 'alpha', label: '内测版', description: '正式版、公测版和内测版中最新的一个' },
]

export type InstallationServices = {
  mirrorchyan(): MirrorChyan | undefined
  /** Reveals the sealed CDK of an installation. */
  revealCdk(installation: Installation): Promise<string | undefined>
  /** Holds the installation's resources against runs while it is updated by hand. */
  claim?(installation: Installation): () => void
  /** Whether no task is running, for automatic installs. */
  idle?(): boolean
}

export class InstallationRegistry {
  private readonly database: MasDatabase
  private readonly rows: DatabaseMirror<'installations'>
  private readonly services: InstallationServices
  private readonly files?: MasFiles
  private readonly providers = new Map<string, InstallationProvider>([['executable', builtinExecutable]])
  /** Progress line of each installation being updated or maintained. */
  private readonly tasks = new Map<string, string>()
  /** Fresh installs in progress or failed, until dismissed. */
  private readonly installs = new Map<string, { id: string; name: string; kind: string; path: string; progress?: string; error?: string }>()
  private readonly changed: () => void

  /** Loads the installations for synchronous reads. Call `dispose` when done. */
  static async open(database: MasDatabase, services: InstallationServices, options: { files?: MasFiles; changed?: () => void } = {}) {
    return new InstallationRegistry(database, await database.mirror('installations'), services, options)
  }

  /** Prefer `InstallationRegistry.open`. Takes ownership of `rows`. */
  constructor(database: MasDatabase, rows: DatabaseMirror<'installations'>, services: InstallationServices, options: { files?: MasFiles; changed?: () => void } = {}) {
    this.database = database
    this.rows = rows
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

  get(id: string) { return this.rows.get(id) }
  list() { return this.rows.list() }
  dispose() { this.rows.dispose() }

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
      await this.database.put('installations', { id: randomUUID(), name: optionalText(item.name) || detected.name || provider.label, kind, path: item.path,
        enabled: true, version: detected.version, update: { source: this.defaultSource(provider), channel: 'stable', beforeRun: false, auto: 'off' } })
      count++
    }
    return { count }
  }

  defaultSource(provider: InstallationProvider): UpdateSource {
    return provider.defaultSource ?? (provider.mirrorchyan ? 'mirrorchyan' : provider.github ? 'github' : 'none')
  }

  /** Fresh installs in progress, or failed until dismissed. */
  pendingInstalls() { return [...this.installs.values()].map(item => ({ ...item })) }

  dismissInstall(id: string) {
    const entry = this.installs.get(id)
    if (entry && !entry.error) throw new Error('安装仍在进行')
    this.installs.delete(id)
    this.changed()
  }

  /** Version and release notes of a catalog entry, asked without a CDK so that nothing is counted. */
  async preview(kind: string, entryId: string, channel: MirrorChannel = 'stable', signal = AbortSignal.timeout(30_000)) {
    const provider = this.requireProvider(kind)
    const entry = provider.catalog?.find(item => item.id === entryId)
    if (!entry) throw new Error('未知的安装来源')
    const mirror = this.services.mirrorchyan()
    if (entry.mirrorchyan && mirror) {
      const probe = await mirror.check(entry.mirrorchyan, { channel, signal })
      return { source: 'mirrorchyan' as const, version: probe.version, releaseNote: probe.releaseNote, channel: probe.channel,
        platform: [probe.os, probe.arch].filter(Boolean).join('/') || undefined }
    }
    if (!entry.github) throw new Error(entry.mirrorchyan ? '请启用 Mirror酱插件' : '该来源没有可查询的发行版')
    const release = await latestGithubRelease(entry.github, channel, signal)
    return { source: 'github' as const, version: release.version, releaseNote: release.note }
  }

  /**
   * Verifies the global CDK against the first Mirror酱 resource offered by a script program plugin. The check asks
   * as if the newest version were installed, so no download is counted.
   */
  async verifyGlobalCdk(signal = AbortSignal.timeout(30_000)) {
    const mirror = this.services.mirrorchyan()
    if (!mirror) throw new Error('请启用 Mirror酱插件')
    if (!mirror.hasGlobalCdk()) return { state: 'none' as const }
    const resource = this.kinds().flatMap(({ provider }) => provider.catalog ?? []).find(entry => entry.mirrorchyan)?.mirrorchyan
    if (!resource) throw new Error('没有可用于验证的 Mirror酱资源，请启用 MaaFramework 项目、BAAH 等专项插件')
    const probe = await mirror.check(resource, { signal })
    return mirror.verifyCdk(resource, { cdk: mirror.resolveCdk(), latest: probe.version, signal, fresh: true })
  }

  /**
   * Downloads a catalog release into an empty directory and registers it. Throws on failure after removing what it
   * wrote; the failure also stays listed in `pendingInstalls` until dismissed.
   */
  async install(request: InstallRequest, options: { signal: AbortSignal; log(line: string): void }) {
    const provider = this.requireProvider(request.kind)
    const entry = provider.catalog?.find(item => item.id === request.entry)
    if (!entry) throw new Error('未知的安装来源')
    if (provider.pathKind === 'file') throw new Error(`${provider.label}只能登记已有的程序文件`)
    const directory = request.directory
    if (!isAbsolute(directory)) throw new Error('请选择主机上的绝对路径')
    const existing = await stat(directory).catch(() => undefined)
    if (existing && (!existing.isDirectory() || (await readdir(directory)).length)) throw new Error('安装目录必须为空或尚不存在')
    if (this.list().some(item => this.root(item).toLowerCase() === directory.toLowerCase())) throw new Error('该目录已登记为脚本程序')
    if (this.installs.has(request.id) || this.get(request.id)) throw new Error('该安装已在进行')
    const name = optionalText(request.name) || entry.label
    const state: { id: string; name: string; kind: string; path: string; progress?: string; error?: string } = { id: request.id, name, kind: request.kind, path: directory, progress: '正在查询版本' }
    this.installs.set(request.id, state)
    this.changed()
    const report = options.log
    const log = (line: string) => {
      state.progress = line
      this.changed()
      report(line)
    }
    const draft: Installation = { id: request.id, name, kind: request.kind, path: directory, enabled: true, update: request.update }
    let work: string | undefined
    let created = false
    try {
      const plan = await this.planFor(provider, { installation: draft, resource: entry }, options.signal, log, 'download')
      if (!plan.fetch) throw new Error(plan.reason ?? '没有可下载的安装包')
      work = this.files ? await this.files.forPlugin('environment').data('updates', randomUUID()) : join(dirname(directory), `.masc-install-${randomUUID()}`)
      await mkdir(work, { recursive: true })
      log(`正在下载 ${entry.label} ${plan.latest}（${sourceLabels[plan.source]}）`)
      let artifact = await plan.fetch(work)
      if (artifact.type === 'incremental') {
        if (!plan.full) throw new Error('Mirror酱只返回了增量包，无法全新安装')
        artifact = await plan.full(work)
      }
      log('正在解压')
      const content = await contentRoot(await extractArchive(artifact.file, join(work, 'content')))
      await mkdir(directory, { recursive: true })
      created = true
      log('正在写入安装目录')
      // The directory exists by now, so its entries are copied one by one; nothing in it is overwritten.
      for (const name of await readdir(content)) await cp(join(content, name), join(directory, name), { recursive: true, force: false, errorOnExist: true })
      await provider.afterUpdate?.(draft, { signal: options.signal, log })
      const detected = await provider.inspect(directory, options.signal).catch(error => {
        throw new Error(`安装完成但无法识别为${provider.label}：${error instanceof Error ? error.message : String(error)}`)
      })
      const version = detected.version ?? artifact.version
      await this.database.put('installations', { ...draft, name: optionalText(request.name) || detected.name || name, version,
        lastCheck: { ...checkOf(plan), latest: artifact.version, available: false, note: undefined } })
      this.installs.delete(request.id)
      log(`${name} ${version} 已安装到 ${directory}`)
      return { id: request.id, version, path: directory }
    } catch (error) {
      if (created) await rm(directory, { recursive: true, force: true }).catch(() => {})
      if (created && existing) await mkdir(directory, { recursive: true }).catch(() => {})
      state.progress = undefined
      state.error = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      this.changed()
      if (work) await rm(work, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** Starts `install` in the background; progress and failures show in `pendingInstalls`. */
  startInstall(request: InstallRequest) {
    const release = this.services.claim?.({ id: request.id, name: request.name ?? '', kind: request.kind, path: request.directory, enabled: true, update: request.update })
    void this.install(request, { signal: AbortSignal.timeout(2 * 60 * 60_000), log: () => {} }).catch(() => {}).finally(() => release?.())
    return { started: true, id: request.id }
  }

  /**
   * One pass of the daily background check: programs that ask for it and were not checked for a day are checked
   * without spending a download; `install` programs are then updated while no task runs.
   */
  async autoUpdate(now = Date.now()) {
    for (const item of this.list()) {
      const auto = item.update.auto ?? 'off'
      if (auto === 'off' || item.enabled === false || item.update.source === 'none' || !this.provider(item.kind) || this.tasks.has(item.id)) continue
      const fresh = item.lastCheck && now - item.lastCheck.at < 24 * 3_600_000 && !item.lastCheck.error
      // An update found while tasks were running is installed on a later idle hour without asking again.
      const result = fresh ? item.lastCheck : await this.check(item.id).catch(() => undefined)
      if (auto !== 'install' || !result?.available || this.services.idle?.() === false) continue
      try { this.startUpdate(item.id) } catch {}
    }
  }

  private compare(provider: InstallationProvider, remote: string, current: string) {
    try { return (provider.compareVersions ?? compareMirrorVersions)(remote, current) }
    catch { return remote.replace(/^v/iu, '') === current.replace(/^v/iu, '') ? 0 : 1 }
  }

  /**
   * What an update would install. Mirror酱 is first asked without the CDK, which costs nothing; only `download` with a
   * newer version asks again with the CDK for a link, since Mirror酱 counts a download for every link it hands out.
   * `check` instead verifies the CDK in a way that cannot earn a link.
   */
  private async plan(installation: Installation, signal: AbortSignal, log: (line: string) => void, intent: 'check' | 'download'): Promise<Plan> {
    const provider = this.requireProvider(installation.kind)
    const current = (await provider.inspect(installation.path, signal).catch(() => undefined))?.version ?? installation.version
    return this.planFor(provider, { installation, current, resource: undefined }, signal, log, intent)
  }

  private async planFor(provider: InstallationProvider, target: { installation: Installation; current?: string; resource?: CatalogEntry }, signal: AbortSignal,
    log: (line: string) => void, intent: 'check' | 'download'): Promise<Plan> {
    const { installation, current } = target
    const { source, channel } = installation.update
    if (source === 'none') return { current, available: false, source, reason: '未设置更新源' }
    const order = (latest: string) => current ? this.compare(provider, latest, current) : 1
    const reasonFor = (latest: string) => order(latest) < 0 ? '本地版本高于该通道的最新版本，不降级' : '已是最新版本'
    const github = async (cdkProblem?: string, cdk?: CdkCheck): Promise<Plan> => {
      const resource = target.resource ? target.resource.github : await provider.github?.(installation)
      if (!resource) throw new Error(cdkProblem ? `Mirror酱无法下载（${cdkProblem}），且该程序没有 GitHub 更新源` : '该程序没有 GitHub 更新源')
      const release = await latestGithubRelease(resource, channel, signal)
      const available = order(release.version) > 0
      const plan: Plan = { current, latest: release.version, available, source: 'github', cdkProblem, cdk, releaseNote: release.note, reason: available ? undefined : reasonFor(release.version) }
      if (!available || intent === 'check') return plan
      const asset = release.assets.find(item => resource.asset(item.name))
      if (!asset) return { ...plan, reason: 'GitHub 发行版缺少适用于当前系统且带 SHA-256 的安装包' }
      plan.fetch = async work => ({ file: await downloadVerified({ url: asset.url, directory: work, name: asset.name.replace(/[^\w.-]/gu, '_'), sha256: asset.sha256, size: asset.size,
        maxBytes: asset.size, signal, hosts: githubDownloadHosts, headers: { 'User-Agent': 'AutoMascWebui' } }), type: 'full', version: release.version, source: 'github' })
      return plan
    }
    if (source === 'github') return github()
    const mirror = this.services.mirrorchyan()
    const resource = target.resource ? target.resource.mirrorchyan : await provider.mirrorchyan?.(installation)
    if (!resource) return github()
    if (!mirror) {
      if (target.resource?.github ?? provider.github) return github('Mirror酱插件未启用')
      throw new Error('请启用 Mirror酱插件')
    }
    const cdk = mirror.resolveCdk(await this.services.revealCdk(installation))
    const probe = await mirror.check(resource, { channel, signal })
    const available = order(probe.version) > 0
    const answered = { channel: probe.channel, platform: [probe.os, probe.arch].filter(Boolean).join('/') || undefined, releaseNote: probe.releaseNote }
    if (intent === 'check' || !available) {
      // Verifying asks as if the latest were installed, so Mirror酱 has no link to count.
      const state: CdkCheck = cdk ? await mirror.verifyCdk(resource, { cdk, latest: probe.version, channel, signal }) : { state: 'none' }
      const cdkProblem = state.state === 'problem' ? state.problem : cdk ? undefined : '未填写 CDK'
      return { current, latest: probe.version, available, source: 'mirrorchyan', cdkProblem, cdk: state, ...answered, reason: available ? undefined : reasonFor(probe.version) }
    }
    if (!cdk) {
      if (target.resource?.github ?? provider.github) {
        log('未填写 Mirror酱 CDK，改用 GitHub')
        return github('未填写 CDK', { state: 'none' })
      }
      return { current, latest: probe.version, available, source: 'mirrorchyan', cdkProblem: '未填写 CDK', cdk: { state: 'none' }, ...answered, reason: '需要 Mirror酱 CDK 才能下载' }
    }
    const check = await mirror.check(resource, { intent: 'download', channel, currentVersion: current, cdk, signal })
    const download = check.download
    if (!download) {
      const problem = check.cdk.problem ?? 'Mirror酱未返回下载地址'
      if (target.resource?.github ?? provider.github) {
        log(`Mirror酱无法下载（${problem}），改用 GitHub`)
        return github(problem, check.cdk)
      }
      return { current, latest: check.version, available, source: 'mirrorchyan', cdkProblem: problem, cdk: check.cdk, ...answered, reason: `需要可用的 Mirror酱 CDK（${problem}）` }
    }
    const fetchFull = async (work: string): Promise<InstallArtifact> => {
      const again = await mirror.check(resource, { intent: 'download', channel, cdk, signal })
      if (!again.download) throw new Error('Mirror酱未返回完整包')
      return { file: await mirror.download(again.download, work, { name: 'full.zip', signal }), type: 'full', version: again.version, source: 'mirrorchyan' }
    }
    return { current, latest: check.version, available, source: 'mirrorchyan', cdk: check.cdk, ...answered,
      fetch: async work => ({ file: await mirror.download(download, work, { signal }), type: download.type, version: check.version, source: 'mirrorchyan' }),
      full: download.type === 'incremental' ? fetchFull : undefined }
  }

  private async record(id: string, check: InstallationCheck, version?: string) {
    const current = this.get(id)
    if (current) await this.database.put('installations', { ...current, ...version ? { version } : {}, lastCheck: check })
  }

  /** Looks for a newer version without installing anything. */
  async check(id: string, signal = AbortSignal.timeout(60_000)): Promise<UpdateResult> {
    const installation = this.require(id)
    try {
      const plan = await this.plan(installation, signal, () => {}, 'check')
      await this.record(id, checkOf(plan), plan.current)
      return { updated: false, from: plan.current, to: plan.latest, source: plan.source, available: plan.available, reason: plan.reason, cdkProblem: plan.cdkProblem }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await this.record(id, { at: Date.now(), source: installation.update.source, error: message })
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
      const plan = await this.plan(installation, options.signal, options.log, 'download')
      await this.record(installation.id, checkOf(plan), plan.current)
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
      await this.record(installation.id, { ...checkOf(plan), latest: artifact.version, available: false, note: undefined }, version)
      options.log(`${installation.name} 已更新到 ${version}`)
      return { updated: true, from: plan.current, to: version, source: plan.source }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const current = this.get(installation.id)
      if (current) await this.database.put('installations', { ...current, lastCheck: { ...current.lastCheck, at: Date.now(), error: message } }).catch(() => {})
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

function checkOf(plan: Plan): InstallationCheck {
  return { at: Date.now(), source: plan.source, latest: plan.latest, available: plan.available, note: plan.reason ?? (plan.cdkProblem ? `CDK：${plan.cdkProblem}` : undefined),
    ...plan.releaseNote ? { releaseNote: plan.releaseNote.slice(0, 20_000) } : {}, ...plan.channel ? { channel: plan.channel } : {},
    ...plan.platform ? { platform: plan.platform } : {}, ...plan.cdk ? { cdk: plan.cdk } : {} }
}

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
    { key: 'auto', label: '每日自动', kind: 'select', default: 'off', options: autoOptions, section: '更新', visibleWhen: { not: { key: 'source', equals: 'none' } },
      hint: '每天检查一次所选通道。检查不消耗 Mirror酱 下载次数；「自动安装」在没有任务运行时安装。' },
  ]
}
