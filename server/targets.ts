import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { readdir, readlink } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Context } from 'cordis'
import { optionalText, textList } from './adapters.ts'
import { isTcp, sameAdbEndpoint, waitReady } from './emulator-connection.ts'
import { adbEnvironment, instanceIndex, managedEmulator, managerCommand, NativeEmulator, nativeManagerKind, type NativeInstance, type ManagerKind } from './emulator-managers.ts'
import { discoverEmulators, emulatorIdentity, type DiscoveredEmulator } from './emulator-discovery.ts'
import { stopProcess, type Runner, type Script } from './execution.ts'
import type { Feature } from './features.ts'
import type { MasFiles } from './files.ts'
import type { TargetRunOptions } from './run-lifecycle.ts'
import { starwardExecutable, starwardGames, starwardLaunchUri, starwardSettings } from './starward.ts'
import type { Row, Store } from './storage.ts'
import type { Component, Field, Input, UiRegistry } from './ui.ts'

type Program = { command?: string; args?: string[]; cwd?: string }
type Profile = Row & Program & { name: string; enabled: boolean; timeoutSeconds: number; address?: string; adbPath?: string }
export type EmulatorProfile = Profile & { kind?: 'adb' | 'mumu' | 'ldplayer' | 'modavd'; instanceIndex?: number; window?: boolean }
export type GameProfile = Profile & { kind: 'adb' | 'desktop' | 'starward'; packageName?: string; activity?: string; waitForWindow?: boolean;
  gameBiz?: string; installPath?: string; windowExecutable?: string }
type Stage = 'emulator' | 'game'
type Cleanup = () => Promise<void>
type Process = { pid: number; exited(): boolean; close: Cleanup }
type DesktopProcess = { pid: number; windowHandle?: number }
type CommandResult = { code: number; stdout: string; stderr?: string }
type Connection = { address?: string; adbPath: string; adbServerPort?: number }

const launcherIntent = ['-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER']

export type TargetHost = {
  platform: NodeJS.Platform
  command(executable: string, args: string[], signal: AbortSignal, options?: { timeout?: number; env?: NodeJS.ProcessEnv }): Promise<CommandResult>
  start(executable: string, args: string[], cwd: string | undefined, signal: AbortSignal): Promise<Process>
  desktop(executable: string, signal: AbortSignal): Promise<DesktopProcess[]>
  openStarward?(uri: string, signal: AbortSignal): Promise<void>
  mumuAdbOwner?(address: string, signal: AbortSignal): Promise<number | undefined>
  tcpOwner?(address: string, signal: AbortSignal): Promise<number | undefined>
  pause(ms: number, signal: AbortSignal): Promise<void>
}

export type EmulatorDiscoveryRules = { commands: readonly string[]; roots: readonly string[] }
export type NativeEmulatorDriver = {
  command(value: string | undefined): string
  manager(command: string, host: TargetHost): Pick<NativeEmulator, keyof NativeEmulator>
  discovery: EmulatorDiscoveryRules
  label: string
  requiresBooted: boolean
}
export type MumuDriver = {
  discovery?: EmulatorDiscoveryRules
  label?: string
  command(value: string | undefined): string
  list(runtime: TargetHost, command: string | undefined, signal: AbortSignal): Promise<NativeInstance[]>
  prepare(emulator: EmulatorProfile, index: string, runtime: TargetHost, signal: AbortSignal, undo: Cleanup[],
    options: TargetRunOptions, probeAdb: (connection: Connection, signal: AbortSignal) => Promise<boolean>): Promise<Connection>
}

function record(value: unknown): Input {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Input : {}
}

function executablePath(path: string) {
  let canonical: string
  try { canonical = realpathSync.native(path) } catch { canonical = resolve(path) }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

function emulatorKey(profile: Pick<EmulatorProfile, 'kind' | 'address' | 'command' | 'instanceIndex'>) {
  return emulatorIdentity({ ...profile, command: profile.command ? executablePath(profile.command) : undefined })
}

function exec(executable: string, args: string[], signal: AbortSignal, env = process.env, timeout = 8000): Promise<CommandResult> {
  signal.throwIfAborted()
  const decode = (value: Buffer) => {
    const utf8 = value.toString('utf8')
    return process.platform === 'win32' && utf8.includes('\uFFFD') ? new TextDecoder('gb18030').decode(value) : utf8
  }
  return new Promise((resolve, reject) => {
    execFile(executable, args, { signal, windowsHide: true, shell: false, timeout, maxBuffer: 1024 * 1024, env, encoding: 'buffer' }, (error, stdout, stderr) => {
      if (signal.aborted) return reject(signal.reason)
      if (error && typeof error.code !== 'number') return reject(new Error('无法运行目标探测程序，或程序未在限定时间内退出'))
      resolve({ code: Number(error?.code ?? 0), stdout: decode(stdout), stderr: decode(stderr) })
    })
  })
}

const host: TargetHost = {
  platform: process.platform,
  command: (executable, args, signal, options) => exec(executable, args, signal, options?.env, options?.timeout),
  pause: (ms, signal) => sleep(ms, undefined, { signal }),
  async openStarward(uri, signal) {
    const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', [
      '$ErrorActionPreference = "Stop"',
      '$protocol = Get-Item -LiteralPath "Registry::HKEY_CLASSES_ROOT\\Starward" -ErrorAction SilentlyContinue',
      '$command = Get-Item -LiteralPath "Registry::HKEY_CLASSES_ROOT\\Starward\\shell\\open\\command" -ErrorAction SilentlyContinue',
      'if ($null -eq $protocol -or $protocol.GetValueNames() -notcontains "URL Protocol" -or $null -eq $command -or [string]::IsNullOrWhiteSpace($command.GetValue(""))) { exit 2 }',
      '$start = [System.Diagnostics.ProcessStartInfo]::new()',
      '$start.FileName = $env:MAS_TARGET_STARWARD_URI',
      '$start.UseShellExecute = $true',
      '$process = [System.Diagnostics.Process]::Start($start)',
      'if ($null -ne $process) { $process.Dispose() }',
    ].join('\n')], signal, { ...process.env, MAS_TARGET_STARWARD_URI: uri })
    if (result.code === 2) throw new Error('当前 Windows 用户未注册 Starward URL 协议，请在 Starward 的设置中启用')
    if (result.code) throw new Error('Windows 无法打开 Starward URL 协议，请检查 Starward 安装和协议注册')
  },
  async tcpOwner(address, signal) {
    const endpoint = /^127\.0\.0\.1:(\d{1,5})$/u.exec(address)
    if (process.platform !== 'win32' || !endpoint) return undefined
    const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$p=@(Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort ([int]$env:MAS_TARGET_VM_PORT) -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique); if ($p.Count -eq 1) { $p[0] }'],
    signal, { ...process.env, MAS_TARGET_VM_PORT: endpoint[1] })
    const pid = Number(result.stdout.trim())
    return result.code === 0 && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
  },
  async start(executable, args, cwd, signal) {
    signal.throwIfAborted()
    const child = spawn(executable, args, { cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: 'ignore' })
    const finished = new Promise<void>(resolve => child.once('close', () => resolve()))
    const acquired = await new Promise<boolean>(resolve => {
      child.once('spawn', () => resolve(true))
      child.once('error', () => resolve(false))
    })
    if (!acquired || !child.pid) throw new Error('无法启动目标进程，请检查前台可执行文件和工作目录')
    const close = async () => {
      stopProcess(child)
      const deadline = new AbortController()
      try {
        await Promise.race([finished, sleep(6500, undefined, { signal: deadline.signal }).then(() => { throw new Error('已请求停止目标进程，但未确认退出') })])
      } finally { deadline.abort() }
    }
    if (signal.aborted) {
      try { await close() } finally { signal.throwIfAborted() }
    }
    return { pid: child.pid, exited: () => child.exitCode !== null || child.signalCode !== null, close }
  },
  async desktop(executable, signal) {
    if (process.platform === 'win32') {
      const expected = executablePath(executable)
      const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
        '$ErrorActionPreference = "Stop"',
        '$wanted = $env:MAS_TARGET_IMAGE_NAME',
        '$rows = @(Get-Process | ForEach-Object { try { $image = $_.Path; if ($image) { $leaf = [IO.Path]::GetFileName($image); if ($leaf -ieq $wanted -or $leaf -match "~[0-9]+") { [pscustomobject]@{ pid = $_.Id; image = $image; windowHandle = [int64]$_.MainWindowHandle } } } } catch {} })',
        'ConvertTo-Json -InputObject $rows -Compress',
      ].join('\n')], signal, { ...process.env, MAS_TARGET_IMAGE_NAME: basename(expected) })
      if (result.code !== 0) throw new Error('无法检查 Windows 游戏进程')
      const rows = JSON.parse(result.stdout.replace(/^\uFEFF/, '')) as (DesktopProcess & { image: string })[]
      return rows.filter(item => Number.isSafeInteger(item.pid) && typeof item.image === 'string' && executablePath(item.image) === expected)
        .map(({ pid, windowHandle }) => ({ pid, windowHandle }))
    }
    if (process.platform !== 'linux') throw new Error('当前主机不支持桌面进程探测')
    const matches: DesktopProcess[] = []
    const expected = executablePath(executable)
    for (const pid of await readdir('/proc')) {
      signal.throwIfAborted()
      if (!/^\d+$/.test(pid)) continue
      const path = await readlink(`/proc/${pid}/exe`).catch(() => undefined)
      if (path === expected) matches.push({ pid: Number(pid) })
    }
    return matches
  },
}

