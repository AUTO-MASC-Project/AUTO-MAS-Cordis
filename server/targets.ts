import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { readdir, readlink } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Context } from 'cordis'
import { adapterTargets, optionalText, targetSupport, textList, type AdapterTargets, type TargetClose, type TargetKind } from './adapters.ts'
import { isTcp, sameAdbEndpoint, waitReady } from './emulator-connection.ts'
import { adbEnvironment, instanceIndex, managedEmulator, managerCommand, NativeEmulator, nativeManagerKind, type NativeInstance, type ManagerKind } from './emulator-managers.ts'
import { discoverEmulators, emulatorIdentity, type DiscoveredEmulator } from './emulator-discovery.ts'
import type { DatabaseMirror, MasDatabase, Row } from './database.ts'
import { stopProcess, type Runner, type Script } from './execution.ts'
import { database as getDatabase, type Feature } from './features.ts'
import type { MasFiles } from './files.ts'
import type { PreparedTargets, RunOutcome, RunTarget, TargetProcess, TargetRunOptions } from './run-lifecycle.ts'
import { starwardExecutable, starwardGames, starwardLaunchUri, starwardSettings } from './starward.ts'
import type { Component, Field, FieldOption, Input, UiRegistry } from './ui.ts'

type Program = { command?: string; args?: string[]; cwd?: string }
type Profile = Row & Program & { name: string; enabled: boolean; timeoutSeconds: number; address?: string; adbPath?: string }
export type EmulatorProfile = Profile & { kind?: 'adb' | 'mumu' | 'ldplayer' | 'modavd'; instanceIndex?: number; window?: boolean }
export type GamePlatform = 'android' | 'pc' | 'cloud'
export type GameProfile = Row & {
  name: string; enabled: boolean; timeoutSeconds: number
  platform: GamePlatform
  /** Seconds to wait after the game is ready (original WaitTime). Defaults to 0. */
  settleSeconds?: number
  // android
  packageName?: string; activity?: string; address?: string; adbPath?: string
  // pc
  launcher?: 'exe' | 'starward'
  /** exe: the program to start. When a launcher starts the game this is the launcher. */
  command?: string; args?: string[]; cwd?: string
  /** The game process when it differs from `command` (launcher, Starward). An absolute path, or only a file name matched by image name. */
  windowExecutable?: string
  waitForWindow?: boolean
  gameBiz?: string; installPath?: string
  // cloud
  /** Cloud game service, one of `cloudServices` or a registered CloudProvider. */
  service?: string
}

/** The run's resolved target, built by ScriptManager.prepareRun from the script's selection and the adapter's declaration. */
export type TargetPlan = {
  kind: TargetKind
  /** pc / cloud follow the declaration; emulator is always 'host' (the device); other is 'script'. */
  launch: 'host' | 'script'
  close: TargetClose
  emulator?: EmulatorProfile
  /** Instance number of a managed emulator. */
  instance?: string
  game?: GameProfile
}

/** Built-in service list, for display only. Launching is provided by plugins. */
export const cloudServices: readonly { value: string; label: string }[] = [
  { value: 'cloud-genshin', label: '云·原神' },
  { value: 'cloud-starrail', label: '云·星铁' },
  { value: 'cloud-zzz', label: '云·绝区零' },
]

export type CloudProvider = {
  service: string; label: string
  /** Starts or connects the cloud game, throwing on failure. Push cleanup steps into `undo`. */
  prepare(profile: GameProfile, options: TargetRunOptions, undo: (() => Promise<void>)[]): Promise<{ pid?: number; windowHandle?: number; session?: Record<string, unknown> }>
}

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
  /** Running processes of an executable: an absolute path, or a bare file name matched by image name. */
  desktop(executable: string, signal: AbortSignal): Promise<DesktopProcess[]>
  /** Ends a process and its children. Needed to close games the host did not start as a child. */
  terminate?(pid: number, signal: AbortSignal): Promise<void>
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

/** Whether a desktop executable is given only by file name, to be matched by image name. */
function bareName(executable: string) {
  return !isAbsolute(executable) && !/[\\/]/u.test(executable)
}

function desktopKey(executable: string) {
  return bareName(executable) ? executable.toLowerCase() : executablePath(executable)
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
  async terminate(pid, signal) {
    if (process.platform === 'win32') {
      const result = await exec('taskkill.exe', ['/PID', String(pid), '/T', '/F'], signal)
      // 128: the process has already exited.
      if (result.code && result.code !== 128) throw new Error(`无法结束游戏进程 ${pid}`)
      return
    }
    try { process.kill(pid, 'SIGTERM') } catch { /* already exited */ }
  },
  async desktop(executable, signal) {
    const byName = bareName(executable)
    const matches = (image: string) => byName ? basename(image).toLowerCase() === executable.toLowerCase() : executablePath(image) === executablePath(executable)
    if (process.platform === 'win32') {
      const expected = byName ? executable : executablePath(executable)
      const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
        '$ErrorActionPreference = "Stop"',
        '$wanted = $env:MAS_TARGET_IMAGE_NAME',
        '$rows = @(Get-Process | ForEach-Object { try { $image = $_.Path; if ($image) { $leaf = [IO.Path]::GetFileName($image); if ($leaf -ieq $wanted -or $leaf -match "~[0-9]+") { [pscustomobject]@{ pid = $_.Id; image = $image; windowHandle = [int64]$_.MainWindowHandle } } } } catch {} })',
        'ConvertTo-Json -InputObject $rows -Compress',
      ].join('\n')], signal, { ...process.env, MAS_TARGET_IMAGE_NAME: basename(expected) })
      if (result.code !== 0) throw new Error('无法检查 Windows 游戏进程')
      const rows = JSON.parse(result.stdout.replace(/^\uFEFF/, '')) as (DesktopProcess & { image: string })[]
      return rows.filter(item => Number.isSafeInteger(item.pid) && typeof item.image === 'string' && matches(item.image))
        .map(({ pid, windowHandle }) => ({ pid, windowHandle }))
    }
    if (process.platform !== 'linux') throw new Error('当前主机不支持桌面进程探测')
    const found: DesktopProcess[] = []
    const expected = executablePath(executable)
    for (const pid of await readdir('/proc')) {
      signal.throwIfAborted()
      if (!/^\d+$/.test(pid)) continue
      const path = await readlink(`/proc/${pid}/exe`).catch(() => undefined)
      if (path && (byName ? matches(path) : path === expected)) found.push({ pid: Number(pid) })
    }
    return found
  },
}

