import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fetchPluginTarball } from './market.ts'
import { releaseCollection, selectedRelease, stageBuiltinArchive, type PackageRelease, type ReleaseSelection } from './plugin-releases.ts'
import { parseSetupProfile, type SetupLockEntry, type SetupProfileEntry } from './setup-profile.ts'
import type { DatabaseTransaction, MasDatabase, Row } from './database.ts'

export type { SetupLockEntry } from './setup-profile.ts'

export type SetupInstalled = {
  version?: string; pendingVersion?: string; enabled?: boolean; savedEnabled?: boolean; configured?: boolean
  required?: boolean; unavailable?: string; failed?: boolean; versionPinned?: boolean; activeKey?: string
}

export type SetupPreviewItem = {
  id: string; name: string; version: string; action: 'download' | 'reuse'; enabled: boolean
  config: 'none' | 'import' | 'preserve'; fromVersion?: string; issue?: string; unavailable?: string
  required?: boolean; presentation?: SetupProfileEntry['presentation']
}

export type SetupPreview = { id: string; registry: string; items: SetupPreviewItem[]; canApply: boolean }

export type SetupStatusItem = SetupPreviewItem & { state?: 'waiting' | 'downloading' | 'staged' | 'ready' | 'failed'; message?: string }

export type SetupStatus = {
  phase: 'idle' | 'downloading' | 'validating' | 'committing' | 'pending-restart' | 'ready' | 'failed' | 'cancelled' | 'skipped'
  prompt: boolean; registry?: string; items: SetupStatusItem[]; error?: string; restartRequired: boolean
}

/** Initialization state: `setup` (installation status), `wizard` (completed steps) and `rerun` (wizard requested again). */
declare module './database.ts' {
  interface MasTables { initialization: Row }
}

type SetupOptions = {
  database: MasDatabase; dataDir: string; defaultYaml: string; lock: readonly SetupLockEntry[]; fresh: boolean; reinitializing?: boolean
  inspect(id: string): SetupInstalled | undefined
  enableKey?(id: string): string
  /** Validates a configuration and returns its write, which runs in the transaction that commits the installation. */
  prepareConfig?(id: string, draft: unknown, release?: PackageRelease): Promise<(tx: DatabaseTransaction) => Promise<void>>
  publish(): void
  request?: typeof fetch
}

type PlannedEntry = { input: SetupProfileEntry; item: SetupPreviewItem; changeEnabled?: boolean; pending: boolean }
type Plan = { preview: SetupPreview; entries: PlannedEntry[] }
type CachedArchive = { body: Buffer; key: string; path: string; cached: boolean }

const collection = 'initialization'
const marker = 'setup'
const interrupted = new Set<SetupStatus['phase']>(['downloading', 'validating', 'committing'])
const maximumArchiveBytes = 16 * 1024 * 1024
const previewLifetime = 15 * 60 * 1000

function integrityOf(data: Buffer) {
  return `sha512-${createHash('sha512').update(data).digest('base64')}`
}

export class SetupCoordinator {
  private readonly options: SetupOptions
  private current: SetupStatus
  private planned?: Plan
  private expiry?: NodeJS.Timeout
  private controller?: AbortController
  private operation?: Promise<void>
  private archivePins = new Map<string, string>()
  private closed = false

  /** Reads and saves the stored status, marking an interrupted installation as failed. */
  static async create(options: SetupOptions) {
    const stored = await options.database.get(collection, marker) as (Row & SetupStatus) | undefined
    const { id: _, ...prior } = stored ?? { id: marker, phase: 'idle' as const, prompt: options.fresh, items: [], restartRequired: false }
    if (options.fresh && prior.phase === 'idle') prior.prompt = true
    const current: SetupStatus = interrupted.has(prior.phase)
      ? { ...prior, phase: 'failed', error: '上一次初始化被中断，请重新安装。' }
      : prior
    const coordinator = new SetupCoordinator(options, current)
    await coordinator.saveStatus(current)
    return coordinator
  }

  /** Prefer `SetupCoordinator.create`, which restores the saved status. */
  constructor(options: SetupOptions, current: SetupStatus) {
    this.options = options
    this.current = current
  }