function checkedAdb(address: string) {
  if (!/^[\w.:\[\]-]{1,256}$/.test(address) || address.startsWith('-')) throw new Error('请输入有效的 ADB 设备序列号或地址')
  return address
}

function timed(signal: AbortSignal, seconds: number) {
  return AbortSignal.any([signal, AbortSignal.timeout((Number.isInteger(seconds) && seconds > 0 ? Math.min(seconds, 300) : 90) * 1000)])
}

function explicit(script: Script, key: 'address' | 'adbPath' | 'windowHandle') {
  return record(script.adapterConfig)[key] || script[key]
}

function connection(script: Script, emulator?: EmulatorProfile, game?: GameProfile): Connection & { managerAddress: boolean } {
  const android = game?.kind === 'adb' ? game : undefined
  const managerAddress = managedEmulator(emulator?.kind)
  return { managerAddress, address: managerAddress ? undefined : optionalText(explicit(script, 'address')) || emulator?.address || android?.address,
    adbPath: managerAddress ? 'adb' : optionalText(explicit(script, 'adbPath')) || emulator?.adbPath || android?.adbPath || 'adb' }
}

function selectedScript(script: Script, target: ReturnType<typeof connection>, useAdb: boolean, windowHandle?: number): Script {
  const properties: Input = {}
  if (useAdb) {
    const top = optionalText(script.address)
    const nested = optionalText(record(script.adapterConfig).address)
    const topAdb = optionalText(script.adbPath)
    const nestedAdb = optionalText(record(script.adapterConfig).adbPath)
    const addressConflict = !target.managerAddress && top && nested && top !== nested
    if (addressConflict || !target.managerAddress && topAdb && nestedAdb && topAdb !== nestedAdb) {
      throw new Error('托管与专项配置中的 ADB 设置冲突，请保留同一目标')
    }
    properties.address = target.address
    properties.adbPath = target.adbPath
    if (target.adbServerPort !== undefined) {
      properties.adbServerPort = target.adbServerPort
      properties.env = { ...script.env, ...adbEnvironment(target.adbServerPort) }
    }
  }
  if (windowHandle && !explicit(script, 'windowHandle')) properties.windowHandle = windowHandle
  if (!Object.keys(properties).length) return script
  return { ...script, ...properties, ...(script.adapterConfig ? { adapterConfig: { ...record(script.adapterConfig), ...properties } } : {}) }
}

class Android {
  readonly address: string
  private readonly adbPath: string
  private readonly runtime: TargetHost

  constructor(target: Connection, runtime: TargetHost) {
    if (!target.address) throw new Error('请选择模拟器或为安卓游戏配置唯一 ADB 地址')
    this.address = checkedAdb(target.address)
    this.adbPath = target.adbPath
    const env = adbEnvironment(target.adbServerPort)
    this.runtime = env ? { ...runtime, command: (exe, args, signal) => runtime.command(exe, args, signal, { env: { ...process.env, ...env } }) } : runtime
  }

  run(args: string[], signal: AbortSignal) { return this.runtime.command(this.adbPath, ['-s', this.address, ...args], signal) }

  async status(signal: AbortSignal) {
    const result = await this.run(['get-state'], signal)
    const state = `${result.stdout}\n${result.stderr ?? ''}`
    if (result.code || result.stdout.trim() !== 'device') return /offline|unauthorized/i.test(state) ? 'present' : 'absent'
    const boot = await this.run(['shell', 'getprop', 'sys.boot_completed'], signal)
    return boot.code === 0 && boot.stdout.trim() === '1' ? 'ready' : 'present'
  }

  async connect(signal: AbortSignal) {
    if (isTcp(this.address)) await this.runtime.command(this.adbPath, ['connect', this.address], signal)
  }

  async pids(pkg: string, signal: AbortSignal) {
    const result = await this.run(['shell', 'pidof', pkg], signal)
    const values = result.stdout.trim().split(/\s+/).filter(pid => /^[1-9]\d{0,9}$/.test(pid))
    return result.code === 0 ? [...new Set(values)].sort() : []
  }

  async currentUser(signal: AbortSignal) {
    const result = await this.run(['shell', 'am', 'get-current-user'], signal)
    const user = result.stdout.trim()
    return result.code === 0 && /^\d{1,6}$/.test(user) ? user : undefined
  }

  async launcherActivity(pkg: string, user: string, signal: AbortSignal) {
    // Launcher activities can omit CATEGORY_DEFAULT, so Activity Manager needs an explicit component.
    const result = await this.run(['shell', 'cmd', 'package', 'resolve-activity', '--brief', '--user', user, ...launcherIntent, '-p', pkg], signal)
    const activity = result.stdout.split(/\r?\n/).map(line => line.trim()).find(line => line.startsWith(`${pkg}/`))?.slice(pkg.length + 1)
    if (result.code || !activity) throw new Error(`无法找到 ${pkg} 的启动入口，请确认当前安卓用户已安装游戏或填写启动活动`)
    return androidActivity(activity)
  }

  async identity(pids: string[], signal: AbortSignal) {
    const ids: string[] = []
    for (const pid of pids) {
      const result = await this.run(['shell', 'cat', `/proc/${pid}/stat`], signal)
      const at = result.stdout.lastIndexOf(')')
      const started = result.stdout.slice(at + 1).trim().split(/\s+/)[19]
      if (result.code || at < 0 || !/^\d+$/.test(started ?? '')) return ''
      ids.push(`${pid}:${started}`)
    }
    return ids.join(',')
  }
}

