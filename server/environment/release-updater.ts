/**
 * Version checks and updates of script programs. The adapter plugin that registers a program owns them through an
 * `InstallationUpdater`; `releaseUpdater` builds one for programs published on Mirror酱 or GitHub releases. The host only
 * calls the updater, keeps runs away meanwhile and stores what it returns.
 */
import { randomUUID } from 'node:crypto'
import { cp, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { runLogger, type RunLogger } from '../logging.ts'
import { compareMirrorVersions, type MirrorChannel, type MirrorChyan, type MirrorResource } from '../mirrorchyan.ts'
import type { NetworkClient } from '../network.ts'
import { downloadVerified } from '../verified-download.ts'
import { contentRoot, extractArchive, installArchive, requireEntries } from './archive.ts'
import { githubDownloadHosts, latestGithubRelease, type GithubResource } from './github.ts'
import type { CatalogEntry, Installation } from './installations.ts'

/** `program` leaves the update to the script program itself; the updater starts it and may hand it the CDK. */
export type UpdateSource = 'none' | 'mirrorchyan' | 'github' | 'program'

export type CdkCheck = { state: 'none' | 'valid' | 'problem'; problem?: string; expiresAt?: number }

/** What an updater found out. */
export type UpdateCheck = {
  current?: string
  latest?: string
  available: boolean
  source: UpdateSource
  /** Why nothing is or was installed. */
  reason?: string
  cdkProblem?: string
  cdk?: CdkCheck
  releaseNote?: string
  /** Channel, system and architecture the source answered for. */
  channel?: MirrorChannel
  platform?: string
}

export type UpdateContext = {
  signal: AbortSignal
  log(line: string): void
  /** Lines with a level, read with `runLogger(context)`; they show as progress like those of `log`. */
  logger?: RunLogger
  /** Version the provider's `inspect` read just now, or the stored one. */
  current?: string
  /** Installation directory; for file providers the directory of the file. */
  root: string
  /** Mirror酱 client, when its plugin is enabled. */
  mirrorchyan?: MirrorChyan
  /** 查询和下载用它，见 docs/contracts/network.md。 */
  network: NetworkClient
  /** This program's CDK, or the global one. Hand it only to Mirror酱 or to the program itself, and never log it. */
  cdk(): Promise<string | undefined>
}

/** `work` is an empty working directory, removed afterwards. */
export type UpdateWorkContext = UpdateContext & { work: string }

/** The adapter's module that checks for and installs updates of its script program. */
export type InstallationUpdater = {
  /** Sources the user can choose; the first one is preselected unless `defaultSource` says otherwise. */
  sources: readonly Exclude<UpdateSource, 'none'>[]
  defaultSource?: UpdateSource
  /** Looks for a newer version without installing anything or spending a download. */
  check(installation: Readonly<Installation>, context: UpdateContext): Promise<UpdateCheck>
  /** Checks and installs a newer version. Throws on failure and leaves the previous version usable. */
  update(installation: Readonly<Installation>, context: UpdateWorkContext): Promise<UpdateCheck & { updated: boolean }>
  /** Installs a catalog entry into the empty or missing directory `installation.path`. Required when the provider has a catalog. */
  install?(installation: Readonly<Installation>, entry: CatalogEntry, context: UpdateWorkContext): Promise<UpdateCheck>
}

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
  /** Lines with a level, read with `runLogger(context)`; they show as progress like those of `log`. */
  logger?: RunLogger
  /** Empty working directory of this update, removed afterwards. */
  work: string
  /** Installs an archive the default way: extract, then replace or patch the installation directory with rollback. */
  installArchive(file: string, type: 'full' | 'incremental'): Promise<void>
  /** Extracts a zip, tar.gz or (on Windows) 7z archive into a new directory under `work` and returns it, for programs that install selected files. */
  extract(file: string): Promise<string>
}

export type ReleaseUpdaterOptions = {
  /** Mirror酱 resource of this installation, when the program is published there. */
  mirrorchyan?(installation: Readonly<Installation>): MirrorResource | undefined | Promise<MirrorResource | undefined>
  /** GitHub releases of this installation, used without a CDK or when Mirror酱 has no download. */
  github?(installation: Readonly<Installation>): GithubResource | undefined | Promise<GithubResource | undefined>
  defaultSource?: UpdateSource
  /** Version order when the program does not use semantic versions. Positive when `remote` is newer. */
  compareVersions?(remote: string, current: string): number
  /** Relative paths of user data that updates never delete or overwrite, such as configuration and logs. */
  preserve?: readonly string[]
  /** Relative paths every full package must contain. Another layout is refused before anything is replaced. */
  requires?: readonly string[]
  /** Throws to refuse an extracted package that does not fit this installation, before anything is replaced. `content` of an incremental package holds only the changed files. */
  accepts?(installation: Readonly<Installation>, content: string, type: 'full' | 'incremental'): Promise<void>
  /** Replaces the default archive installation, for installers or special layouts. */
  install?(installation: Readonly<Installation>, artifact: InstallArtifact, context: InstallContext): Promise<void>
  /** Steps after the program itself is updated, such as resource updates. Also runs when the program is current. */
  afterUpdate?(installation: Readonly<Installation>, context: { signal: AbortSignal; log(line: string): void; logger?: RunLogger }): Promise<void>
}