  get busy() { return this.operation !== undefined }
  get defaultYaml() { return this.options.defaultYaml }

  status(): SetupStatus { return structuredClone(this.current) }

  preview(yaml?: string, registry?: string): SetupPreview {
    if (this.closed || this.busy) throw new Error('初始化正在运行')
    if (this.current.restartRequired) throw new Error('请先重启后端以应用上一批初始化')
    this.clearPreview()
    const profile = parseSetupProfile(yaml ?? this.defaultYaml, this.options.lock, registry)
    const entries = profile.entries.map(entry => this.planEntry(yaml === undefined ? { ...entry, explicitVersion: false } : entry))
    const items = entries.map(entry => entry.item)
    const preview = { id: randomUUID(), registry: profile.registry, items, canApply: items.every(item => !item.issue) }
    this.planned = { preview, entries }
    this.expiry = setTimeout(() => this.clearPreview(), previewLifetime).unref()
    return structuredClone(preview)
  }

  async apply(previewId: string, selectedIds?: unknown): Promise<SetupStatus> {
    if (this.closed || this.busy) throw new Error('初始化正在运行')
    if (this.current.restartRequired) throw new Error('请先重启后端以应用上一批初始化')
    const pending = this.planned
    if (!pending || pending.preview.id !== previewId) throw new Error('安装清单已失效，请重新读取')
    if (selectedIds !== undefined && (!Array.isArray(selectedIds) || selectedIds.length > pending.entries.length ||
        selectedIds.some(id => typeof id !== 'string' || !pending.entries.some(entry => entry.item.id === id)))) {
      throw new Error('请选择清单中的有效插件')
    }
    const selected = selectedIds === undefined ? undefined : new Set(selectedIds as string[])
    if (selected && pending.entries.some(entry => entry.item.required && !selected.has(entry.item.id))) {
      throw new Error('必须保留清单中的必要组件')
    }
    const entries = pending.entries.filter(entry => !selected || selected.has(entry.item.id))
    const plan = { preview: { ...pending.preview, items: entries.map(entry => entry.item) }, entries }
    this.assertPlanCurrent(plan.entries)
    this.clearPreview()
    const controller = new AbortController()
    this.controller = controller
    const start = { ...this.current, phase: 'downloading' as const, registry: plan.preview.registry,
      items: plan.preview.items.map(item => ({ ...item, state: 'waiting' as const })), error: undefined, restartRequired: false }
    const prior = this.current
    const started = this.saveStatus(start)
    this.operation = started.then(() => this.install(plan, controller.signal), () => { this.current = prior }).finally(() => {
      this.controller = undefined
      this.operation = undefined
      this.options.publish()
    })
    this.options.publish()
    await started
    return this.status()
  }

  cancel(): SetupStatus {
    this.clearPreview()
    this.controller?.abort()
    return this.status()
  }

  async reconcile() {
    if (this.current.phase !== 'pending-restart') return
    await this.saveStatus(this.actualStatus())
    this.options.publish()
  }

  async close() {
    this.closed = true
    this.clearPreview()
    this.controller?.abort()
    await this.operation
  }

  /** Takes effect in memory at once; the returned promise settles when the status is stored. */
  private async saveStatus(status: SetupStatus) {
    this.current = status
    await this.options.database.put(collection, { id: marker, ...status })
  }

  private async updateStatus(patch: Partial<SetupStatus>) {
    const saved = this.saveStatus({ ...this.current, ...patch })
    this.options.publish()
    await saved
  }

  private markItem(id: string, state: SetupStatusItem['state'], message?: string) {
    return this.updateStatus({ items: this.current.items.map(item => item.id === id ? { ...item, state, message } : item) })
  }

  private clearPreview() {
    clearTimeout(this.expiry)
    this.expiry = undefined
    this.planned = undefined
  }