export function mumuIndex(value: unknown) {
  return instanceIndex(value)
}

export function selectedMumuInstance(script: Script, emulator?: Partial<EmulatorProfile>) {
  if (!emulator || !managedEmulator(emulator.kind)) return undefined
  if (script.emulatorInstance !== undefined) return mumuIndex(script.emulatorInstance)
  const legacy = record(record(script.legacy).device)
  return (legacy.emulatorId === emulator.id ? mumuIndex(legacy.index) : undefined) ?? mumuIndex(emulator.instanceIndex)
}

function sameInstance(first: NativeInstance | undefined, second: NativeInstance) {
  return !!first?.pid && first.pid === second.pid && (!first.startedAt || first.startedAt === second.startedAt)
}

async function prepareNativeEmulator(
  emulator: EmulatorProfile, native: Pick<NativeEmulator, keyof NativeEmulator>, requiresBooted: boolean, index: string, runtime: TargetHost, signal: AbortSignal, undo: Cleanup[], options: TargetRunOptions,
): Promise<Connection> {
  const initial = await native.status(index, signal)
  let owned: NativeInstance | undefined
  if (initial.running) options.log(`正在使用现有模拟器实例 ${initial.name}`)
  else {
    signal.throwIfAborted()
    // A cancelled controller must not interrupt the acknowledgement of a launch it sent.
    // Until the manager confirms it, a running instance cannot safely be considered ours.
    const seconds = Number.isInteger(emulator.timeoutSeconds) ? Math.max(1, Math.min(300, emulator.timeoutSeconds)) : 90
    const acknowledgement = AbortSignal.timeout((requiresBooted ? 8 : seconds + 10) * 1000)
    await native.start(index, emulator.window === true, seconds, acknowledgement)
    undo.push(async () => {
      const cleanup = AbortSignal.timeout(40000)
      const current = await native.status(index, cleanup)
      if (!current.running) return
      if (!sameInstance(owned, current)) {
        options.log(`未确认模拟器实例 ${current.name} 属于本轮运行，已保留现有实例`)
        return
      }
      await native.stop(index, cleanup)
      await waitReady(async () => sameInstance(owned, await native.status(index, cleanup)) ? undefined : true, cleanup, runtime)
    })
    const acquired = await native.status(index, AbortSignal.timeout(5000))
    if (acquired.running && acquired.pid) owned = acquired
    options.log(`已请求启动模拟器实例 ${initial.name}`)
  }
  return waitReady(async () => {
    const current = await native.status(index, signal)
    if (owned && !sameInstance(owned, current)) throw new Error('本轮启动的模拟器实例已退出或被替换')
    if (initial.running && initial.pid && current.running && current.pid && !sameInstance(initial, current)) {
      throw new Error('准备期间模拟器进程发生变化，请重跑托管')
    }
    if (!current.running) return undefined
    if (!initial.running && current.pid) owned ??= current
    if (!current.booted && requiresBooted) return undefined
    const connection = await native.connection(current, emulator.adbPath, signal)
    if (!connection) return undefined
    if (emulator.address && !sameAdbEndpoint(emulator.address, connection.address)) throw new Error('模拟器报告的 ADB 地址与配置不一致')
    options.claimAdb?.(connection.address, connection.adbServerPort)
    const android = new Android(connection, runtime)
    await android.connect(signal)
    return await android.status(signal) === 'ready' ? connection : undefined
  }, signal, runtime)
}

async function starwardWindow(script: Script, game: GameProfile | undefined) {
  if (game?.kind !== 'starward') return false
  if (game.waitForWindow || game.windowExecutable || explicit(script, 'windowHandle')) return true
  if (!['maafw', 'm9a', 'mss'].includes(script.adapter)) return false
  const projectPath = optionalText(script.projectPath || record(script.adapterConfig).projectPath)
  if (!projectPath) return false
  const { loadProject, supportsController } = await import('./maa/project.ts')
  const project = await loadProject(projectPath)
  const name = optionalText(record(script.accountConfig).controller || script.controller || record(script.adapterConfig).controller)
  const controller = name ? project.controllers.find(item => item.name === name)
    : project.controllers.find(item => supportsController(item.type))
  return controller?.type.toLowerCase() === 'win32'
}

function androidPackage(value: unknown) {
  const name = optionalText(value)
  if (value == null || typeof value === 'string' && !name) return undefined
  if (!/^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+$/.test(name)) throw new Error('请输入有效的安卓应用包名')
  return name
}