type Plan = {
  check: UpdateCheck
  fetch?(work: string): Promise<InstallArtifact>
  /** A full package, when an incremental one cannot be applied. */
  full?(work: string): Promise<InstallArtifact>
}

type Resources = { mirrorchyan?: MirrorResource; github?: GithubResource }

/**
 * What an update would install. Mirror酱 is first asked without the CDK, which costs nothing; only `download` with a
 * newer version asks again with the CDK for a link, since Mirror酱 counts a download for every link it hands out.
 * `check` instead verifies the CDK in a way that cannot earn a link.
 */
async function planRelease(installation: Readonly<Installation>, resources: Resources, compareVersions: ((remote: string, current: string) => number) | undefined,
  context: UpdateContext, intent: 'check' | 'download'): Promise<Plan> {
  const { current, signal } = context
  const logger = runLogger(context)
  const { source, channel } = installation.update
  if (source === 'none') return { check: { current, available: false, source, reason: '未设置更新源' } }
  const order = (latest: string) => {
    if (!current) return 1
    try { return (compareVersions ?? compareMirrorVersions)(latest, current) }
    catch { return latest.replace(/^v/iu, '') === current.replace(/^v/iu, '') ? 0 : 1 }
  }
  const reasonFor = (latest: string) => order(latest) < 0 ? '本地版本高于该通道的最新版本，不降级' : '已是最新版本'
  const github = async (cdkProblem?: string, cdk?: CdkCheck): Promise<Plan> => {
    const resource = resources.github
    if (!resource) throw new Error(cdkProblem ? `Mirror酱无法下载（${cdkProblem}），且该程序没有 GitHub 更新源` : '该程序没有 GitHub 更新源')
    const release = await latestGithubRelease(resource, channel, signal, context.network.fetch)
    const available = order(release.version) > 0
    const check: UpdateCheck = { current, latest: release.version, available, source: 'github', cdkProblem, cdk, releaseNote: release.note,
      reason: available ? undefined : reasonFor(release.version) }
    if (!available || intent === 'check') return { check }
    const names = release.assets.map(item => item.name)
    const asset = release.assets.find(item => resource.asset(item.name, names))
    if (!asset) return { check: { ...check, reason: 'GitHub 发行版缺少适用于当前系统且带 SHA-256 的安装包' } }
    return { check, fetch: async work => ({ file: await downloadVerified({ url: asset.url, directory: work, name: asset.name.replace(/[^\w.-]/gu, '_'), sha256: asset.sha256, size: asset.size,
      maxBytes: asset.size, load: context.network.fetch, signal, hosts: githubDownloadHosts, headers: { 'User-Agent': 'AutoMascWebui' } }), type: 'full', version: release.version, source: 'github' }) }
  }
  const resource = resources.mirrorchyan
  if (!resource && !resources.github) return { check: { current, available: false, source, reason: '该程序没有声明更新来源' } }
  if (source === 'github' || !resource) return github()
  const mirror = context.mirrorchyan
  if (!mirror) {
    if (resources.github) return github('Mirror酱插件未启用')
    throw new Error('请启用 Mirror酱插件')
  }
  const cdk = await context.cdk()
  const probe = await mirror.check(resource, { channel, signal })
  const available = order(probe.version) > 0
  const answered = { channel: probe.channel, platform: [probe.os, probe.arch].filter(Boolean).join('/') || undefined, releaseNote: probe.releaseNote }
  if (intent === 'check' || !available) {
    // Verifying asks as if the latest were installed, so Mirror酱 has no link to count.
    const state: CdkCheck = cdk ? await mirror.verifyCdk(resource, { cdk, latest: probe.version, channel, signal }) : { state: 'none' }
    const cdkProblem = state.state === 'problem' ? state.problem : cdk ? undefined : '未填写 CDK'
    return { check: { current, latest: probe.version, available, source: 'mirrorchyan', cdkProblem, cdk: state, ...answered, reason: available ? undefined : reasonFor(probe.version) } }
  }
  if (!cdk) {
    if (resources.github) {
      logger.info('未填写 Mirror酱 CDK，改用 GitHub')
      return github('未填写 CDK', { state: 'none' })
    }
    return { check: { current, latest: probe.version, available, source: 'mirrorchyan', cdkProblem: '未填写 CDK', cdk: { state: 'none' }, ...answered, reason: '需要 Mirror酱 CDK 才能下载' } }
  }
  const answer = await mirror.check(resource, { intent: 'download', channel, currentVersion: current, cdk, signal })
  const download = answer.download
  if (!download) {
    const problem = answer.cdk.problem ?? 'Mirror酱未返回下载地址'
    if (resources.github) {
      logger.warn(`Mirror酱无法下载（${problem}），改用 GitHub`)
      return github(problem, answer.cdk)
    }
    return { check: { current, latest: answer.version, available, source: 'mirrorchyan', cdkProblem: problem, cdk: answer.cdk, ...answered, reason: `需要可用的 Mirror酱 CDK（${problem}）` } }
  }
  const full = async (work: string): Promise<InstallArtifact> => {
    const again = await mirror.check(resource, { intent: 'download', channel, cdk, signal })
    if (!again.download) throw new Error('Mirror酱未返回完整包')
    return { file: await mirror.download(again.download, work, { name: 'full.zip', signal }), type: 'full', version: again.version, source: 'mirrorchyan' }
  }
  return { check: { current, latest: answer.version, available, source: 'mirrorchyan', cdk: answer.cdk, ...answered },
    fetch: async work => ({ file: await mirror.download(download, work, { signal }), type: download.type, version: answer.version, source: 'mirrorchyan' }),
    full: download.type === 'incremental' ? full : undefined }
}

