import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { optionalText, type TargetClose } from '../adapters.ts'
import type { Runner } from '../execution.ts'
import type { TargetRunOptions } from '../run-lifecycle.ts'
import type { DatabaseMirror, MasDatabase, Row } from '../database.ts'
import type { Field, Input } from '../ui.ts'
import { Android } from './android.ts'
import { adbEnvironment, type EmulatorConnection } from './connection.ts'
import { discoverEmulators, emulatorIdentity, type DiscoveredEmulator } from './discovery.ts'
import { fileVersion } from './file-version.ts'
import { executablePath, type Cleanup, type EnvironmentHost } from './host.ts'
import { instanceIndex } from './managed-instance.ts'

export type TargetProfile = Row & {
  name: string
  enabled: boolean
  timeoutSeconds: number
  address?: string
  adbPath?: string
  command?: string
  args?: string[]
  cwd?: string
}

/** `kind` is `adb` for a plain ADB target, otherwise the ID of the driver that manages its instances. */
export type EmulatorProfile = TargetProfile & {
  kind: string
  /** The one instance a managed profile starts. Every managed profile names an instance; plain ADB targets have none. */
  instanceIndex?: number
  /** Values of the driver's own fields. */
  options?: Input
}

export type EmulatorInstance = {
  index: string
  name: string
  running: boolean
  booted: boolean
  pid?: number
  startedAt?: string
  address?: string
  adbPath?: string
  adbServerPort?: number
  version?: string
}

export type EmulatorPrepareContext = {
  profile: EmulatorProfile
  /** Instance selected for this run. */
  index: string
  /** Manager executable, already checked by the driver. */
  command: string
  host: EnvironmentHost
  signal: AbortSignal
  /** Cleanups run in reverse order when the run ends. */
  undo: Cleanup[]
  /** Which instance the cleanup may stop. `prepareManagedInstance` applies it; a driver with its own cleanup must do so too. */
  close: TargetClose
  options: TargetRunOptions
  /** Connects to the ADB target and reports whether Android has finished booting. */
  probeAdb(connection: EmulatorConnection, signal: AbortSignal): Promise<boolean>
}

export type EmulatorOperation = {
  action: string
  index?: string
  input: Input
  command: string
  profile: EmulatorProfile
  host: EnvironmentHost
  signal: AbortSignal
}

/** A maintenance button. `instance` actions apply to the selected instance, `manager` actions to the manager itself. */
export type EmulatorAction = {
  id: string
  label: string
  target: 'instance' | 'manager'
  /** Only reads state, so it may run while a task is running. */
  readonly?: boolean
  /** Asks for confirmation with this text first. */
  confirm?: string
  /** Shows the returned value instead of a completion message. */
  showResult?: boolean
  /** Deletes the instance, so the host first checks that no profile, script or account still uses it. */
  removesInstance?: boolean
}

export type EmulatorMaintenance = {
  actions: readonly EmulatorAction[]
  /** Instance settings. Enables saving them to one or several instances through the `set` action. */
  settings?: readonly Field[]
  /** Enables the `create` action, which receives the settings values. */
  create?: boolean
  /** Enables the `install` action, which receives the absolute path of an APK as `apk`. */
  installApk?: boolean
  operate(request: EmulatorOperation): Promise<unknown>
}

/** Installation search used by emulator discovery. Paths are relative to an installation directory. */
export type EmulatorDiscoveryRules = {
  /** Manager executables, most preferred first. The first match in a directory is used. */
  commands: readonly string[]
  /** Directory names searched under Program Files, LocalAppData and the system drive. */
  roots: readonly string[]
  /** Words matched against installed program names and running process names. */
  keywords: readonly string[]
}

export type EmulatorDriver = {
  label: string
  /** Platforms the driver supports. Defaults to Windows. */
  platforms?: readonly NodeJS.Platform[]
  /** Label and hint of the manager executable field. */
  commandField: { label: string; hint?: string }
  /** Validates the manager executable and returns the path to store. */
  command(value: string | undefined): string
  /** Extra profile fields. Their values are stored in `profile.options`. */
  fields?: readonly Field[]
  discovery?: EmulatorDiscoveryRules
  list(command: string, host: EnvironmentHost, signal: AbortSignal): Promise<EmulatorInstance[]>
  prepare(context: EmulatorPrepareContext): Promise<EmulatorConnection>
  /** ADB target of a running instance, for screenshots. */
  connection?(request: { command: string; instance: EmulatorInstance; profile: EmulatorProfile; host: EnvironmentHost; signal: AbortSignal }):
    Promise<EmulatorConnection | undefined>
  /** Instance maintenance offered in the emulator page. */
  maintenance?: EmulatorMaintenance
  /** File whose version resource tells the emulator version. Defaults to the manager executable. */
  versionFile?(command: string): string | undefined | Promise<string | undefined>
}

export const adbKind = 'adb'

export function managedEmulator(kind: unknown): kind is string {
  return typeof kind === 'string' && kind !== adbKind
}