function checkedAdb(address: string) {
  if (!/^[\w.:\[\]-]{1,256}$/.test(address) || address.startsWith('-')) throw new Error('请输入有效的 ADB 设备序列号或地址')
  return address
}

function timed(signal: AbortSignal, seconds: number) {
  return AbortSignal.any([signal, AbortSignal.timeout((Number.isInteger(seconds) && seconds > 0 ? Math.min(seconds, 300) : 90) * 1000)])
}

function connection(emulator?: EmulatorProfile, game?: GameProfile): Connection & { managerAddress: boolean } {
  const android = game?.platform === 'android' ? game : undefined
  const managerAddress = managedEmulator(emulator?.kind)
  return { managerAddress, address: managerAddress ? undefined : optionalText(emulator?.address) || optionalText(android?.address) || undefined,
    adbPath: managerAddress ? 'adb' : optionalText(emulator?.adbPath) || optionalText(android?.adbPath) || 'adb' }
}

/** The game's own process on the desktop: `windowExecutable` when set, else the started program or Starward's game file. */
function gameExecutable(game: GameProfile) {
  if (game.platform !== 'pc') return undefined
  if (game.launcher === 'starward') return game.windowExecutable || (game.installPath ? starwardExecutable(game.gameBiz, game.installPath) : undefined)
  return game.windowExecutable || game.command
}