const sourceName = (source: UpdateSource) => source === 'mirrorchyan' ? 'Mirror酱' : 'GitHub'

/** Downloads the newest release of a catalog entry as a full package into the working directory. */
export async function downloadRelease(installation: Readonly<Installation>, entry: CatalogEntry, context: UpdateWorkContext, compareVersions?: ReleaseUpdaterOptions['compareVersions']) {
  const { check, fetch, full } = await planRelease(installation, entry, compareVersions, { ...context, current: undefined }, 'download')
  if (!fetch) throw new Error(check.reason ?? '没有可下载的安装包')
  runLogger(context).info(`正在下载 ${entry.label} ${check.latest}（${sourceName(check.source)}）`)
  let artifact = await fetch(context.work)
  if (artifact.type === 'incremental') {
    if (!full) throw new Error('Mirror酱只返回了增量包，无法全新安装')
    artifact = await full(context.work)
  }
  return { check, artifact }
}

/** Installs catalog entries for providers without an updater, such as programs that update themselves. */
export function releaseInstaller(options: Pick<ReleaseUpdaterOptions, 'requires' | 'afterUpdate' | 'compareVersions'> = {}): NonNullable<InstallationUpdater['install']> {
  return async (installation, entry, context) => {
    const { signal, log, work } = context
    const logger = runLogger(context)
    const { check, artifact } = await downloadRelease(installation, entry, context, options.compareVersions)
    logger.debug('正在解压')
    const content = await contentRoot(await extractArchive(artifact.file, join(work, 'content')))
    await requireEntries(content, options.requires)
    logger.debug('正在写入安装目录')
    // The host created the directory, so its entries are copied one by one; nothing in it is overwritten.
    for (const name of await readdir(content)) await cp(join(content, name), join(installation.path, name), { recursive: true, force: false, errorOnExist: true })
    await options.afterUpdate?.(installation, { signal, log, logger })
    return { ...check, latest: artifact.version }
  }
}

/** An updater for programs released on Mirror酱 or GitHub: checks, verified downloads, rollback and full-package fallback. */
export function releaseUpdater(options: ReleaseUpdaterOptions): InstallationUpdater {
  const sources = [...options.mirrorchyan ? ['mirrorchyan' as const] : [], ...options.github ? ['github' as const] : []]
  if (!sources.length) throw new Error('更新模块至少需要 Mirror酱 或 GitHub 中的一个来源')
  const plan = async (installation: Readonly<Installation>, context: UpdateContext, intent: 'check' | 'download') => planRelease(installation,
    { mirrorchyan: await options.mirrorchyan?.(installation), github: await options.github?.(installation) }, options.compareVersions, context, intent)
  return {
    sources, defaultSource: options.defaultSource,
    async check(installation, context) { return (await plan(installation, context, 'check')).check },
    async update(installation, context) {
      const { signal, log, work } = context
      const logger = runLogger(context)
      const { check, fetch, full } = await plan(installation, context, 'download')
      if (!check.available || !fetch) {
        if (!check.available) await options.afterUpdate?.(installation, { signal, log, logger })
        return { ...check, updated: false }
      }
      logger.info(`正在下载 ${installation.name} ${check.latest}（${sourceName(check.source)}）`)
      const extract = (file: string) => extractArchive(file, join(work, `content-${randomUUID()}`))
      const archive = async (file: string, type: 'full' | 'incremental') => {
        const extracted = await extract(file)
        const content = type === 'incremental' ? extracted : await contentRoot(extracted)
        if (type === 'full') await requireEntries(content, options.requires)
        await options.accepts?.(installation, content, type)
        await installArchive({ target: context.root, content, type, preserve: options.preserve })
      }
      const apply = async (artifact: InstallArtifact) => {
        if (options.install) await options.install(installation, artifact, { signal, log, logger, work, installArchive: archive, extract })
        else await archive(artifact.file, artifact.type)
      }
      let artifact = await fetch(work)
      try { await apply(artifact) }
      catch (error) {
        if (artifact.type !== 'incremental' || !full) throw error
        logger.warn(`增量包无法应用，改用完整包：${error instanceof Error ? error.message : String(error)}`)
        artifact = await full(work)
        await apply(artifact)
      }
      await options.afterUpdate?.(installation, { signal, log, logger })
      return { ...check, latest: artifact.version, updated: true }
    },
    install: releaseInstaller(options),
  }
}