export function emulatorKey(profile: Pick<EmulatorProfile, 'kind' | 'address' | 'command' | 'instanceIndex'>) {
  return emulatorIdentity({ ...profile, command: profile.command ? executablePath(profile.command) : undefined })
}

/** Instance a managed profile starts, or undefined for a plain ADB target. */
export function profileInstance(emulator?: Partial<EmulatorProfile>) {
  if (!emulator || !managedEmulator(emulator.kind)) return undefined
  return instanceIndex(emulator.instanceIndex)
}

export class EmulatorRegistry {
  private readonly database: MasDatabase
  private readonly profiles: DatabaseMirror<'emulators'>
  private readonly host: EnvironmentHost
  private readonly drivers = new Map<string, EmulatorDriver>()
  private readonly maintenance = new Set<string>()
  private discoveries = new Map<string, { row: DiscoveredEmulator; expires: number }>()

  /** Loads the emulator profiles for synchronous reads. Call `dispose` when done. */
  static async open(database: MasDatabase, host: EnvironmentHost) {
    return new EmulatorRegistry(database, await database.mirror('emulators'), host)
  }

  /** Prefer `EmulatorRegistry.open`. Takes ownership of `profiles`. */
  constructor(database: MasDatabase, profiles: DatabaseMirror<'emulators'>, host: EnvironmentHost) {
    this.database = database
    this.profiles = profiles
    this.host = host
  }

  get(id: string) { return this.profiles.get(id) }
  list() { return this.profiles.list() }
  dispose() { this.profiles.dispose() }

  registerDriver(kind: string, driver: EmulatorDriver) {
    if (!/^[a-z][a-z\d-]{0,31}$/u.test(kind) || kind === adbKind) throw new Error(`模拟器驱动 ID 无效: ${kind}`)
    if (this.drivers.has(kind)) throw new Error(`模拟器驱动已注册: ${kind}`)
    this.drivers.set(kind, driver)
    return () => { if (this.drivers.get(kind) === driver) this.drivers.delete(kind) }
  }

  driver(kind: string | undefined) { return kind ? this.drivers.get(kind) : undefined }

  /** Version of a managed emulator, read from the version resource of its program files. */
  async version(profile: EmulatorProfile): Promise<string | undefined> {
    if (!managedEmulator(profile.kind) || !profile.command) return undefined
    const driver = this.drivers.get(profile.kind)
    const file = driver?.versionFile ? await Promise.resolve(driver.versionFile(profile.command)).catch(() => undefined) : profile.command
    return file ? fileVersion(file) : undefined
  }

  requireDriver(kind: string) {
    const driver = this.drivers.get(kind)
    if (!driver) throw new Error(`模拟器驱动 ${kind} 未启用，请在插件市场安装并启用对应插件`)
    if (!(driver.platforms ?? ['win32']).includes(this.host.platform)) throw new Error(`${driver.label}不支持当前系统`)
    return driver
  }

  /** Management methods for the profile form. Unavailable drivers stay listed for profiles that already use them. */
  kinds() {
    return [...this.drivers].filter(([, driver]) => (driver.platforms ?? ['win32']).includes(this.host.platform))
      .map(([kind, driver]) => ({ kind, driver }))
  }

  label(kind: string | undefined) {
    if (!managedEmulator(kind)) return '通用模拟器'
    return this.drivers.get(kind)?.label ?? kind
  }

  managedBusy(profile: EmulatorProfile) { return this.maintenance.has(emulatorKey({ ...profile, instanceIndex: undefined })) }

