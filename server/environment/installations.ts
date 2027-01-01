/**
 * Script programs: installed programs that scripts run (MAA, BAAH, MaaFramework projects…). Providers registered by
 * adapter plugins recognise a kind of program and read its version; their `updater` checks for and installs updates.
 * The host registers the programs, keeps updates and runs apart, calls the updaters by hand or before a run and stores
 * what they report.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { optionalText } from '../adapters.ts'
import type { SealedField } from '../field-secrets.ts'
import type { MasFiles } from '../files.ts'
import { createRunLogger, errorText, mapRunLogger, runLogger, type RunLogger, type SystemLogger } from '../logging.ts'
import type { MirrorChannel, MirrorChyan, MirrorResource } from '../mirrorchyan.ts'
import type { NetworkClient } from '../network.ts'
import type { DatabaseMirror, MasDatabase, Row } from '../database.ts'
import type { Field, FieldOption } from '../ui.ts'
import { host as defaultHost, type EnvironmentHost } from './host.ts'
import { latestGithubRelease, type GithubResource } from './github.ts'
import { downloadRelease, type CdkCheck, type InstallationUpdater, type UpdateCheck, type UpdateContext, type UpdateSource } from './release-updater.ts'

export type InstallationUpdate = {
  source: UpdateSource
  channel: MirrorChannel
  /** Sealed Mirror酱 CDK of this program. Empty uses the global CDK. */
  cdk?: SealedField
  /** Check and install updates in the run's「更新脚本程序」stage. On unless the user turns it off. */
  beforeRun: boolean
}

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

export type InstallationAction = {
  id: string
  label: string
  confirm?: string
  /**
   * `hold` keeps the program reserved after the action returns, until the returned function is called, for example
   * while an editor it opened stays running. A failed action is released anyway.
   */
  run(installation: Readonly<Installation>, context: { signal: AbortSignal; log(line: string): void; logger?: RunLogger; hold(): () => void }): Promise<unknown>
}

export type InstallationProvider = {
  label: string
  /** Whether `path` is the installation directory or a program file. */
  pathKind: 'file' | 'directory'
  /** Hint under the path field. */
  pathHint?: string
  /** Recognises the program at `path` and reads its version. Throws when `path` is not this kind of program. */
  inspect(path: string, signal: AbortSignal): Promise<{ version?: string; name?: string }>
  /** Checks for and installs updates. Programs without one are only registered. */
  updater?: InstallationUpdater
  /** Installations found on this host. */
  discover?(signal: AbortSignal): Promise<{ name: string; path: string }[]>
  /** Extra row actions of the installations page. */
  actions?: readonly InstallationAction[]
  /** Installs a catalog entry when there is no `updater.install`, see `releaseInstaller`. */
  install?: InstallationUpdater['install']
  /** Releases that can be installed fresh into an empty directory. */
  catalog?: readonly CatalogEntry[]
}

/** A release a provider can install from scratch. */
export type CatalogEntry = {
  id: string
  label: string
  description?: string
  mirrorchyan?: MirrorResource
  github?: GithubResource
  /**
   * The user completes the installation in a window (Windows only). Without `program` the release is an installer, which
   * asks for the directory itself; otherwise the release is extracted and `program`, a path inside it, is opened.
   */
  setup?: { /** What to do in the window. */ note: string; program?: string }
}

/** A fresh install in progress, failed, or waiting for the user to complete it in a window. */
export type PendingInstall = {
  id: string; name: string; kind: string
  /** Empty until the user tells where an installer put the program. */
  path: string
  progress?: string; error?: string
  /** `note` is what to do; `open` while the window is open; `problem` why the program could not be registered or opened. */
  waiting?: { note: string; open: boolean; problem?: string }
}
type Waiting = { request: InstallRequest; name: string; check: UpdateCheck; program: string; work?: string }