function androidActivity(value: unknown) {
  const name = optionalText(value)
  if (name && !/^\.?[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*$/.test(name)) throw new Error('请输入有效的安卓启动活动名称')
  return name
}

export class Emulators {
  private readonly store: Store
  private readonly runtime: TargetHost
  private discoveries = new Map<string, { row: DiscoveredEmulator; expires: number }>()
  private readonly maintenance = new Set<string>()
  private readonly available: Set<string>
  private readonly drivers = new Map<ManagerKind, NativeEmulatorDriver>()
  private mumu?: MumuDriver

  constructor(store: Store, runtime: TargetHost = host, optionalManagers = true) {
    this.store = store
    this.runtime = runtime
    this.available = new Set(optionalManagers ? ['ldplayer', 'modavd'] : [])
  }
  get(id: string) { return this.store.get<EmulatorProfile>('emulators', id) }
  list() { return this.store.list<EmulatorProfile>('emulators') }
  managedBusy(profile: EmulatorProfile) { return this.maintenance.has(emulatorKey({ ...profile, instanceIndex: undefined })) }
  supports(kind: string) { return kind === 'mumu' ? !!this.mumu : !nativeManagerKind(kind) || this.drivers.has(kind) || this.available.has(kind) }
  register(kind: string) {
    this.available.add(kind)
    return () => { this.available.delete(kind) }
  }
  registerNative(kind: ManagerKind, driver: NativeEmulatorDriver) {
    if (this.drivers.has(kind)) throw new Error(`模拟器驱动已注册: ${kind}`)
    this.drivers.set(kind, driver)
    return () => { if (this.drivers.get(kind) === driver) this.drivers.delete(kind) }
  }
  requiresBooted(kind: ManagerKind) {
    return this.drivers.get(kind)?.requiresBooted ?? (kind === 'ldplayer')
  }
  resolveCommand(kind: ManagerKind, value: string | undefined) {
    return this.drivers.get(kind)?.command(value) ?? managerCommand(kind, value)
  }
  label(kind: string | undefined) {
    if (kind === 'mumu') return this.mumu?.label ?? 'MuMu 多开器'
    if (nativeManagerKind(kind)) return this.drivers.get(kind)?.label ?? (kind === 'ldplayer' ? '雷电模拟器' : 'ModAVD')
    return '通用模拟器'
  }
  registerMumu(driver: MumuDriver) {
    if (this.mumu) throw new Error('MuMu 多开器已注册')
    this.mumu = driver
    return () => { if (this.mumu === driver) this.mumu = undefined }
  }
  mumuDriver() {
    if (!this.mumu) throw new Error('请在插件市场安装并启用 emulator-mumu')
    return this.mumu
  }

  manager(kind: unknown, command: string | undefined, runtime = this.runtime) {
    if (!nativeManagerKind(kind)) throw new Error('请选择雷电或 ModAVD 管理配置')
    const executable = this.resolveCommand(kind, command)
    return this.drivers.get(kind)?.manager(executable, runtime) ?? new NativeEmulator(kind, executable, runtime)
  }

  async discovery() {
    const result = await discoverEmulators(this.runtime, async (kind, command, signal) => {
      if (!this.supports(kind)) return null
      const instances = kind === 'mumu' ? await this.mumuDriver().list(this.runtime, command, signal) : await this.manager(kind, command).list(signal)
      return instances.map(row => ({
        instanceIndex: Number(row.index), name: row.name, address: row.address,
        status: row.running ? '在线' : '已关机', version: row.version,
      }))
    }, AbortSignal.timeout(14000), {
      mumu: this.mumu?.discovery, ldplayer: this.drivers.get('ldplayer')?.discovery, modavd: this.drivers.get('modavd')?.discovery,
    })
    const now = Date.now()
    for (const [id, entry] of this.discoveries) if (entry.expires <= now) this.discoveries.delete(id)
    const identities = new Set(this.list().map(emulatorKey))
    for (const row of result.rows) this.discoveries.set(row.id, { row, expires: now + 120000 })
    return { ...result, rows: result.rows.map(row => ({ ...row, imported: identities.has(emulatorKey(row)), available: this.supports(row.kind) })) }
  }

  importDiscovered(ids: unknown) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(id => typeof id !== 'string')) throw new Error('请选择要导入的发现结果')
    const now = Date.now()
    const selected = [...new Set<string>(ids)].map(id => {
      const entry = this.discoveries.get(id)
      if (!entry || entry.expires <= now) throw new Error('发现结果已过期，请重新扫描')
      return entry.row
    })
    return this.store.transaction(() => {
      const identities = new Set(this.list().map(emulatorKey))
      let count = 0
      for (const row of selected) {
        if (!this.supports(row.kind)) throw new Error(`请在插件市场安装并启用 emulator-${row.kind}`)
        const identity = emulatorKey(row)
        if (identities.has(identity)) continue
        this.store.put<EmulatorProfile>('emulators', { id: randomUUID(), kind: row.kind, name: row.name, enabled: true,
          address: row.kind === 'adb' ? row.address : undefined, command: row.command, instanceIndex: row.instanceIndex, timeoutSeconds: 90 })
        identities.add(identity)
        count++
      }
      return { count }
    })
  }

  async operate(input: Input, runner?: Runner) {
    const profile = this.get(optionalText(input.emulatorId))
    if (!profile) throw new Error('模拟器配置不存在')
    const index = instanceIndex(input.index ?? profile.instanceIndex)
    const action = optionalText(input.operation)
    const signal = AbortSignal.timeout(action === 'create' ? 1230000 : 125000)
    if (profile.kind && !this.supports(profile.kind)) throw new Error(`请启用 emulator-${profile.kind}`)
    const native = nativeManagerKind(profile.kind) ? this.manager(profile.kind, profile.command) : undefined
    if (action === 'inspect') {
      if (native) return native.list(AbortSignal.timeout(8000))
      if (profile.kind === 'mumu') return this.instances(profile.id)
      return { address: profile.address }
    }
    if (action === 'check' || action === 'components') return native?.operation(action, index, input, signal)
    if (runner?.busy() || this.managedBusy(profile)) throw new Error('任务运行或模拟器维护期间不能修改实例')
    if (!native) throw new Error('此操作支持雷电或 ModAVD')
    if (!index && ['start', 'stop'].includes(action)) throw new Error('请选择实例')
    const key = emulatorKey({ ...profile, instanceIndex: undefined })
    this.maintenance.add(key)
    try {
      if (action === 'start') return await native.start(index!, input.window === true, profile.timeoutSeconds, signal)
      if (action === 'stop') return await native.stop(index!, signal)
      if (action === 'set' && Array.isArray(input.indices)) {
        if (!input.indices.length || input.indices.length > 32) throw new Error('请选择 1 至 32 个要设置的实例')
        const indices = [...new Set(input.indices.map(value => instanceIndex(value)))]
        if (indices.some(value => value === undefined)) throw new Error('存在无效的模拟器实例编号')
        const result = []
        for (const number of indices as string[]) {
          try {
            await native.operation('set', number, input, signal)
            result.push({ index: number, status: '已保存' })
          } catch (error) {
            result.push({ index: number, status: '失败', error: error instanceof Error ? error.message : String(error) })
          }
        }
        return result
      }
      if (action === 'delete' && index !== undefined) {
        const profiles = new Map(this.list().filter(item => emulatorKey({ ...item, instanceIndex: undefined }) === key).map(item => [item.id, item]))
        const references = [...this.store.list<Script>('scripts'), ...this.store.list<Script>('accounts')]
        if ([...profiles.values()].some(item => item.instanceIndex === Number(index)) || references.some(row =>
          row.emulatorId && selectedMumuInstance(row, profiles.get(row.emulatorId)) === index)) {
          throw new Error('此模拟器实例被 Cordis 配置、托管或账号引用，请先解除绑定')
        }
      }
      return await native.operation(action, index, input, signal)
    } finally { this.maintenance.delete(key) }
  }

  async screenshot(input: Input) {
    const profile = this.get(optionalText(input.emulatorId))
    if (!profile?.kind || !nativeManagerKind(profile.kind) || !this.supports(profile.kind) || this.managedBusy(profile)) {
      throw new Error('当前模拟器不可截图')
    }
    const index = instanceIndex(input.index ?? profile.instanceIndex)
    if (index === undefined) throw new Error('请选择模拟器实例')
    const signal = AbortSignal.timeout(12000)
    const manager = this.manager(profile.kind, profile.command)
    const state = await manager.status(index, signal)
    const connection = state.running && await manager.connection(state, profile.adbPath, signal)
    if (!connection) throw new Error('模拟器尚未上线，请先启动并确认 ADB 已就绪')
    const android = new Android(connection, this.runtime)
    await android.connect(signal)
    if (await android.status(signal) !== 'ready') throw new Error('安卓尚未就绪')
    const env = { ...process.env, ...adbEnvironment(connection.adbServerPort) }
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      execFile(connection.adbPath, ['-s', connection.address, 'exec-out', 'screencap', '-p'],
        { env, signal, windowsHide: true, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 }, (error, output) => {
          if (error) reject(new Error('读取安卓截图失败'))
          else resolve(output)
        })
    })
    if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error('ADB 未返回有效 PNG 截图')
    return { png: `data:image/png;base64,${bytes.toString('base64')}` }
  }

  async instances(id: string) {
    const emulator = this.get(id)
    if (!emulator || !managedEmulator(emulator.kind)) return null
    if (emulator.kind && !this.supports(emulator.kind)) throw new Error(`请启用 emulator-${emulator.kind}`)
    const signal = AbortSignal.timeout(8000)
    const rows = emulator.kind === 'mumu' ? await this.mumuDriver().list(this.runtime, emulator.command, signal)
      : await this.manager(emulator.kind, emulator.command).list(signal)
    return rows.map(row => {
      const value = mumuIndex(row.index)!
      const name = optionalText(row.name)
      return { value, label: name ? `${name}（实例 ${value}）` : `实例 ${value}` }
    }).sort((a, b) => Number(a.value) - Number(b.value))
  }
}

export class Games {
  private readonly store: Store
  private readonly emulators: Emulators
  private readonly runtime: TargetHost
  private readonly files?: MasFiles