function planOf(script: Script): TargetPlan {
  const plan = script.target
  return plan && typeof plan === 'object' && typeof plan.kind === 'string' ? plan : { kind: 'other', launch: 'script', close: 'started' }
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

export function selectedMumuInstance(script: { emulatorInstance?: unknown; legacy?: unknown }, emulator?: Partial<EmulatorProfile>) {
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
  private readonly database: MasDatabase
  private readonly profiles: DatabaseMirror<'emulators'>
  private readonly runtime: TargetHost
  private discoveries = new Map<string, { row: DiscoveredEmulator; expires: number }>()
  private readonly maintenance = new Set<string>()
  private readonly available: Set<string>
  private readonly drivers = new Map<ManagerKind, NativeEmulatorDriver>()
  private mumu?: MumuDriver

  /** Loads the emulator profiles for synchronous reads. Call `dispose` when done. */
  static async open(database: MasDatabase, runtime: TargetHost = host, optionalManagers = true) {
    return new Emulators(database, await database.mirror('emulators'), runtime, optionalManagers)
  }

  /** Prefer `Emulators.open`. Takes ownership of `profiles`. */
  constructor(database: MasDatabase, profiles: DatabaseMirror<'emulators'>, runtime: TargetHost = host, optionalManagers = true) {
    this.database = database
    this.profiles = profiles
    this.runtime = runtime
    this.available = new Set(optionalManagers ? ['ldplayer', 'modavd'] : [])
  }
  get(id: string) { return this.profiles.get(id) }
  list() { return this.profiles.list() }
  dispose() { this.profiles.dispose() }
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

  async importDiscovered(ids: unknown) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(id => typeof id !== 'string')) throw new Error('请选择要导入的发现结果')
    const now = Date.now()
    const selected = [...new Set<string>(ids)].map(id => {
      const entry = this.discoveries.get(id)
      if (!entry || entry.expires <= now) throw new Error('发现结果已过期，请重新扫描')
      return entry.row
    })
    return this.database.transaction(async tx => {
      const identities = new Set((await tx.list('emulators')).map(emulatorKey))
      let count = 0
      for (const row of selected) {
        if (!this.supports(row.kind)) throw new Error(`请在插件市场安装并启用 emulator-${row.kind}`)
        const identity = emulatorKey(row)
        if (identities.has(identity)) continue
        await tx.put('emulators', { id: randomUUID(), kind: row.kind, name: row.name, enabled: true,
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
        const ids = [...profiles.keys()]
        const references = (await Promise.all([this.database.list('scripts', { where: { emulatorId: { in: ids } } }),
          this.database.list('accounts', { where: { emulatorId: { in: ids } } })])).flat()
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

/** The running game process to borrow: the only one, or the only one with a window. Anything else is ambiguous. */
function borrowable<T extends { windowHandle?: number }>(rows: T[]): T | undefined {
  const visible = rows.filter(row => row.windowHandle)
  if (visible.length > 1 || !visible.length && rows.length > 1) throw new Error('找到多个同名的游戏进程，无法确定要借用的实例')
  return visible[0] ?? rows[0]
}

/** The adapter's exit grace for this run in whole seconds, clamped to 0..3600. */
function exitGrace(targets: AdapterTargets, script: Readonly<Script>) {
  const raw = typeof targets.exitGraceSeconds === 'function' ? targets.exitGraceSeconds(script) : targets.exitGraceSeconds
  const seconds = Math.round(Number(raw))
  return Number.isFinite(seconds) ? Math.min(Math.max(seconds, 0), 3600) : 0
}

export class Games {
  private readonly profiles: DatabaseMirror<'games'>
  private readonly emulators: Emulators
  private readonly runtime: TargetHost
  private readonly files?: MasFiles
  private readonly clouds = new Map<string, CloudProvider>()

  /** Loads the game profiles for synchronous reads. Call `dispose` when done. */
  static async open(database: MasDatabase, emulators: Emulators, runtime = host, files?: MasFiles) {
    return new Games(await database.mirror('games'), emulators, runtime, files)
  }

  /** Prefer `Games.open`. Takes ownership of `profiles`. */
  constructor(profiles: DatabaseMirror<'games'>, emulators: Emulators, runtime = host, files?: MasFiles) {
    this.profiles = profiles
    this.emulators = emulators
    this.runtime = runtime
    this.files = files
  }

  get(id: string) { return this.profiles.get(id) }
  list() { return this.profiles.list() }
  dispose() { this.profiles.dispose() }

  registerCloud(provider: CloudProvider) {
    if (this.clouds.has(provider.service)) throw new Error(`云游戏服务已注册: ${provider.service}`)
    this.clouds.set(provider.service, provider)
    return () => { if (this.clouds.get(provider.service) === provider) this.clouds.delete(provider.service) }
  }

  cloudProvider(service: string | undefined) { return service ? this.clouds.get(service) : undefined }

  /** Built-in cloud services together with those registered by plugins. */
  cloudOptions() {
    const options = new Map(cloudServices.map(item => [item.value, item.label]))
    for (const provider of this.clouds.values()) if (!options.has(provider.service)) options.set(provider.service, provider.label)
    return [...options].map(([value, label]) => ({ value, label }))
  }

  cloudLabel(service: string | undefined) {
    return this.cloudOptions().find(item => item.value === service)?.label ?? service ?? ''
  }

  private async workingDirectory(plugin: 'games' | 'emulators', profile: Pick<Profile, 'id' | 'cwd'>) {
    if (profile.cwd || !this.files) return profile.cwd
    return this.files.forPlugin(plugin).data('profiles', createHash('sha256').update(profile.id).digest('hex'))
  }

  resourceKeys(script: Script): string[] {
    const plan = planOf(script)
    if (plan.kind === 'other') return []
    const { emulator, game } = plan
    const managed = managedEmulator(emulator?.kind)
    const android = game?.platform === 'android' ? game : undefined
    const address = connection(emulator, game).address
    const desktop = game?.platform === 'pc' ? [game.launcher === 'starward' ? undefined : game.command, gameExecutable(game)] : []
    const keys = [emulator && !managed && `target:emulator:${emulator.id}`, game && !(managed && android) && `target:game:${game.id}`,
      managed && plan.instance !== undefined && emulator?.command && `target:${emulatorKey({ ...emulator, instanceIndex: Number(plan.instance) })}`,
      address && `adb:${address.toLowerCase()}`, ...desktop.map(executable => executable && `target:desktop:${desktopKey(executable)}`),
      game?.platform === 'pc' && game.launcher === 'starward' && game.gameBiz && `target:starward:${game.gameBiz}`,
      game?.platform === 'cloud' && game.service && `target:cloud:${game.service}`]
    return [...new Set(keys.filter((key): key is string => Boolean(key)))]
  }

  async prepare(script: Script, options: TargetRunOptions, declaration?: AdapterTargets): Promise<PreparedTargets> {
    const targets = declaration ?? adapterTargets(undefined)
    const plan = planOf(script)
    const emulator = plan.kind === 'emulator' ? plan.emulator : undefined
    const game = plan.kind === 'other' ? undefined : plan.game
    const target = connection(emulator, game)
    const runtime = this.runtime
    // Emulator, Android app and cloud provider cleanup, unwound in reverse.
    const undo: Cleanup[] = []
    // Desktop game state for the close policy.
    const desktop = { executable: game ? gameExecutable(game) : undefined, launched: [] as Process[], owned: new Set<number>(), borrowed: undefined as number | undefined,
      /** Processes of the game that ran before this run, when only new ones count as started (script or Starward launch). */
      before: undefined as Set<number> | undefined, settled: false }
    const cloudUndo: Cleanup[] = []
    let reachedGame = false
    let release: Promise<void> | undefined
    const failures = async (steps: Cleanup[]) => {
      const errors: unknown[] = []
      for (const step of steps) {
        try { await step() } catch (error) { errors.push(error) }
      }
      return errors
    }
    const closeGame = async (outcome: RunOutcome) => {
      if (!game || game.platform === 'android' || !reachedGame) return []
      if (game.platform === 'cloud') return plan.close === 'never' ? [] : failures(cloudUndo.splice(0).reverse())
      if (plan.close === 'never') return []
      const executable = desktop.executable
      const grace = outcome === 'success' && executable ? exitGrace(targets, script) : 0
      const signal = AbortSignal.timeout((grace + 60) * 1000)
      const listed = async () => executable && ['win32', 'linux'].includes(runtime.platform) ? runtime.desktop(executable, signal) : []
      // Only processes the policy would close are worth waiting for: a borrowed one only under 'always'.
      const tracked = (rows: { pid: number }[]) => desktop.before ? rows.filter(row => !desktop.before!.has(row.pid))
        : rows.filter(row => desktop.owned.has(row.pid) || plan.close === 'always' && row.pid === desktop.borrowed)
      if (grace > 0 && tracked(await listed()).length) {
        const deadline = Date.now() + grace * 1000
        options.log(`等待游戏自行退出，最多 ${grace} 秒`)
        while (Date.now() < deadline && tracked(await listed()).length) await runtime.pause(1000, signal)
      }
      const errors = await failures(desktop.launched.splice(0).reverse().map(process => process.close))
      const rows = await listed().catch(error => { errors.push(error); return [] })
      // 'started' never reaches a borrowed process: only those this run launched, or that appeared during a script launch.
      const victims = plan.close === 'always' ? rows : desktop.before ? rows.filter(row => !desktop.before!.has(row.pid))
        : rows.filter(row => desktop.owned.has(row.pid))
      if (victims.length && !runtime.terminate) errors.push(new Error('当前主机无法结束游戏进程'))
      else errors.push(...await failures(victims.map(row => () => runtime.terminate!(row.pid, signal))))
      if (victims.length) options.log(`已关闭游戏 ${game.name}`)
      return errors
    }
    const close = (outcome: RunOutcome = 'error') => release ??= (async () => {
      const errors = await closeGame(outcome).catch(error => [error])
      errors.push(...await failures(undo.reverse()))
      if (errors.length) throw new Error(errors.map(error => error instanceof Error ? error.message : String(error)).join('；'))
    })()
    const other = targetSupport(targets, 'other')
    const note = other?.kind === 'other' ? other.note : undefined
    async function stage<T>(name: Stage, profile: { id: string; name: string; timeoutSeconds?: number } | undefined,
      operation: (signal: AbortSignal) => Promise<T>, delegated?: () => string | undefined) {
      if (!profile) {
        if (plan.kind === 'other') options.report?.(name, note ? 'delegated' : 'skipped', note || '未选择启动目标')
        else options.report?.(name, 'skipped', name === 'emulator' ? '未选择模拟器' : '未选择游戏')
        return undefined
      }
      options.report?.(name, 'started')
      const label = name === 'emulator' ? '模拟器' : '游戏'
      const signal = timed(options.signal, profile.timeoutSeconds ?? 90)
      try {
        signal.throwIfAborted()
        const result = await operation(signal)
        signal.throwIfAborted()
        const handed = delegated?.()
        if (!handed) options.log(`${label}已就绪 · ${profile.name}`)
        options.report?.(name, handed ? 'delegated' : 'completed', handed)
        return result
      } catch (error) {
        const cause = options.signal.aborted ? options.signal.reason : signal.aborted ? new Error(`${label}就绪超时`) : error
        const message = cause instanceof Error ? cause.message : String(cause)
        options.log(`${label}${options.signal.aborted ? '已取消' : '准备失败'} · ${profile.name}：${message}`)
        options.report?.(name, options.signal.aborted ? 'cancelled' : 'failed', message)
        throw cause
      }
    }
    let gameProcess: TargetProcess | undefined
    let session: Record<string, unknown> | undefined
    let appStarted = false
    let args = game?.args ?? []
    try {
      await stage('emulator', emulator, async signal => {
        if (!emulator || emulator.enabled === false) throw new Error('所选模拟器不存在或已停用')
        if (emulator.kind && !this.emulators.supports(emulator.kind)) throw new Error(`请启用 emulator-${emulator.kind}`)
        if (this.emulators.managedBusy(emulator)) throw new Error('所选模拟器正在进行实例维护')
        if (emulator.kind === 'mumu') {
          if (plan.instance === undefined) throw new Error('请在托管配置中选择 MuMu 实例')
          Object.assign(target, await this.emulators.mumuDriver().prepare(emulator, plan.instance, runtime, signal, undo, options,
            async (connection, request) => {
              const android = new Android(connection, runtime)
              await android.connect(request)
              return await android.status(request) === 'ready'
            }))
          return
        }
        if (nativeManagerKind(emulator.kind)) {
          if (plan.instance === undefined) throw new Error('请在托管配置中选择模拟器实例')
          const manager = this.emulators.manager(emulator.kind, emulator.command, runtime)
          Object.assign(target, await prepareNativeEmulator(emulator, manager, this.emulators.requiresBooted(emulator.kind), plan.instance, runtime, signal, undo, options))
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
      await stage('game', game, async signal => {
        if (!game || game.enabled === false) throw new Error('所选游戏不存在或已停用')
        if (game.platform === 'android') {
          const pkg = androidPackage(game.packageName)
          const activity = pkg ? androidActivity(game.activity) : undefined
          const android = new Android(target, runtime)
          if (!emulator) {
            await android.connect(signal)
            if (await android.status(signal) !== 'ready') throw new Error('游戏的 ADB 设备尚未就绪')
          }
          if (!pkg) return
          if ((await android.pids(pkg, signal)).length) {
            options.log(`正在使用现有游戏 ${game.name}`)
            return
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
          appStarted = !borrowed
          desktop.settled = !borrowed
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
          if (!borrowed && !immediate.length) ownedIdentity = await android.identity(pids, AbortSignal.timeout(5000))
          if (!borrowed && (!user || !ownedIdentity)) options.log('设备未提供可核验的游戏进程或用户标识，收尾时将保留该进程')
          return
        }
        if (game.platform === 'cloud') {
          if (plan.launch === 'script') return
          const provider = this.cloudProvider(game.service)
          if (!provider) throw new Error(`云游戏「${this.cloudLabel(game.service)}」没有可用的启动插件`)
          const result = await provider.prepare(game, { ...options, signal }, cloudUndo)
          gameProcess = { pid: result.pid, windowHandle: result.windowHandle, started: true }
          session = result.session
          desktop.settled = true
          return
        }
        if (game.platform !== 'pc') throw new Error('游戏配置的平台无效，请重新保存游戏配置')
        const executable = desktop.executable
        if (plan.launch === 'script') {
          // The script starts the game; only processes that appear during the run count as started.
          if (executable && ['win32', 'linux'].includes(runtime.platform)) desktop.before = new Set((await runtime.desktop(executable, signal)).map(row => row.pid))
          return
        }
        if (!['win32', 'linux'].includes(runtime.platform)) throw new Error('当前主机不支持受管桌面游戏')
        const waitWindow = game.waitForWindow === true || await targets.window?.(script) === true
        if (waitWindow && runtime.platform !== 'win32') throw new Error('窗口就绪检查仅适用于 Windows')
        const windowOf = (pid: number) => waitReady(async () => (await runtime.desktop(executable!, signal)).find(item => item.pid === pid)?.windowHandle || undefined, signal, runtime)
        if (game.launcher === 'starward') {
          if (runtime.platform !== 'win32' || !runtime.openStarward) throw new Error('Starward 游戏启动仅适用于 Windows')
          if (waitWindow && !executable) throw new Error('请在 Starward 游戏配置中填写游戏进程，或选择游戏安装目录')
          const running = borrowable(executable ? await runtime.desktop(executable, signal) : [])
          if (running) {
            options.log(`正在使用现有游戏 ${game.name}`)
            desktop.borrowed = running.pid
            gameProcess = { pid: running.pid, windowHandle: waitWindow ? running.windowHandle || await windowOf(running.pid) : running.windowHandle || undefined, started: false }
            return
          }
          await targets.beforeLaunch?.(plan, { ...options, signal })
          desktop.before = new Set()
          await runtime.openStarward(starwardLaunchUri(game.gameBiz, game.installPath), signal)
          options.log(`已请求 Starward 启动游戏 · ${game.name}`)
          desktop.settled = true
          if (!waitWindow || !executable) return
          const found = await waitReady(async () => {
            const windows = (await runtime.desktop(executable, signal)).filter(item => item.windowHandle)
            if (windows.length > 1) throw new Error('找到多个同名的 Starward 游戏窗口，无法确定要使用的窗口')
            return windows[0]
          }, signal, runtime)
          desktop.before = undefined
          desktop.owned.add(found.pid)
          gameProcess = { pid: found.pid, windowHandle: found.windowHandle, started: true }
          return
        }
        if (!game.command || !isAbsolute(game.command)) throw new Error('请为桌面游戏选择绝对可执行文件路径')
        const existing = borrowable(await runtime.desktop(executable!, signal))
        if (existing) {
          options.log(`正在使用现有游戏 ${game.name}`)
          desktop.borrowed = existing.pid
          gameProcess = { pid: existing.pid, windowHandle: waitWindow && !existing.windowHandle ? await windowOf(existing.pid) : existing.windowHandle || undefined, started: false }
          return
        }
        const prepared = await targets.beforeLaunch?.(plan, { ...options, signal })
        if (prepared?.args) args = textList(prepared.args)
        const launcher = !!game.windowExecutable && desktopKey(game.windowExecutable) !== desktopKey(game.command)
        const process = await runtime.start(game.command, args, await this.workingDirectory('games', game), signal)
        desktop.launched.push(process)
        options.log(`已启动桌面游戏 ${game.name}`)
        desktop.settled = true
        if (launcher) {
          // The launcher may exit once it has started the game; the game is the new process of `windowExecutable`.
          const found = await waitReady(async () => {
            const rows = (await runtime.desktop(executable!, signal)).filter(item => item.pid !== process.pid)
            if (rows.length > 1) throw new Error('找到多个同名的游戏进程，无法确定本轮启动的实例')
            return rows[0] && (!waitWindow || rows[0].windowHandle) ? rows[0] : undefined
          }, signal, runtime)
          desktop.owned.add(found.pid)
          gameProcess = { pid: found.pid, windowHandle: found.windowHandle || undefined, started: true }
          return
        }
        desktop.owned.add(process.pid)
        if (waitWindow) {
          const handle = await waitReady(async () => (await runtime.desktop(executable!, signal)).find(item => item.pid === process.pid)?.windowHandle || undefined, signal, runtime, process)
          gameProcess = { pid: process.pid, windowHandle: handle, started: true }
          return
        }
        await runtime.pause(300, signal)
        if (process.exited()) throw new Error('桌面游戏启动程序提前退出。经启动器启动时，请在游戏配置中填写游戏进程')
        gameProcess = { pid: process.pid, started: true }
      }, () => {
        if (game?.platform === 'android' && !optionalText(game.packageName)) return '由脚本启动安卓游戏'
        if (game?.platform !== 'android' && plan.launch === 'script') return '游戏由脚本启动'
        if (game?.platform === 'pc' && game.launcher === 'starward' && !gameProcess) return '已将启动请求交给 Starward'
        return undefined
      })
      const settle = Number(game?.settleSeconds)
      if (desktop.settled && settle > 0) {
        options.log(`等待游戏就绪 ${Math.min(settle, 300)} 秒`)
        await runtime.pause(Math.min(settle, 300) * 1000, options.signal)
      }
      const env = adbEnvironment(target.adbServerPort)
      const prepared = env ? { ...script, env: { ...script.env, ...env } } : script
      return { script: prepared, target: this.runTarget(plan, target, { args, process: gameProcess, session, appStarted }), close }
    } catch (error) {
      try { await close('error') } catch (cleanup) { options.log(`目标清理失败：${cleanup instanceof Error ? cleanup.message : String(cleanup)}`) }
      if (!reachedGame) options.report?.('game', 'skipped', '模拟器准备未完成')
      throw error
    }
  }

  private runTarget(plan: TargetPlan, adb: Connection, state: { args: string[]; process?: TargetProcess; session?: Record<string, unknown>; appStarted: boolean }): RunTarget {
    const { emulator, game } = plan
    if (plan.kind === 'emulator') {
      if (!adb.address) throw new Error('请选择模拟器或为安卓游戏配置唯一 ADB 地址')
      const env = adbEnvironment(adb.adbServerPort)
      return { kind: 'emulator', adb: { serial: adb.address, adbPath: adb.adbPath, ...(adb.adbServerPort !== undefined ? { serverPort: adb.adbServerPort } : {}), ...(env ? { env } : {}) },
        ...(emulator ? { emulator: { id: emulator.id, name: emulator.name, driver: emulator.kind ?? 'adb', ...(plan.instance !== undefined ? { instance: plan.instance } : {}) } } : {}),
        ...(game ? { app: { gameId: game.id, name: game.name, packageName: game.packageName, activity: game.activity, started: state.appStarted } } : {}) }
    }
    if (plan.kind === 'pc' && game) {
      return { kind: 'pc', launch: plan.launch, close: plan.close, game: { id: game.id, name: game.name, launcher: game.launcher ?? 'exe',
        executable: game.launcher === 'starward' ? gameExecutable(game) : game.command, args: [...state.args], cwd: game.cwd,
        windowExecutable: game.windowExecutable, installPath: game.installPath, gameBiz: game.gameBiz }, ...(state.process ? { process: state.process } : {}) }
    }
    if (plan.kind === 'cloud' && game) {
      return { kind: 'cloud', launch: plan.launch, close: plan.close, game: { id: game.id, name: game.name, service: game.service ?? '', executable: game.command, args: [...state.args] },
        ...(state.process ? { process: state.process } : {}), ...(state.session ? { session: state.session } : {}) }
    }
    return { kind: 'other' }
  }
}

const makeField = (key: string, label: string, extra: Partial<Field> = {}): Field => ({ key, label, ...extra })
const adbOnly = { visibleWhen: { key: 'kind', equals: 'adb' } } as const
const mumuOnly = { visibleWhen: { key: 'kind', equals: 'mumu' } } as const
const androidOnly = { visibleWhen: { key: 'platform', equals: 'android' } } as const
const pcOnly = { visibleWhen: { key: 'platform', equals: 'pc' } } as const
const exeOnly = { visibleWhen: { and: [{ key: 'platform', equals: 'pc' }, { key: 'launcher', equals: 'exe' }] } } as const
const starwardOnly = { visibleWhen: { and: [{ key: 'platform', equals: 'pc' }, { key: 'launcher', equals: 'starward' }] } } as const
const cloudOnly = { visibleWhen: { key: 'platform', equals: 'cloud' } } as const
const platformLabels: Record<GamePlatform, string> = { android: '安卓', pc: '桌面', cloud: '云游戏' }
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

function gameExecutableName(value: unknown) {
  const text = optionalText(value)
  if (!text) return undefined
  if (text.length > 1000 || /[\u0000-\u001f"<>|*?]/u.test(text)) throw new Error('请输入有效的游戏进程')
  if (!isAbsolute(text) && /[\\/]/u.test(text)) throw new Error('游戏进程请填写绝对路径，或只填文件名')
  return text
}

function gameProfile(input: Input, current: Profile | undefined, games: Games): GameProfile {
  const config = profile({ name: input.name, timeoutSeconds: input.timeoutSeconds }, current)
  const settle = input.settleSeconds == null || input.settleSeconds === '' ? 0 : Number(input.settleSeconds)
  if (!Number.isInteger(settle) || settle < 0 || settle > 300) throw new Error('就绪后等待必须介于 0 至 300 秒')
  // Every platform field is listed so that saving under another platform drops the previous one's values.
  const base: GameProfile = { id: config.id, name: config.name, enabled: config.enabled, timeoutSeconds: config.timeoutSeconds, platform: 'android',
    settleSeconds: settle || undefined, packageName: undefined, activity: undefined, address: undefined, adbPath: undefined,
    launcher: undefined, command: undefined, args: undefined, cwd: undefined, windowExecutable: undefined, waitForWindow: undefined,
    gameBiz: undefined, installPath: undefined, service: undefined }
  if (input.platform === 'android') {
    const android = profile({ name: input.name, timeoutSeconds: input.timeoutSeconds, address: input.address, adbPath: input.adbPath }, current)
    const packageName = androidPackage(input.packageName)
    return { ...base, platform: 'android', address: android.address, adbPath: android.adbPath, packageName,
      activity: packageName ? androidActivity(input.activity) : undefined }
  }
  if (input.platform === 'cloud') {
    const service = optionalText(input.service)
    if (!games.cloudOptions().some(item => item.value === service)) throw new Error('请选择云游戏服务')
    return { ...base, platform: 'cloud', service }
  }
  if (input.platform !== 'pc') throw new Error('请选择游戏平台')
  const windowExecutable = gameExecutableName(input.windowExecutable)
  const waitForWindow = input.waitForWindow === true || undefined
  if (input.launcher === 'starward') {
    if (process.platform !== 'win32') throw new Error('Starward 游戏启动仅适用于 Windows')
    return { ...base, platform: 'pc', launcher: 'starward', ...starwardSettings(input.gameBiz, input.installPath), windowExecutable, waitForWindow }
  }
  if (input.launcher !== undefined && input.launcher !== 'exe') throw new Error('请选择桌面游戏的启动方式')
  const program = profile({ name: input.name, timeoutSeconds: input.timeoutSeconds, command: input.command, args: input.args, cwd: input.cwd }, current)
  if (!program.command) throw new Error('请选择桌面游戏的启动程序')
  return { ...base, platform: 'pc', launcher: 'exe', command: program.command, args: program.args, cwd: program.cwd, windowExecutable, waitForWindow }
}

function profilePanel(ctx: Context, id: 'emulators' | 'games', fields: Field[] | ((current?: Profile) => Field[]),
  profiles: { get(id: string): Profile | undefined; list(): Profile[] }, save: (input: Input, current?: Profile) => Profile) {
  const ui = ctx.get('mas.ui') as UiRegistry
  const database = getDatabase(ctx)
  const name = id === 'emulators' ? '模拟器' : '游戏'
  const defaultName = `新${name}配置`
  const chosen = (input: Input) => {
    const idValue = optionalText(input.id)
    const current = profiles.get(idValue)
    if (!current) throw new Error(`${name}配置不存在`)
    return current
  }
  const rows = () => profiles.list()
  const write = (tx: Pick<MasDatabase, 'put'>, row: Profile) => tx.put(id, row as EmulatorProfile & GameProfile)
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
    description: id === 'emulators' ? '管理 ADB 设备和模拟器的启动配置。' : '管理安卓应用、桌面游戏和云游戏的启动配置。',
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
    const current = profiles.get(profileId)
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
    [`${id}.list`]: () => rows().map(row => {
      if (id === 'games') {
        const game = row as GameProfile
        const games = ctx.get('mas.games') as Games | undefined
        const target = game.platform === 'cloud' ? games?.cloudLabel(game.service) ?? game.service
          : game.platform === 'pc' && game.launcher === 'starward' ? starwardGames.find(item => item.value === game.gameBiz)?.label ?? game.gameBiz
          : game.platform === 'pc' ? game.command : game.address || game.packageName
        return { id: game.id, name: game.name, enabled: game.enabled !== false, platform: game.platform, launcher: game.platform === 'pc' ? game.launcher ?? 'exe' : undefined,
          service: game.service, address: game.address, packageName: game.packageName, command: game.command, windowExecutable: game.windowExecutable, gameBiz: game.gameBiz, target }
      }
      const { id: rowId, name, enabled, kind, address, command, instanceIndex } = row as EmulatorProfile
      const configuredAddress = managedEmulator(kind) ? undefined : address
      const emulators = ctx.get('mas.emulators') as Emulators | undefined
      const driverLabel = typeof kind === 'string' && managedEmulator(kind) ? emulators?.label(kind) : undefined
      return { id: rowId, name, enabled: enabled !== false, kind, driverLabel, managed: managedEmulator(kind),
        managesInstances: nativeManagerKind(kind) && !!emulators?.supports(kind), address: configuredAddress, command, instanceIndex,
        target: configuredAddress || command }
    }),
  }, {
    [`${id}.save`]: input => {
      const current = optionalText(input.id) ? chosen(input) : undefined
      const updated = { ...current, ...save(input, current) }
      return database.transaction(async tx => {
        if (id === 'emulators' && current && managedEmulator(current.kind) && current.instanceIndex !== undefined && updated.kind === current.kind
          && updated.instanceIndex !== current.instanceIndex) {
          for (const script of await tx.list('scripts', { where: { emulatorId: current.id } })) {
            if (script.emulatorInstance !== undefined) continue
            const instance = selectedMumuInstance(script, current)
            if (instance !== undefined) await tx.put('scripts', { ...script, emulatorInstance: instance })
          }
        }
        const result = await write(tx, updated)
        return { id: result.id, name: result.name }
      })
    },
    [`${id}.toggle`]: async input => {
      const current = chosen(input)
      const { value } = input
      if (value !== undefined && typeof value !== 'boolean') throw new Error('启用状态必须为布尔值')
      return { enabled: (await write(database, { ...current, enabled: value ?? (current.enabled === false) })).enabled }
    },
    [`${id}.remove`]: input => {
      if (input.confirmed !== true) throw new Error(`请确认删除${name}配置`)
      const current = chosen(input)
      const runner = ctx.get('mas.runner') as Runner | undefined
      if (runner?.busy()) throw new Error('请在当前任务结束后删除设备配置')
      const where = id === 'emulators' ? { emulatorId: current.id } : { gameId: current.id }
      // The database detaches the scripts and accounts that use the profile; the count is reported to the user.
      return database.transaction(async tx => {
        const detached = (await tx.list('scripts', { where, fields: ['id'] })).length + (await tx.list('accounts', { where, fields: ['id'] })).length
        await tx.remove(id, current.id)
        return { detached }
      })
    },
  }, { capability: 'workspace.manage' })
  ui.optionSource(ctx, `${id}.options`, { cache: false, access: { capability: 'workspace.manage' }, resolve(context) {
    // Games can be narrowed to the platforms an adapter supports: `platforms` is a list or a comma separated string.
    const raw = id === 'games' ? context.values.platforms : undefined
    const platforms = raw === undefined || raw === '' ? undefined : new Set(Array.isArray(raw) ? raw.map(String) : String(raw).split(','))
    const all = rows()
    const options: FieldOption[] = all.filter(row => row.enabled !== false && (!platforms || platforms.has(String(row.platform))))
      .map(row => ({ label: String(row.name), value: row.id }))
    // A stored selection that is no longer offered stays listed with the reason, so the editor never shows a bare id.
    for (const selected of context.selected ?? []) {
      if (typeof selected !== 'string' || !selected || options.some(option => option.value === selected)) continue
      const row = all.find(item => item.id === selected)
      const reason = !row ? '配置已删除' : row.enabled === false ? '已停用' : '平台不受支持'
      options.push({ label: row ? String(row.name) : selected, value: selected, description: reason, disabled: true })
    }
    return options
  } })
}

export function targetFeatures(files?: MasFiles): Feature[] {
  return [
    { id: 'emulators', name: '通用模拟器', description: '通过 ADB 连接模拟器，支持以前台程序启动和注册多开器插件', required: true, component: {
      inject: ['mas.database', 'mas.ui'], provide: ['mas.emulators'], async apply(ctx: Context) {
        const emulators = await Emulators.open(getDatabase(ctx), host, false)
        ctx.effect(() => () => emulators.dispose())
        ctx.provide('mas.emulators', emulators)
        const ui = ctx.get('mas.ui') as UiRegistry
        ui.optionSource(ctx, 'emulators.instances', {
          // Listing instances starts the emulator manager's command line, so the list is kept for half a minute.
          cache: { key: context => optionalText(context.values.emulatorId), ttl: 30_000 },
          resolve: context => emulators.instances(optionalText(context.values.emulatorId)),
        })
        ui.scope(ctx, undefined, {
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
        ...programFields.slice(1).map(field => ({ ...field, ...adbOnly })), timeout], emulators, (input, current) => {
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
    { id: 'games', name: '游戏管理', description: '配置安卓、桌面和云游戏及运行前后的生命周期', required: true, component: {
      inject: ['mas.database', 'mas.ui', 'mas.emulators'], provide: ['mas.games'], async apply(ctx: Context) {
        const games = await Games.open(getDatabase(ctx), ctx.get('mas.emulators') as Emulators, host, files)
        ctx.effect(() => () => games.dispose())
        ctx.provide('mas.games', games)
        profilePanel(ctx, 'games', () => [...basics, makeField('platform', '平台', { kind: 'select', required: true, default: 'android', options: [
          { label: '安卓', value: 'android' }, { label: '桌面', value: 'pc' }, { label: '云游戏', value: 'cloud' },
        ] }),
        ...connectionFields.map(field => ({ ...field, ...androidOnly })),
        makeField('packageName', '安卓应用包名', { ...androidOnly, hint: '留空时由脚本启动游戏。' }),
        makeField('activity', '安卓启动活动（可选）', { ...androidOnly, hint: '填写应用包名后生效。' }),
        makeField('launcher', '启动方式', { ...pcOnly, kind: 'select', default: 'exe', options: [
          { label: '直接启动', value: 'exe' }, { label: 'Starward', value: 'starward' },
        ] }),
        makeField('command', '启动程序', { ...exeOnly, kind: 'hostpath', required: true, hint: '游戏本体，或经启动器拉起时的启动器。' }),
        makeField('args', '启动参数（JSON 数组）', { ...exeOnly, kind: 'textarea' }),
        makeField('cwd', '工作目录', { ...exeOnly, kind: 'hostpath', directory: true,
          hint: '留空时使用数据目录内该配置的专属目录。启动程序需要从指定位置读取相对路径时，请选择该位置。' }),
        makeField('gameBiz', '游戏及区服', { ...starwardOnly, kind: 'select', required: true, options: starwardGames,
          hint: '在 Starward 的设置中启用 URL 协议。' }),
        makeField('installPath', '游戏安装目录（可选）', { ...starwardOnly, kind: 'hostpath', directory: true,
          hint: '选择游戏可执行文件所在的目录。留空使用 Starward 的配置。' }),
        makeField('windowExecutable', '游戏进程（可选）', { ...pcOnly, maxLength: 1000,
          hint: '游戏本体与启动程序不同时填写（经启动器拉起、Starward）。填绝对路径，或只填文件名（如 HTGame.exe）按进程名匹配。' }),
        makeField('waitForWindow', '等待主窗口', { ...pcOnly, kind: 'boolean', hint: '游戏出现主窗口后才交给脚本，仅适用于 Windows。' }),
        makeField('service', '云游戏服务', { ...cloudOnly, kind: 'select', required: true, options: games.cloudOptions() }),
        makeField('settleSeconds', '就绪后等待（秒）', { kind: 'number', min: 0, max: 300, step: 1, default: 0, hint: '宿主启动游戏后再等待的时间。' }),
        timeout], games, (input, current) => gameProfile(input, current, games))
      },
    } },
  ]
}