  private actualStatus(): SetupStatus {
    const items = this.current.items.map((item): SetupStatusItem => {
      const installed = this.options.inspect(item.id)
      const versionMatches = installed?.version === item.version && !installed.pendingVersion
      const configApplied = item.config !== 'import' || installed?.configured
      if (!versionMatches || !configApplied || installed?.failed || installed?.enabled !== item.enabled) {
        return { ...item, state: 'failed', message: !versionMatches ? '插件未加载到指定版本' : '插件配置或启停状态未生效，请查看插件配置与系统日志' }
      }
      return { ...item, state: 'ready', message: undefined }
    })
    const failed = items.some(item => item.state === 'failed')
    return { ...this.current, phase: failed ? 'failed' : 'ready', prompt: failed && this.current.prompt, restartRequired: false, items,
      error: failed ? '部分插件未按清单生效，请查看各项状态。' : undefined }
  }

  private planEntry(input: SetupProfileEntry): PlannedEntry {
    const installed = this.options.inspect(input.id)
    const existingVersion = installed?.pendingVersion ?? installed?.version
    const mismatch = !!existingVersion && existingVersion !== input.version
    const changeVersion = mismatch && this.options.reinitializing && input.explicitVersion &&
      !installed?.versionPinned && !installed?.pendingVersion
    const action = !existingVersion || changeVersion ? 'download' : 'reuse'
    const existingEnabled = installed?.savedEnabled ?? (existingVersion && !this.current.prompt ? installed?.enabled : undefined)
    const enabled = installed?.required === true || (existingEnabled ??
      (installed?.unavailable ? false : input.enabled ?? installed?.enabled ?? false))
    const config = input.config === undefined ? 'none' : installed?.configured ? 'preserve' : 'import'
    let issue: string | undefined
    if (mismatch && !changeVersion) {
      issue = `已安装或暂存 ${existingVersion}，请调整清单或先在市场处理版本`
    } else if (config === 'import' && !this.options.prepareConfig) {
      issue = '当前宿主无法导入插件配置'
    } else if (input.id === 'auth' && enabled && !installed?.configured && config !== 'import') {
      issue = '启用控制台认证需要在 config 中提供用户名和密码'
    }
    const changeEnabled = installed?.savedEnabled !== undefined || installed?.required ||
      (existingVersion && enabled === installed?.enabled) ? undefined : enabled
    const pending = Boolean(installed?.pendingVersion)
    return { input, changeEnabled, pending, item: { id: input.id, name: input.name, version: input.version,
      action, enabled, config, issue, ...(changeVersion && { fromVersion: existingVersion }), unavailable: installed?.unavailable,
      required: installed?.required === true || undefined, presentation: input.presentation } }
  }

  private assertPlanCurrent(entries: readonly PlannedEntry[]) {
    for (const entry of entries) {
      const refreshed = this.planEntry(entry.input)
      if (refreshed.item.issue || refreshed.changeEnabled !== entry.changeEnabled || refreshed.pending !== entry.pending ||
          JSON.stringify(refreshed.item) !== JSON.stringify(entry.item)) throw new Error('插件状态已发生变化，请重新读取安装清单')
    }
  }