  constructor(store: Store, emulators = new Emulators(store), runtime = host, files?: MasFiles) {
    this.store = store
    this.emulators = emulators
    this.runtime = runtime
    this.files = files
  }

  get(id: string) { return this.store.get<GameProfile>('games', id) }
  list() { return this.store.list<GameProfile>('games') }

  private async workingDirectory(plugin: 'games' | 'emulators', profile: Profile) {
    if (profile.cwd || !this.files) return profile.cwd
    return this.files.forPlugin(plugin).data('profiles', createHash('sha256').update(profile.id).digest('hex'))
  }

  private selection(script: Script) {
    const emulatorId = optionalText(script.emulatorId)
    const gameId = optionalText(script.gameId)
    const emulatorSnapshot = record(script.emulator)
    const gameSnapshot = record(script.game)
    const emulator = !emulatorId ? undefined : emulatorSnapshot.id === emulatorId ? emulatorSnapshot as EmulatorProfile : this.emulators.get(emulatorId)
    const game = !gameId ? undefined : gameSnapshot.id === gameId ? gameSnapshot as GameProfile : this.get(gameId)
    return { emulatorId, gameId, emulator, game }
  }

  resourceKeys(script: Script): string[] {
    const { emulatorId, gameId, emulator, game } = this.selection(script)
    if (!emulatorId && !gameId) return []
    const address = connection(script, emulator, game).address
    const managed = managedEmulator(emulator?.kind)
    const instance = selectedMumuInstance(script, emulator)
    const desktop = game?.kind === 'desktop' ? game.command : game?.kind === 'starward'
      ? game.windowExecutable || (game.installPath && starwardExecutable(game.gameBiz, game.installPath)) : undefined
    return [!managed && emulatorId && `target:emulator:${emulatorId}`, gameId && !(managed && game?.kind === 'adb') && `target:game:${gameId}`,
      instance !== undefined && emulator?.command && `target:${emulatorKey({ ...emulator, instanceIndex: Number(instance) })}`,
      address && `adb:${address.toLowerCase()}`, desktop && `target:desktop:${executablePath(desktop)}`,
      game?.kind === 'starward' && game.gameBiz && `target:starward:${game.gameBiz}`]
      .filter((key): key is string => Boolean(key))
  }