export type InstallRequest = {
  /** ID of the installation to create; a sealed CDK in `update` must already belong to it. */
  id: string
  kind: string
  /** Catalog entry of the provider. */
  entry: string
  /** Absolute directory that does not exist yet or is empty. Empty for entries whose release is an installer. */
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

export const builtinExecutable: InstallationProvider = {
  label: '可执行程序', pathKind: 'file', pathHint: '只登记路径，不检查更新。',
  async inspect(path) {
    const info = await stat(path).catch(() => undefined)
    if (!info?.isFile()) throw new Error('请选择存在的程序文件')
    return { name: basename(path).replace(/\.[^.]+$/u, '') }
  },
}

const sourceLabels: Record<UpdateSource, string> = { none: '不更新', mirrorchyan: 'Mirror酱', github: 'GitHub', program: '由程序自己更新' }
/** Options for the update source select, limited to `sources`. */
export const updateSourceOptions = (sources: readonly UpdateSource[]): FieldOption[] =>
  (Object.keys(sourceLabels) as UpdateSource[]).filter(source => sources.includes(source)).map(value => ({ value, label: sourceLabels[value] }))
export const channelOptions = [
  { value: 'stable', label: '稳定版', description: '只跟随正式版' },
  { value: 'beta', label: '公测版', description: '正式版和公测版中较新的一个' },
  { value: 'alpha', label: '内测版', description: '正式版、公测版和内测版中最新的一个' },
]

export type InstallationServices = {
  mirrorchyan(): MirrorChyan | undefined
  network(): NetworkClient
  /** Reveals the sealed CDK of an installation. */
  revealCdk(installation: Installation): Promise<string | undefined>
  /** Holds the installation's resources against runs while it is updated by hand. */
  claim?(installation: Installation): () => void
  /** System log for work that belongs to no run. */
  logger?: SystemLogger
}

export class InstallationRegistry {
  private readonly database: MasDatabase
  private readonly rows: DatabaseMirror<'installations'>
  private readonly services: InstallationServices
  private readonly files?: MasFiles
  private readonly host: EnvironmentHost
  private readonly providers = new Map<string, InstallationProvider>([['executable', builtinExecutable]])
  /** Progress line of each installation being updated or maintained. */
  private readonly tasks = new Map<string, string>()
  /** Fresh installs in progress or failed, until dismissed. */
  private readonly installs = new Map<string, PendingInstall>()
  /** What is needed to complete the installs that wait for the user. */
  private readonly waits = new Map<string, Waiting>()
  /** 进行中的安装、更新和维护动作。提供它的插件或运行环境停用时中止。 */
  private readonly running = new Set<{ kind: string; controller: AbortController; done: Promise<unknown> }>()
  private readonly changed: () => void
  private readonly logger: RunLogger

  /** Loads the installations for synchronous reads. Call `dispose` when done. */
  static async open(database: MasDatabase, services: InstallationServices, options: { files?: MasFiles; host?: EnvironmentHost; changed?: () => void } = {}) {
    return new InstallationRegistry(database, await database.mirror('installations'), services, options)
  }

  /** Prefer `InstallationRegistry.open`. Takes ownership of `rows`. */
  constructor(database: MasDatabase, rows: DatabaseMirror<'installations'>, services: InstallationServices, options: { files?: MasFiles; host?: EnvironmentHost; changed?: () => void } = {}) {
    this.database = database
    this.rows = rows
    this.services = services
    this.logger = createRunLogger({ system: services.logger })
    this.files = options.files
    this.host = options.host ?? defaultHost
    this.changed = options.changed ?? (() => {})
  }

  register(kind: string, provider: InstallationProvider) {
    if (!/^[a-z][a-z\d-]{0,47}$/u.test(kind)) throw new Error(`脚本程序类型 ID 无效: ${kind}`)
    if (this.providers.has(kind)) throw new Error(`脚本程序类型已注册: ${kind}`)
    this.providers.set(kind, provider)
    return () => {
      if (this.providers.get(kind) !== provider) return
      this.providers.delete(kind)
      this.abort(new Error(`${provider.label} 插件已停用`), kind)
    }
  }

  /** 执行 `work`。`kind` 的提供方注销或运行环境停用时，传给它的信号也会中止。 */
  private track<T>(kind: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController()
    const done = work(AbortSignal.any([signal, controller.signal]))
    const task = { kind, controller, done }
    this.running.add(task)
    const forget = () => { this.running.delete(task) }
    void done.then(forget, forget)
    return done
  }

  private abort(reason: Error, kind?: string) {
    for (const task of this.running) if (kind === undefined || task.kind === kind) task.controller.abort(reason)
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
  /** 中止进行中的任务并等它们停下，之后不再有写入。 */
  async dispose() {
    this.abort(new Error('运行环境已停用'))
    await Promise.allSettled([...this.running].map(task => task.done))
    for (const { work } of this.waits.values()) if (work) await rm(work, { recursive: true, force: true }).catch(() => {})
    this.waits.clear()
    this.rows.dispose()
  }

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
        enabled: true, version: detected.version, update: { source: this.defaultSource(provider), channel: 'stable', beforeRun: true } })
      count++
    }
    return { count }
  }

  defaultSource(provider: InstallationProvider): UpdateSource {
    return provider.updater?.defaultSource ?? provider.updater?.sources[0] ?? 'none'
  }

  /**
   * The CDK of an installation, or the global one when it has none; without an ID the global one. For adapters whose
   * script program updates itself. Never log it or keep it anywhere but in the program.
   */
  async cdk(id?: string): Promise<string | undefined> {
    const installation = id ? this.get(id) : undefined
    const own = installation && optionalText(await this.services.revealCdk(installation))
    return own || this.services.mirrorchyan()?.resolveCdk()
  }

  /** Fresh installs in progress or waiting for the user, or failed until dismissed. */
  pendingInstalls(): PendingInstall[] { return [...this.installs.values()].map(item => ({ ...item })) }

  /** Removes a failed install from the list, or gives up one that waits for the user. Installed files stay. */
  async dismissInstall(id: string) {
    const entry = this.installs.get(id)
    if (entry && !entry.error && !entry.waiting) throw new Error('安装仍在进行')
    await this.forget(id)
  }

  private async forget(id: string) {
    const work = this.waits.get(id)?.work
    this.waits.delete(id)
    this.installs.delete(id)
    this.changed()
    if (work) await rm(work, { recursive: true, force: true }).catch(() => {})
  }

  private waiting(id: string) {
    const state = this.installs.get(id)
    const wait = this.waits.get(id)
    if (!state?.waiting || !wait) throw new Error('该安装已结束')
    return { state: state as PendingInstall & { waiting: NonNullable<PendingInstall['waiting']> }, wait }
  }

  /** Opens the window the user completes the install in, again if it was closed. */
  openSetup(id: string) {
    const { state, wait } = this.waiting(id)
    if (state.waiting.open) throw new Error('安装程序已经打开')
    state.waiting = { note: state.waiting.note, open: true }
    this.changed()
    void this.track(state.kind, AbortSignal.timeout(24 * 60 * 60_000), async signal => {
      let problem: string | undefined
      try {
        if (!this.host.openProgram) throw new Error('当前系统无法打开图形安装程序')
        await this.host.openProgram(wait.program, signal)
        // The directory is known when MASuzuran extracted the program itself.
        if (state.path && this.waits.has(id)) await this.finishInstall(id, state.path)
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error)
        this.logger.warn(`${state.name} 的安装程序没有完成：${errorText(error)}`)
      }
      if (this.installs.get(id) !== state) return
      state.waiting = { note: state.waiting.note, open: false, problem }
      this.changed()
    }).catch(() => {})
    return { started: true }
  }

  /** Registers the program the user installed into `directory`. Keeps waiting when it is not recognised there. */
  async finishInstall(id: string, directory: string, signal = AbortSignal.timeout(20_000)) {
    const { wait } = this.waiting(id)
    const { request, check } = wait
    const provider = this.requireProvider(request.kind)
    let detected: { version?: string; name?: string }
    try { detected = await this.inspect(request.kind, directory, signal) }
    catch (error) { throw new Error(`该目录无法识别为${provider.label}：${error instanceof Error ? error.message : String(error)}`) }
    if (this.list().some(item => samePath(this.root(item), directory))) throw new Error('该目录已登记为脚本程序')
    // The window closing and the user's own confirmation can both get here.
    if (!this.waits.has(id)) throw new Error('该安装已结束')
    const result = await this.put({ ...request, directory }, provider, check, detected, wait.name)
    await this.forget(id)
    return result
  }

  /** Registers an installed program. Programs that update themselves keep no update settings and no version of the package. */
  private async put(request: InstallRequest, provider: InstallationProvider, check: UpdateCheck, detected: { version?: string; name?: string }, name: string) {
    const { updater } = provider
    const update: InstallationUpdate = !updater ? { source: 'none', channel: 'stable', beforeRun: false }
      : (updater.sources as readonly UpdateSource[]).includes(request.update.source) ? request.update : { ...request.update, source: this.defaultSource(provider) }
    const version = detected.version ?? (updater ? check.latest : undefined)
    await this.database.put('installations', { id: request.id, kind: request.kind, path: request.directory, enabled: true, update,
      name: optionalText(request.name) || detected.name || name, version, ...updater ? { lastCheck: { ...checkOf(check), available: false, note: undefined } } : {} })
    return { id: request.id, version, path: request.directory }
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
    const release = await latestGithubRelease(entry.github, channel, signal, this.services.network().fetch)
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

  /** Why a request cannot be installed is thrown before anything is written. */
  private async installable(request: InstallRequest) {
    const provider = this.requireProvider(request.kind)
    const entry = provider.catalog?.find(item => item.id === request.entry)
    if (!entry) throw new Error('未知的安装来源')
    const listed = this.installs.get(request.id)
    if (listed && !listed.error || this.get(request.id)) throw new Error('该安装已在进行')
    if (entry.setup && this.host.platform !== 'win32') throw new Error(`${entry.label}的安装程序只能在 Windows 上运行`)
    const run = provider.updater?.install?.bind(provider.updater) ?? provider.install
    // An installer asks for the directory itself.
    if (entry.setup && !entry.setup.program) return { provider, entry, run: undefined, existing: false }
    if (provider.pathKind === 'file' || !run) throw new Error(`${provider.label}只能登记已有的程序`)
    const { directory } = request
    if (!isAbsolute(directory)) throw new Error('请选择主机上的绝对路径')
    const existing = await stat(directory).catch(() => undefined)
    if (existing && (!existing.isDirectory() || (await readdir(directory)).length)) throw new Error('安装目录必须为空或尚不存在')
    // Programs do not depend on MASuzuran, so they must outlive its data directory. `data()` is `<data directory>/plugin-data/environment`.
    if (this.files) {
      const inside = relative(dirname(dirname(await this.files.forPlugin('environment').data())), resolve(directory))
      if (!isAbsolute(inside) && inside.split(sep)[0] !== '..') throw new Error('安装目录不能在 MASuzuran 的数据目录内，请选择其他位置')
    }
    if (this.list().some(item => samePath(this.root(item), directory))) throw new Error('该目录已登记为脚本程序')
    if ([...this.installs.values()].some(item => !item.error && item.path && samePath(item.path, directory))) throw new Error('该目录正在安装其他程序')
    return { provider, entry, run, existing: !!existing }
  }

  /**
   * Downloads a catalog release into an empty directory and registers it. Throws on failure after removing what it
   * wrote; the failure also stays listed in `pendingInstalls` until dismissed. An entry with `setup` opens its window and
   * returns `waiting`; `finishInstall` registers it.
   */
  async install(request: InstallRequest, options: { signal: AbortSignal; log?(line: string): void; logger?: RunLogger }) {
    const { provider, entry, run, existing } = await this.installable(request)
    const { directory } = request
    const name = optionalText(request.name) || entry.label
    const state: PendingInstall = { id: request.id, name, kind: request.kind, path: directory, progress: '正在查询版本' }
    this.installs.set(request.id, state)
    this.changed()
    const progress = (line: string) => {
      state.progress = line
      this.changed()
      return line
    }
    const log = (line: string) => { options.log?.(progress(line)) }
    const logger = mapRunLogger(runLogger(options), progress)
    const draft: Installation = { id: request.id, name, kind: request.kind, path: directory, enabled: true, update: request.update }
    let work: string | undefined
    let created = false
    try {
      work = await this.workDirectory(directory ? dirname(directory) : tmpdir())
      const context = { ...this.context(draft, options.signal, log, logger), work }
      const wait = (program: string, check: UpdateCheck) => {
        state.progress = undefined
        state.waiting = { note: entry.setup!.note, open: false }
        this.waits.set(request.id, { request, name, check, program, work: run ? undefined : work })
        if (!run) work = undefined
        this.openSetup(request.id)
        return { id: request.id, waiting: true as const, path: directory }
      }
      if (!run) {
        const { check, artifact } = await downloadRelease(draft, entry, context)
        if (!/\.(?:exe|msi)$/iu.test(artifact.file)) throw new Error('下载到的文件不是安装程序')
        return wait(artifact.file, { ...check, latest: artifact.version })
      }
      await mkdir(directory, { recursive: true })
      created = true
      const check = await run(draft, entry, context)
      if (entry.setup?.program) {
        const program = join(directory, entry.setup.program)
        if (!(await stat(program).catch(() => undefined))?.isFile()) throw new Error(`安装包中没有 ${entry.setup.program}`)
        return wait(program, check)
      }
      const detected = await provider.inspect(directory, options.signal).catch(error => {
        throw new Error(`安装完成但无法识别为${provider.label}：${error instanceof Error ? error.message : String(error)}`)
      })
      const result = await this.put(request, provider, check, detected, name)
      this.installs.delete(request.id)
      logger.info(`${name} ${result.version ?? ''} 已安装到 ${directory}`)
      return result
    } catch (error) {
      if (created) await rm(directory, { recursive: true, force: true }).catch(() => {})
      if (created && existing) await mkdir(directory, { recursive: true }).catch(() => {})
      state.progress = undefined
      state.error = error instanceof Error ? error.message : String(error)
      runLogger(options).error(`${name} 安装失败：${errorText(error)}`)
      throw error
    } finally {
      this.changed()
      if (work) await rm(work, { recursive: true, force: true }).catch(() => {})
    }
  }

  /**
   * Starts `install` in the background; progress and failures show in `pendingInstalls`. A request that cannot be installed,
   * such as one for a directory in use, fails here so that the form shows why.
   */
  async startInstall(request: InstallRequest) {
    await this.installable(request)
    const release = request.directory ? this.services.claim?.({ id: request.id, name: request.name ?? '', kind: request.kind, path: request.directory, enabled: true, update: request.update }) : undefined
    void this.track(request.kind, AbortSignal.timeout(2 * 60 * 60_000), signal => this.install(request, { signal, logger: this.logger }))
      .catch(error => {
        // The directory may have been taken since the check above, before the install was listed.
        if (this.installs.has(request.id)) return
        this.installs.set(request.id, { id: request.id, name: optionalText(request.name) || request.entry, kind: request.kind, path: request.directory,
          error: error instanceof Error ? error.message : String(error) })
        this.changed()
      }).finally(() => release?.())
    return { started: true, id: request.id }
  }

  /** An empty directory for one update, among the plugin's files or next to the program. */
  private async workDirectory(beside: string) {
    const work = this.files ? await this.files.forPlugin('environment').data('updates', randomUUID()) : join(beside, `.masc-update-${randomUUID()}`)
    await mkdir(work, { recursive: true })
    return work
  }

  private context(installation: Installation, signal: AbortSignal, log: (line: string) => void, logger: RunLogger, current?: string): UpdateContext {
    const mirrorchyan = this.services.mirrorchyan()
    return { signal, log, logger, current, root: this.root(installation), mirrorchyan, network: this.services.network(),
      cdk: async () => optionalText(await this.services.revealCdk(installation)) || mirrorchyan?.resolveCdk() }
  }

  /** The updater and the version installed right now. */
  private async updaterOf(installation: Installation, signal: AbortSignal) {
    const provider = this.requireProvider(installation.kind)
    const current = (await provider.inspect(installation.path, signal).catch(() => undefined))?.version ?? installation.version
    return { provider, updater: installation.update.source === 'none' ? undefined : provider.updater, current }
  }

  private async record(id: string, check: InstallationCheck, version?: string) {
    const current = this.get(id)
    if (current) await this.database.put('installations', { ...current, ...version ? { version } : {}, lastCheck: check })
  }

  /** Looks for a newer version without installing anything. */
  async check(id: string, signal = AbortSignal.timeout(60_000)): Promise<UpdateResult> {
    const installation = this.require(id)
    try {
      const { updater, current } = await this.updaterOf(installation, signal)
      const check: UpdateCheck = updater ? await updater.check(installation, this.context(installation, signal, () => {}, this.logger, current))
        : { current, available: false, source: 'none', reason: '未设置更新源' }
      await this.record(id, checkOf(check), check.current)
      return resultOf(check, false)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await this.record(id, { at: Date.now(), source: installation.update.source, error: message })
      this.logger.warn(`${installation.name} 检查更新失败：${errorText(error)}`)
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
  async update(id: string, options: { signal: AbortSignal; log?(line: string): void; logger?: RunLogger; claimed?: boolean }): Promise<UpdateResult> {
    const installation = this.require(id)
    if (this.tasks.has(installation.id)) throw new Error('该脚本程序正在更新')
    const release = options.claimed ? undefined : this.services.claim?.(installation)
    const progress = (line: string) => {
      this.tasks.set(installation.id, line)
      this.changed()
      return line
    }
    const log = (line: string) => { options.log?.(progress(line)) }
    const logger = mapRunLogger(runLogger(options), progress)
    this.tasks.set(installation.id, '正在检查更新')
    this.changed()
    let work: string | undefined
    try {
      const { provider, updater, current } = await this.updaterOf(installation, options.signal)
      if (!updater) return { updated: false, from: current, available: false, source: 'none', reason: '未设置更新源' }
      work = await this.workDirectory(dirname(this.root(installation)))
      const { updated, ...check } = await updater.update(installation, { ...this.context(installation, options.signal, log, logger, current), work })
      if (!updated) {
        await this.record(installation.id, checkOf(check), check.current)
        return resultOf(check, false)
      }
      const version = (await provider.inspect(installation.path, options.signal).catch(() => undefined))?.version ?? check.latest
      await this.record(installation.id, { ...checkOf(check), available: false, note: undefined }, version)
      logger.info(`${installation.name} 已更新到 ${version ?? '新版本'}`)
      return { ...resultOf(check, true), to: version }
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
    void this.track(installation.kind, AbortSignal.timeout(2 * 60 * 60_000), signal => this.update(installation.id, { signal, logger: this.logger, claimed: true }))
      .then(result => { if (!result.updated) this.logger.info(`${installation.name} 没有更新：${result.reason ?? '已是最新版本'}`) },
        error => this.logger.warn(`${installation.name} 更新失败，保留当前版本：${errorText(error)}`)).finally(() => release?.())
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
    const show = (line: string) => {
      lines.push(line)
      this.tasks.set(installation.id, line)
      this.changed()
      return line
    }
    let held = false
    let done = false
    try {
      const result = await this.track(installation.kind, signal, async aborting => declared.run(installation, { signal: aborting, log: show, logger: mapRunLogger(this.logger, show), hold: () => {
        held = true
        return release ?? (() => {})
      } }))
      done = true
      this.logger.info(`${installation.name}：${declared.label}完成`)
      return result ?? (lines.length ? lines.join('\n') : { ok: true })
    } catch (error) {
      this.logger.warn(`${installation.name}：${declared.label}失败：${errorText(error)}`)
      throw error
    } finally {
      this.tasks.delete(installation.id)
      this.changed()
      if (!held || !done) release?.()
    }
  }
}

function samePath(left: string, right: string) { return resolve(left).toLowerCase() === resolve(right).toLowerCase() }

export function sourceLabel(source: UpdateSource | undefined) { return source ? sourceLabels[source] : '' }

function resultOf(check: UpdateCheck, updated: boolean): UpdateResult {
  return { updated, from: check.current, to: check.latest, source: check.source, available: !updated && check.available, reason: check.reason, cdkProblem: check.cdkProblem }
}

function checkOf(check: UpdateCheck): InstallationCheck {
  return { at: Date.now(), source: check.source, latest: check.latest, available: check.available, note: check.reason ?? (check.cdkProblem ? `CDK：${check.cdkProblem}` : undefined),
    ...check.releaseNote ? { releaseNote: check.releaseNote.slice(0, 20_000) } : {}, ...check.channel ? { channel: check.channel } : {},
    ...check.platform ? { platform: check.platform } : {}, ...check.cdk ? { cdk: check.cdk } : {} }
}

/** Fields of the update settings, shared by the new and edit pages. `sources` are those the registered programs offer. */
export function updateFields(sources: readonly UpdateSource[]): Field[] {
  return [
    { key: 'source', label: '更新源', kind: 'select', default: 'mirrorchyan', options: updateSourceOptions(['none', ...sources]), section: '更新',
      hint: '可用的来源由程序类型决定。选择 Mirror酱 而该程序没有发布在那里时，改用它的默认来源。' },
    { key: 'channel', label: '更新通道', kind: 'select', default: 'stable', options: channelOptions, section: '更新', visibleWhen: { not: { key: 'source', equals: 'none' } } },
    { key: 'cdk', label: 'Mirror酱 CDK（可选）', kind: 'password', section: '更新', visibleWhen: { key: 'source', in: ['mirrorchyan', 'program'] },
      hint: '留空使用 Mirror酱插件中的全局 CDK。没有 CDK 时只检查版本，下载改用 GitHub；由程序自己更新时，CDK 会交给程序。' },
    { key: 'beforeRun', label: '运行前更新', kind: 'boolean', default: true, section: '更新', visibleWhen: { not: { key: 'source', equals: 'none' } },
      hint: '托管运行前先检查更新，有新版本就先安装再运行。更新失败时沿用当前版本继续运行。' },
  ]
}