  async discovery() {
    const drivers = new Map([...this.drivers].map(([kind, driver]) => [kind, {
      rules: driver.discovery, list: (command: string, signal: AbortSignal) => driver.list(driver.command(command), this.host, signal),
    }]))
    const result = await discoverEmulators(this.host, drivers, AbortSignal.timeout(14000))
    const now = Date.now()
    for (const [id, entry] of this.discoveries) if (entry.expires <= now) this.discoveries.delete(id)
    const identities = new Set(this.list().map(emulatorKey))
    for (const row of result.rows) this.discoveries.set(row.id, { row, expires: now + 120000 })
    return { ...result, rows: result.rows.map(row => ({ ...row, label: this.label(row.kind), imported: identities.has(emulatorKey(row)) })) }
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
        if (managedEmulator(row.kind)) this.requireDriver(row.kind)
        const identity = emulatorKey(row)
        if (identities.has(identity)) continue
        await tx.put('emulators', { id: randomUUID(), kind: row.kind, name: row.name, enabled: true,
          address: row.kind === adbKind ? row.address : undefined, command: row.command, instanceIndex: row.instanceIndex, timeoutSeconds: 90 })
        identities.add(identity)
        count++
      }
      return { count }
    })
  }

  private managed(id: unknown) {
    const profile = this.get(optionalText(id))
    if (!profile) throw new Error('模拟器配置不存在')
    if (!managedEmulator(profile.kind)) return { profile }
    const driver = this.requireDriver(profile.kind)
    return { profile, driver, command: driver.command(profile.command) }
  }

  /** What the maintenance dialog offers for a profile, or null when its driver has none. */
  maintenanceOf(id: unknown) {
    const { driver } = this.managed(id)
    if (!driver?.maintenance) return null
    const { actions, settings, create, installApk } = driver.maintenance
    return { actions, settings: settings ?? [], create: create === true, installApk: installApk === true, screenshot: !!driver.connection }
  }

  /** Instances reported by a managed profile's driver. */
  async inspect(id: unknown) {
    const { driver, command } = this.managed(id)
    if (!driver || !command) throw new Error('通用模拟器没有实例管理')
    return driver.list(command, this.host, AbortSignal.timeout(8000))
  }

  async operate(input: Input, runner?: Runner) {
    const { profile, driver, command } = this.managed(input.emulatorId)
    const maintenance = driver?.maintenance
    if (!maintenance || !command) throw new Error(`${this.label(profile.kind)}不支持实例维护`)
    const action = optionalText(input.operation)
    const declared = maintenance.actions.find(item => item.id === action)
    const builtin = action === 'set' && !!maintenance.settings?.length || action === 'create' && maintenance.create || action === 'install' && maintenance.installApk
    if (!declared && !builtin) throw new Error('不支持的实例管理操作')
    const index = instanceIndex(input.index)
    if ((declared?.target === 'instance' || action === 'install' || action === 'set' && !Array.isArray(input.indices)) && index === undefined) {
      throw new Error('请选择模拟器实例')
    }
    const signal = AbortSignal.timeout(action === 'create' ? 1230000 : 125000)
    const request = (index: string | undefined) => maintenance.operate({ action, index, input, command, profile, host: this.host, signal })
    if (declared?.readonly) return request(index)
    if (runner?.busy() || this.managedBusy(profile)) throw new Error('任务运行或模拟器维护期间不能修改实例')
    const key = emulatorKey({ ...profile, instanceIndex: undefined })
    this.maintenance.add(key)
    try {
      if (action === 'set' && Array.isArray(input.indices)) {
        if (!input.indices.length || input.indices.length > 32) throw new Error('请选择 1 至 32 个要设置的实例')
        const indices = [...new Set(input.indices.map(value => instanceIndex(value)))]
        if (indices.some(value => value === undefined)) throw new Error('存在无效的模拟器实例编号')
        const result = []
        for (const number of indices as string[]) {
          try {
            await request(number)
            result.push({ index: number, status: '已保存' })
          } catch (error) {
            result.push({ index: number, status: '失败', error: error instanceof Error ? error.message : String(error) })
          }
        }
        return result
      }
      if (declared?.removesInstance && index !== undefined) await this.assertUnreferenced(key, index)
      return await request(index)
    } finally { this.maintenance.delete(key) }
  }

  private async assertUnreferenced(key: string, index: string) {
    const owner = this.list().find(item => emulatorKey({ ...item, instanceIndex: undefined }) === key && item.instanceIndex === Number(index))
    if (owner) throw new Error(`此模拟器实例属于模拟器配置「${owner.name}」，请先删除该配置`)
  }

  async screenshot(input: Input) {
    const { profile, driver, command } = this.managed(input.emulatorId)
    if (!driver?.connection || !command || this.managedBusy(profile)) throw new Error('当前模拟器不可截图')
    const index = instanceIndex(input.index ?? profile.instanceIndex)
    if (index === undefined) throw new Error('请选择模拟器实例')
    const signal = AbortSignal.timeout(12000)
    const instance = (await driver.list(command, this.host, signal)).find(item => item.index === index)
    if (!instance) throw new Error(`模拟器实例 ${index} 不存在`)
    const connection = instance.running && await driver.connection({ command, instance, profile, host: this.host, signal })
    if (!connection) throw new Error('模拟器尚未上线，请先启动并确认 ADB 已就绪')
    if (!await new Android(connection, this.host).ready(signal)) throw new Error('安卓尚未就绪')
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

  /**
   * Instances a driver reports for a manager executable, for the profile editor. Instances already taken by another
   * profile are listed disabled, so each instance belongs to one profile.
   */
  async instanceOptions(kind: string, command: string, selected?: string) {
    const driver = this.requireDriver(kind)
    const manager = driver.command(command)
    const rows = await driver.list(manager, this.host, AbortSignal.timeout(8000))
    const taken = new Map(this.list().filter(item => item.kind === kind && item.command && executablePath(item.command) === executablePath(manager)
      && item.instanceIndex !== undefined).map(item => [String(item.instanceIndex), item.name]))
    const options: { value: string; label: string; disabled?: boolean; description?: string }[] = rows.map(row => {
      const value = instanceIndex(row.index)!
      const name = optionalText(row.name)
      // The profile being edited keeps its own instance selectable.
      const owner = value === selected ? undefined : taken.get(value)
      return { value, label: name ? `${name}（实例 ${value}）` : `实例 ${value}`, ...owner ? { disabled: true, description: `已用于「${owner}」` } : {} }
    })
    if (selected !== undefined && !options.some(option => option.value === selected)) {
      options.push({ value: selected, label: `实例 ${selected}`, disabled: true, description: '多开器中没有这个实例' })
    }
    return options.sort((a, b) => Number(a.value) - Number(b.value))
  }
}