  async prepare(script: Script, options: TargetRunOptions): Promise<{ script: Script; close: Cleanup }> {
    const { emulatorId, gameId, emulator, game } = this.selection(script)
    const target = connection(script, emulator, game)
    const runtime = this.runtime
    const undo: Cleanup[] = []
    let reachedGame = false
    let release: Promise<void> | undefined
    const close = () => release ??= (async () => {
      const errors: unknown[] = []
      for (const cleanup of undo.reverse()) {
        try { await cleanup() } catch (error) { errors.push(error) }
      }
      if (errors.length) throw new Error(errors.map(error => error instanceof Error ? error.message : String(error)).join('；'))
    })()
    async function stage<T>(name: Stage, id: string, seconds: number, operation: (signal: AbortSignal) => Promise<T>, delegated?: string) {
      if (!id) {
        const skipped = ['general', 'node-module', 'workflow', 'flow', 'flow-step'].includes(script.adapter)
        options.report?.(name, skipped ? 'skipped' : 'delegated', skipped ? '未选择托管目标' : '沿用执行器原有的设备或游戏管理方式')
        return undefined
      }
      options.report?.(name, 'started')
      const label = name === 'emulator' ? '模拟器' : '游戏'
      const targetName = (name === 'emulator' ? emulator?.name : game?.name) ?? id
      const signal = timed(options.signal, seconds)
      try {
        signal.throwIfAborted()
        const result = await operation(signal)
        signal.throwIfAborted()
        if (!delegated) options.log(`${label}已就绪 · ${targetName}`)
        options.report?.(name, delegated ? 'delegated' : 'completed', delegated)
        return result
      } catch (error) {
        const cause = options.signal.aborted ? options.signal.reason : signal.aborted ? new Error(`${label}就绪超时`) : error
        const message = cause instanceof Error ? cause.message : String(cause)
        options.log(`${label}${options.signal.aborted ? '已取消' : '准备失败'} · ${targetName}：${message}`)
        options.report?.(name, options.signal.aborted ? 'cancelled' : 'failed', message)
        throw cause
      }
    }
    try {
      const scriptLaunchesAndroidGame = game?.kind === 'adb' && !optionalText(game.packageName)
      const useAdb = Boolean(emulatorId || game?.kind === 'adb' && (!scriptLaunchesAndroidGame || target.address || game.adbPath))
      await stage('emulator', emulatorId, emulator?.timeoutSeconds ?? 90, async signal => {
        if (!emulator || emulator.enabled === false) throw new Error('所选模拟器不存在或已停用')
        if (emulator.kind && !this.emulators.supports(emulator.kind)) throw new Error(`请启用 emulator-${emulator.kind}`)
        if (this.emulators.managedBusy(emulator)) throw new Error('所选模拟器正在进行实例维护')
        selectedScript(script, target, true)
        if (emulator.kind === 'mumu') {
          const instance = selectedMumuInstance(script, emulator)
          if (instance === undefined) throw new Error('请在托管配置中选择 MuMu 实例')
          if (typeof this.emulators.mumuDriver !== 'function') throw new Error('请先升级通用模拟器插件')
          Object.assign(target, await this.emulators.mumuDriver().prepare(emulator, instance, runtime, signal, undo, options,
            async (connection, request) => {
              const android = new Android(connection, runtime)
              await android.connect(request)
              return await android.status(request) === 'ready'
            }))
          return
        }
        if (nativeManagerKind(emulator.kind)) {
          const instance = selectedMumuInstance(script, emulator)
          if (instance === undefined) throw new Error('请在托管配置中选择模拟器实例')
          const manager = this.emulators.manager(emulator.kind, emulator.command, runtime)
          Object.assign(target, await prepareNativeEmulator(emulator, manager, this.emulators.requiresBooted(emulator.kind), instance, runtime, signal, undo, options))
          return
        }
        const android = new Android(target, runtime)
        await android.connect(signal)
        const initial = await android.status(signal)
        let process: Process | undefined
        if (initial === 'absent' && android.address === emulator.address && emulator.command) {
          process = await runtime.start(emulator.command, emulator.args ?? [], await this.workingDirectory('emulators', emulator), signal)
          undo.push(process.close)
          options.log(`已启动模拟器 ${emulator.name}`)
        } else if (initial !== 'absent') options.log(`正在使用现有模拟器 ${emulator.name}`)
        else throw new Error('ADB 目标当前不在线，请启动设备或为此地址配置模拟器前台程序')
        if (initial !== 'ready') await waitReady(async () => {
          await android.connect(signal)
          return await android.status(signal) === 'ready' ? true : undefined
        }, signal, runtime, process)
      })
      reachedGame = true
      const waitStarward = await starwardWindow(script, game)
      const window = await stage('game', gameId, game?.timeoutSeconds ?? 90, async signal => {
        if (!game || game.enabled === false) throw new Error('所选游戏不存在或已停用')
        if (game.kind === 'starward') {
          if (runtime.platform !== 'win32' || !runtime.openStarward) throw new Error('Starward 游戏启动仅适用于 Windows')
          const executable = game.windowExecutable || (game.installPath && starwardExecutable(game.gameBiz, game.installPath))
          if (waitStarward && !executable) throw new Error('请在 Starward 游戏配置中选择用于识别窗口的游戏可执行文件')
          await runtime.openStarward(starwardLaunchUri(game.gameBiz, game.installPath), signal)
          options.log(`已请求 Starward 启动游戏 · ${game.name}`)
          if (waitStarward && executable) return waitReady(async () => {
            const windows = (await runtime.desktop(executable, signal)).filter(item => item.windowHandle)
            const handle = Number(explicit(script, 'windowHandle'))
            if (handle) return windows.find(item => item.windowHandle === handle)?.windowHandle
            if (windows.length > 1) throw new Error('找到多个同路径的 Starward 游戏窗口，无法确定要使用的窗口')
            return windows[0]?.windowHandle
          }, signal, runtime)
          return undefined
        }
        if (game.kind === 'adb') {
          const pkg = androidPackage(game.packageName)
          if (!pkg && !target.address) return undefined
          const activity = pkg ? androidActivity(game.activity) : undefined
          selectedScript(script, target, true)
          const android = new Android(target, runtime)
          if (!emulatorId) {
            await android.connect(signal)
            if (await android.status(signal) !== 'ready') throw new Error('游戏的 ADB 设备尚未就绪')
          }
          if (!pkg) return undefined
          if ((await android.pids(pkg, signal)).length) {
            options.log(`正在使用现有游戏 ${game.name}`)
            return undefined
          }
          const user = await android.currentUser(signal)
          const launchUser = user ?? 'current'
          const component = `${pkg}/${activity || await android.launcherActivity(pkg, launchUser, signal)}`
          signal.throwIfAborted()
          // Acknowledge the launch separately from process readiness, which can take longer on a cold boot.
          const launch = await android.run(['shell', 'am', 'start', '--user', launchUser,
            ...(activity ? [] : launcherIntent), '-n', component], AbortSignal.timeout(8000))
          const output = `${launch.stdout}\n${launch.stderr ?? ''}`
          const diagnostic = /^[ \t]*(?:error\b|exception\b|security exception\b|adb:)[^\r\n]*/im.exec(output)?.[0]
          if (launch.code || diagnostic || !/^Starting: Intent\b/im.test(output)) {
            throw new Error(diagnostic ? `安卓游戏启动失败：${diagnostic.trim().slice(0, 240)}` : `安卓游戏启动失败，请核对启动活动 ${component}`)
          }
          const borrowed = /Activity not started/i.test(output)
          options.log(`${borrowed ? '正在使用现有游戏' : '已请求启动游戏'} ${game.name}`)
          let ownedIdentity = ''
          if (!borrowed) undo.push(async () => {
            if (!user || !ownedIdentity) return
            const cleanup = AbortSignal.timeout(8000)
            const pids = await android.pids(pkg, cleanup)
            if (await android.identity(pids, cleanup) !== ownedIdentity) return
            const result = await android.run(['shell', 'am', 'force-stop', '--user', user, pkg], cleanup)
            if (result.code) throw new Error('无法停止本轮启动的安卓游戏')
          })
          const immediate = borrowed ? [] : await android.pids(pkg, AbortSignal.timeout(4500))
          if (immediate.length) ownedIdentity = await android.identity(immediate, AbortSignal.timeout(4500))
          const pids = immediate.length ? immediate : await waitReady(async () => {
            const values = await android.pids(pkg, signal)
            return values.length ? values : undefined
          }, signal, runtime)
          if (!borrowed && !immediate.length) {
            ownedIdentity = await android.identity(pids, AbortSignal.timeout(5000))
          }
          if (!borrowed && (!user || !ownedIdentity)) options.log('设备未提供可核验的游戏进程或用户标识，收尾时将保留该进程')
          return undefined
        }
        if (!game.command || !isAbsolute(game.command)) throw new Error('请为桌面游戏选择绝对可执行文件路径')
        if (!['win32', 'linux'].includes(runtime.platform)) throw new Error('当前主机不支持受管桌面游戏')
        if (game.waitForWindow && runtime.platform !== 'win32') throw new Error('窗口就绪检查仅适用于 Windows')
        const available = await runtime.desktop(game.command, signal)
        const visible = available.filter(item => item.windowHandle)
        if (visible.length > 1 || visible.length === 0 && available.length > 1) throw new Error('找到多个同路径的游戏进程，无法确定要借用的实例')
        const existing = visible[0] ?? available[0]
        if (existing) {
          options.log(`正在使用现有游戏 ${game.name}`)
          if (!game.waitForWindow || existing.windowHandle) return existing.windowHandle
          return waitReady(async () => (await runtime.desktop(game.command!, signal)).find(item => item.pid === existing.pid)?.windowHandle || undefined, signal, runtime)
        }
        const process = await runtime.start(game.command, game.args ?? [], await this.workingDirectory('games', game), signal)
        undo.push(process.close)
        options.log(`已启动桌面游戏 ${game.name}`)
        if (game.waitForWindow) return waitReady(async () => (await runtime.desktop(game.command!, signal)).find(item => item.pid === process.pid)?.windowHandle || undefined, signal, runtime, process)
        await runtime.pause(300, signal)
        if (process.exited()) throw new Error('桌面游戏启动程序提前退出，请配置可跟踪的前台程序')
        return undefined
      }, game?.kind === 'starward' && !waitStarward ? '已将启动请求交给 Starward' : scriptLaunchesAndroidGame ? '由脚本启动安卓游戏' : undefined)
      return { script: selectedScript(script, target, useAdb, window), close }
    } catch (error) {
      try { await close() } catch (cleanup) { options.log(`目标清理失败：${cleanup instanceof Error ? cleanup.message : String(cleanup)}`) }
      if (!reachedGame) options.report?.('game', 'skipped', '模拟器准备未完成')
      throw error
    }
  }
}

const makeField = (key: string, label: string, extra: Partial<Field> = {}): Field => ({ key, label, ...extra })
const adbOnly = { visibleWhen: { key: 'kind', equals: 'adb' } } as const
const mumuOnly = { visibleWhen: { key: 'kind', equals: 'mumu' } } as const
const desktopOnly = { visibleWhen: { key: 'kind', equals: 'desktop' } } as const
const starwardOnly = { visibleWhen: { key: 'kind', equals: 'starward' } } as const
const basics = [makeField('name', '配置名称', { required: true, maxLength: 100 })]
const connectionFields = [makeField('address', 'ADB 设备地址', {
  hint: '支持 ADB 参数的专项会继承此地址。使用上游设备配置的启动器需要选择同一设备。',
}), makeField('adbPath', 'ADB 可执行文件（可使用 PATH）', { kind: 'hostpath' })]
const programFields = [
  makeField('command', '前台可执行文件', { kind: 'hostpath', hint: '进程需要保持运行，供本轮确认和收尾。' }),
  makeField('args', '启动参数（JSON 数组）', { kind: 'textarea' }), makeField('cwd', '工作目录', { kind: 'hostpath', directory: true,
    hint: '留空时使用数据目录内该配置的专属目录。启动程序需要从指定位置读取相对路径时，请选择该位置。' }),
]
const timeout = makeField('timeoutSeconds', '就绪超时（秒）', { kind: 'number', min: 1, max: 300, step: 1, default: 90 })