  private async archive(entry: SetupProfileEntry, registry: string, signal: AbortSignal): Promise<CachedArchive> {
    const key = `${registry}\n${entry.name}@${entry.version}`
    const root = join(this.options.dataDir, 'setup-cache')
    const file = (integrity: string) => join(root, `${createHash('sha256').update(key + integrity).digest('hex')}.tgz`)
    const pin = entry.integrity ?? this.archivePins.get(key)
    const directory = await lstat(root).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return undefined
    })
    if (directory && !directory.isDirectory()) throw new Error('初始化归档缓存目录无效')
    if (pin && directory) {
      const path = file(pin)
      const info = await lstat(path).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return undefined
      })
      if (info?.isFile()) {
        if (info.size <= maximumArchiveBytes) {
          const body = await readFile(path, { signal })
          if (body.length <= maximumArchiveBytes && integrityOf(body) === pin) return { body, key, path, cached: true }
        }
        await unlink(path)
      }
    }
    const body = await fetchPluginTarball(entry.name, entry.version, this.options.request ?? fetch, { registry, integrity: pin, signal })
    const integrity = integrityOf(body)
    this.archivePins.set(key, integrity)
    return { body, key, path: file(integrity), cached: false }
  }

  private async rememberArchive(archive: CachedArchive, signal: AbortSignal) {
    if (archive.cached) return
    await mkdir(join(this.options.dataDir, 'setup-cache'), { recursive: true, mode: 0o700 })
    await writeFile(archive.path, archive.body, { flag: 'wx', mode: 0o600, signal }).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    })
  }

  private async install(plan: Plan, signal: AbortSignal) {
    const archives: Pick<CachedArchive, 'key' | 'path'>[] = []
    const staged = new Map<string, PackageRelease & { key: string }>()
    const configWrites: ((tx: DatabaseTransaction) => Promise<void>)[] = []
    let focus: string | undefined
    let preparingConfig = false
    try {
      for (const entry of plan.entries) {
        signal.throwIfAborted()
        focus = entry.item.id
        if (entry.item.action === 'download') {
          await this.markItem(focus, 'downloading')
          const archive = await this.archive(entry.input, plan.preview.registry, signal)
          const { key, release } = await stageBuiltinArchive(this.options.dataDir, focus, entry.item.version, archive.body,
            { name: entry.item.name, signal })
          staged.set(focus, { ...release, key })
          await this.rememberArchive(archive, signal)
          archives.push({ key: archive.key, path: archive.path })
        } else if (entry.pending) {
          const selected = await this.options.database.get(releaseCollection, focus)
          if (selected?.version !== entry.item.version) throw new Error('插件待生效版本已变化，请重新读取安装清单')
          selectedRelease(this.options.dataDir, selected)
        }
        await this.markItem(focus, 'staged')
      }
      await this.updateStatus({ phase: 'validating' })
      for (const entry of plan.entries) {
        signal.throwIfAborted()
        if (entry.item.config !== 'import') continue
        focus = entry.item.id
        preparingConfig = true
        const selected = await this.options.database.get(releaseCollection, focus)
        const release = staged.get(focus) ?? (selected?.version === entry.item.version ? selectedRelease(this.options.dataDir, selected) : undefined)
        configWrites.push(await this.options.prepareConfig!(focus, entry.input.config, release))
        preparingConfig = false
      }
      signal.throwIfAborted()
      focus = undefined
      this.assertPlanCurrent(plan.entries)
      await this.updateStatus({ phase: 'committing' })
      const restartRequired = !!(staged.size || configWrites.length || plan.entries.some(entry => entry.pending || entry.changeEnabled !== undefined))
      const status: SetupStatus = restartRequired ? { ...this.current, phase: 'pending-restart', restartRequired,
        items: this.current.items.map(item => ({ ...item, state: 'staged' })) } : this.actualStatus()
      await this.options.database.transaction(async tx => {
        for (const [id, release] of staged) {
          const existing = await tx.get(releaseCollection, id)
          const previous = existing && existing.key === this.options.inspect(id)?.activeKey
            ? { key: existing.key, version: existing.version } : existing?.previous
          await tx.put(releaseCollection, { id, version: release.version, key: release.key, ...previous && { previous } } satisfies ReleaseSelection)
        }
        for (const entry of plan.entries) if (entry.changeEnabled !== undefined) {
          await tx.put('plugins', { id: this.options.enableKey?.(entry.item.id) ?? entry.item.id, enabled: entry.changeEnabled })
        }
        for (const write of configWrites) await write(tx)
        await tx.put(collection, { id: marker, ...status })
      })
      this.current = status
      this.options.publish()
      for (const archive of archives) {
        this.archivePins.delete(archive.key)
        await unlink(archive.path).catch(() => undefined)
      }
    } catch (error) {
      const cancelled = signal.aborted
      const message = cancelled ? '已取消初始化，安装与配置记录保持原状。'
        : preparingConfig ? '插件配置未通过校验，请检查 YAML 的 config 字段。'
          : error instanceof Error ? error.message : '初始化失败'
      const items = this.current.items.map((item): SetupStatusItem => !cancelled && item.id === focus
        ? { ...item, state: 'failed', message } : item)
      // The status stays in memory when it cannot be stored.
      await this.updateStatus({ phase: cancelled ? 'cancelled' : 'failed', items, error: message, restartRequired: false }).catch(() => undefined)
    } finally {
      for (const entry of plan.entries) entry.input.config = undefined
    }
  }
}