function profile(input: Input, existing?: Profile): Profile {
  const name = optionalText(input.name)
  if (!name || name.length > 100) throw new Error('请输入 1 至 100 字符的配置名称')
  const seconds = Number(input.timeoutSeconds ?? 90)
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300) throw new Error('就绪超时必须介于 1 至 300 秒')
  const address = optionalText(input.address)
  const command = optionalText(input.command)
  const cwd = optionalText(input.cwd)
  if (command && !isAbsolute(command) || cwd && !isAbsolute(cwd)) throw new Error('请选择主机上的绝对可执行文件和工作目录')
  return { id: existing?.id ?? randomUUID(), name, enabled: existing?.enabled !== false, timeoutSeconds: seconds,
    address: address ? checkedAdb(address) : undefined, adbPath: optionalText(input.adbPath) || undefined,
    command: command || undefined, args: textList(input.args), cwd: cwd || undefined }
}

function profilePanel(ctx: Context, id: 'emulators' | 'games', fields: Field[] | ((current?: Profile) => Field[]),
  store: Store, save: (input: Input, current?: Profile) => Profile) {
  const ui = ctx.get('mas.ui') as UiRegistry
  const name = id === 'emulators' ? '模拟器' : '游戏'
  const defaultName = `新${name}配置`
  const chosen = (input: Input) => {
    const idValue = optionalText(input.id)
    const current = store.get<Profile>(id, idValue)
    if (!current) throw new Error(`${name}配置不存在`)
    return current
  }
  const rows = () => store.list<Profile>(id)
  const fieldsFor = (current?: Profile) => typeof fields === 'function' ? fields(current) : fields
  const components: Component[] = [
    { type: 'table', title: `${name}配置列表`, query: `${id}.list`, columns: [
      { key: 'name', label: '配置' }, { key: 'target', label: '目标' }, { key: 'enabled', label: '启用', toggle: `${id}.toggle` }, { key: 'id', label: '配置 ID' },
    ], rowActions: [{ href: `/${id}/{id}/edit`, label: '编辑' }, { id: `${id}.toggle`, label: '切换启用' }] },
    { type: 'form', title: `保存${name}配置`, action: `${id}.save`, fields: fieldsFor(), initial: { name: defaultName } },
    { type: 'form', title: `删除${name}配置`, action: `${id}.remove`, fields: [
      makeField('id', '配置 ID', { required: true }), makeField('confirmed', '确认删除', { kind: 'boolean' }),
    ] },
  ]
  ui.scope(ctx, {
    id, path: `/${id}`, view: `builtin:${id}`, title: `${name}管理`, icon: id,
    description: id === 'emulators' ? '管理 ADB 设备和模拟器的启动配置。' : '管理安卓应用和桌面游戏的启动配置。',
    links: [{ label: `新建${name}配置`, href: `/${id}/new`, primary: true }],
    components,
  }, {}, {}, { capability: 'workspace.manage' })
  const editorPath = new RegExp(`^/${id}/([^/]+)/edit$`)
  ui.pageRoutes(ctx, path => {
    if (path === `/${id}/new`) {
      const title = `新建${name}配置`
      return { id: `${id}-new`, path, parent: `/${id}`, nav: false, title, icon: id,
        components: [{ type: 'form', title, action: `${id}.save`, fields: fieldsFor(), initial: { name: defaultName }, submitLabel: '保存配置', successHref: `/${id}` }] }
    }
    const match = editorPath.exec(path)
    if (!match) return undefined
    let profileId: string
    try { profileId = decodeURIComponent(match[1]) } catch { return undefined }
    const current = store.get<Profile>(id, profileId)
    if (!current) return undefined
    const editorFields = fieldsFor(current)
    const initial = Object.fromEntries(editorFields.filter(field => !managedEmulator(current.kind) || !['address', 'adbPath', 'command'].includes(field.key))
      .map(field => [field.key, field.key === 'args' ? JSON.stringify(current.args ?? []) : current[field.key] ?? field.default]))
    if (id === 'emulators' && current.kind == null) initial.kind = 'adb'
    if (current.kind === 'mumu') initial.managerCommand = current.command
    if (current.kind === 'ldplayer') initial.ldCommand = current.command
    if (current.kind === 'modavd') initial.modavdCommand = current.command
    const title = `编辑${name}配置`
    return {
      id: `${id}-edit`, path, parent: `/${id}`, nav: false, title, icon: id, description: current.name,
      components: [{ type: 'form', title, action: `${id}.save`, fields: editorFields, initial, fixed: { id: current.id },
        submitLabel: '保存配置', successHref: `/${id}` }],
    }
  }, { match: () => ({ capability: 'workspace.manage' }) })
  ui.panel(ctx, id, components, {
    [`${id}.list`]: () => rows().map(({ id, name, enabled, kind, address, packageName, command, gameBiz, instanceIndex }) => {
      const configuredAddress = managedEmulator(kind) ? undefined : address
      const emulators = ctx.get('mas.emulators') as Emulators | undefined
      const driverLabel = typeof kind === 'string' && managedEmulator(kind) ? emulators?.label(kind) : undefined
      return { id, name, enabled: enabled !== false, kind, driverLabel, managed: managedEmulator(kind),
        managesInstances: nativeManagerKind(kind) && !!emulators?.supports(kind), address: configuredAddress, packageName, command, gameBiz, instanceIndex,
        target: kind === 'starward' ? starwardGames.find(game => game.value === gameBiz)?.label ?? gameBiz : configuredAddress || packageName || command }
    }),
    [`${id}.options`]: () => rows().filter(row => row.enabled !== false).map(row => ({ label: row.name, value: row.id })),
  }, {
    [`${id}.save`]: input => {
      const current = optionalText(input.id) ? chosen(input) : undefined
      const updated = { ...current, ...save(input, current) }
      return store.transaction(() => {
        if (id === 'emulators' && current && managedEmulator(current.kind) && current.instanceIndex !== undefined && updated.kind === current.kind
          && updated.instanceIndex !== current.instanceIndex) {
          for (const script of store.list<Script>('scripts').filter(script => script.emulatorId === current.id && script.emulatorInstance === undefined)) {
            const instance = selectedMumuInstance(script, current)
            if (instance !== undefined) store.put('scripts', { ...script, emulatorInstance: instance })
          }
        }
        const result = store.put(id, updated)
        return { id: result.id, name: result.name }
      })
    },
    [`${id}.toggle`]: input => {
      const current = chosen(input)
      const { value } = input
      if (value !== undefined && typeof value !== 'boolean') throw new Error('启用状态必须为布尔值')
      return { enabled: store.put(id, { ...current, enabled: value ?? (current.enabled === false) }).enabled }
    },
    [`${id}.remove`]: input => {
      if (input.confirmed !== true) throw new Error(`请确认删除${name}配置`)
      const current = chosen(input)
      const key = id === 'emulators' ? 'emulatorId' : 'gameId'
      const runner = ctx.get('mas.runner') as Runner | undefined
      if (runner?.busy()) throw new Error('请在当前任务结束后删除设备配置')
      return store.transaction(() => {
        let detached = 0
        for (const collection of ['scripts', 'accounts']) {
          for (const row of store.list(collection)) {
            if (row[key] !== current.id) continue
            store.put(collection, { ...row, [key]: undefined, ...(key === 'emulatorId' ? { emulatorInstance: undefined } : {}) })
            detached++
          }
        }
        store.remove(id, current.id)
        return { detached }
      })
    },
  }, { capability: 'workspace.manage' })
}

export function targetFeatures(files?: MasFiles): Feature[] {
  return [
    { id: 'emulators', name: '通用模拟器', description: '通过 ADB 连接模拟器，支持以前台程序启动和注册多开器插件', required: true, component: {
      inject: ['mas.storage-core', 'mas.ui'], provide: ['mas.emulators'], apply(ctx: Context) {
        const store = ctx.get('mas.storage-core') as Store
        const emulators = new Emulators(store, host, false)
        ctx.provide('mas.emulators', emulators)
        const ui = ctx.get('mas.ui') as UiRegistry
        ui.scope(ctx, undefined, {
          'emulators.instances': input => emulators.instances(optionalText(input.emulatorId)),
          'emulators.discovery': () => emulators.discovery(),
          'emulators.screenshot': input => emulators.screenshot(input),
        }, {
          'emulators.import': input => emulators.importDiscovered(input.ids),
          'emulators.operate': input => emulators.operate(input, ctx.get('mas.runner') as Runner | undefined),
        }, { capability: 'workspace.manage' })
        const methods = [
          { label: 'MuMu 多开器', value: 'mumu' }, { label: '雷电模拟器', value: 'ldplayer' },
          { label: 'ModAVD', value: 'modavd' }, { label: '通用模拟器（ADB / 原始）', value: 'adb' },
        ]
        profilePanel(ctx, 'emulators', current => [...basics, makeField('kind', '管理方式', {
          kind: 'select', required: true, default: emulators.supports('mumu') ? 'mumu' : 'adb',
          options: methods.filter(({ value }) => emulators.supports(value) || current?.kind === value),
        }), { ...connectionFields[0], ...adbOnly, required: true }, { ...connectionFields[1], ...adbOnly },
        makeField('managerCommand', 'MuMuManager.exe', { ...mumuOnly, kind: 'hostpath', required: true, hint: '选择 MuMu 多开器程序，具体实例在托管配置中选择。' }),
        makeField('ldCommand', '雷电多开命令行', { visibleWhen: { key: 'kind', equals: 'ldplayer' }, kind: 'hostpath', required: true, hint: '选择安装目录的 ldconsole.exe 或 dnconsole.exe。' }),
        makeField('modavdCommand', 'ModAVD 命令行', { visibleWhen: { key: 'kind', equals: 'modavd' }, kind: 'hostpath', required: true, hint: '选择整包 tools 目录的 modavd.exe。' }),
        makeField('window', '以窗口模式启动', { visibleWhen: { key: 'kind', equals: 'modavd' }, kind: 'boolean', default: false }),
        makeField('command', '启动程序', { ...adbOnly, kind: 'hostpath', hint: '可选择保持运行的前台程序。' }),
        ...programFields.slice(1).map(field => ({ ...field, ...adbOnly })), timeout], store, (input, current) => {
          const kind = input.kind ?? current?.kind ?? 'adb'
          const command = kind === 'ldplayer' ? input.ldCommand : kind === 'modavd' ? input.modavdCommand : input.managerCommand
          const config = profile(managedEmulator(kind)
            ? { name: input.name, command: command ?? input.command, timeoutSeconds: input.timeoutSeconds } : input, current)
          if (kind === 'mumu') {
            if (process.platform !== 'win32') throw new Error('MuMu 模拟器管理仅适用于 Windows')
            const executable = emulators.mumuDriver().command(config.command)
            const previous = current?.kind === kind && current.command === executable ? current : undefined
            return { ...config, kind, command: executable, address: previous?.address, adbPath: previous?.adbPath,
              instanceIndex: previous?.instanceIndex }
          }
          if (nativeManagerKind(kind)) {
            if (process.platform !== 'win32') throw new Error('此模拟器管理方式仅适用于 Windows')
            if (!emulators.supports(kind)) throw new Error(`请在插件市场安装并启用 emulator-${kind}`)
            return { ...config, kind, command: emulators.resolveCommand(kind, config.command), window: kind === 'modavd' && input.window === true,
              instanceIndex: current?.kind === kind && current.command === config.command ? current.instanceIndex : undefined }
          }
          if (kind !== 'adb') throw new Error('请选择模拟器管理方式')
          if (!config.address) throw new Error('请输入模拟器的唯一 ADB 地址')
          return { ...config, kind, instanceIndex: undefined }
        })
      },
    } },
    { id: 'games', name: '游戏管理', description: '配置安卓和桌面游戏及运行前后的生命周期', required: true, component: {
      inject: ['mas.storage-core', 'mas.ui', 'mas.emulators'], provide: ['mas.games'], apply(ctx: Context) {
        const store = ctx.get('mas.storage-core') as Store
        ctx.provide('mas.games', new Games(store, ctx.get('mas.emulators') as Emulators, host, files))
        profilePanel(ctx, 'games', [...basics, makeField('kind', '平台', { kind: 'select', default: 'adb', options: [
          { label: '安卓（ADB）', value: 'adb' }, { label: '桌面（Windows / Linux）', value: 'desktop' }, { label: 'Starward（米家启动器）', value: 'starward' },
        ] }), ...connectionFields.map(field => ({ ...field, ...adbOnly })),
        makeField('packageName', '安卓应用包名', { ...adbOnly, hint: '留空时由脚本启动游戏。' }),
        makeField('activity', '安卓启动活动（可选）', { ...adbOnly, hint: '填写应用包名后生效。' }),
        ...programFields.map(field => ({ ...field, ...desktopOnly, required: field.key === 'command' })),
        makeField('waitForWindow', '等待 Windows 主窗口', { ...desktopOnly, kind: 'boolean' }),
        makeField('gameBiz', '游戏及区服', { ...starwardOnly, kind: 'select', required: true, options: starwardGames,
          hint: '在 Starward 的设置中启用 URL 协议。' }),
        makeField('installPath', '游戏安装目录（可选）', { ...starwardOnly, kind: 'hostpath', directory: true,
          hint: '选择游戏可执行文件所在的目录。留空使用 Starward 的配置。' }),
        makeField('windowExecutable', '游戏可执行文件（可选）', { ...starwardOnly, kind: 'hostpath',
          hint: '选择后等待此程序的主窗口。使用 Win32 控制器时也可通过安装目录识别。' }), timeout], store, (input, current) => {
          if (input.kind === 'starward') {
            if (process.platform !== 'win32') throw new Error('Starward 游戏启动仅适用于 Windows')
            const config = profile({ name: input.name, timeoutSeconds: input.timeoutSeconds }, current)
            const windowExecutable = optionalText(input.windowExecutable) || undefined
            if (windowExecutable && (!isAbsolute(windowExecutable) || !/\.exe$/iu.test(windowExecutable))) {
              throw new Error('请选择 Windows 游戏可执行文件的绝对路径')
            }
            return { ...config, kind: 'starward', ...starwardSettings(input.gameBiz, input.installPath),
              packageName: undefined, activity: undefined, waitForWindow: undefined, windowExecutable }
          }
          const config = { ...profile(input, current), gameBiz: undefined, installPath: undefined, windowExecutable: undefined }
          if (input.kind === 'desktop') {
            if (!config.command) throw new Error('请选择桌面游戏的前台可执行文件')
            return { ...config, kind: 'desktop', packageName: undefined, activity: undefined, waitForWindow: input.waitForWindow === true }
          }
          if (input.kind !== 'adb') throw new Error('请选择游戏平台')
          const packageName = androidPackage(input.packageName)
          return { ...config, kind: 'adb', packageName, activity: packageName ? androidActivity(input.activity) : undefined, waitForWindow: undefined }
        })
      },
    } },
  ]
}
