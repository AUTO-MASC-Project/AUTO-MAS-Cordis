import { optionalText } from '../adapters.ts'
import { adbEnvironment, checkedAdb, isTcp } from './connection.ts'
import type { EnvironmentHost } from './host.ts'

export const launcherIntent = ['-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER']

export function androidPackage(value: unknown) {
  const name = optionalText(value)
  if (value == null || typeof value === 'string' && !name) return undefined
  if (!/^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+$/.test(name)) throw new Error('请输入有效的安卓应用包名')
  return name
}

export function androidActivity(value: unknown) {
  const name = optionalText(value)
  if (name && !/^\.?[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*$/.test(name)) throw new Error('请输入有效的安卓启动活动名称')
  return name
}

export class Android {
  readonly address: string
  private readonly adbPath: string
  private readonly runtime: EnvironmentHost

  constructor(target: { address?: string; adbPath: string; adbServerPort?: number }, runtime: EnvironmentHost) {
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

  async ready(signal: AbortSignal) {
    await this.connect(signal)
    return await this.status(signal) === 'ready'
  }

  async pids(pkg: string, signal: AbortSignal) {
    const result = await this.run(['shell', 'pidof', pkg], signal)
    const values = result.stdout.trim().split(/\s+/).filter(pid => /^[1-9]\d{0,9}$/.test(pid))
    return result.code === 0 ? [...new Set(values)].sort() : []
  }

  /** `versionName` of an installed package, from the package manager. */
  async packageVersion(pkg: string, signal: AbortSignal) {
    const result = await this.run(['shell', 'dumpsys', 'package', pkg], signal)
    const version = /^\s*versionName=(\S{1,64})\s*$/mu.exec(result.stdout)?.[1]
    return result.code === 0 ? version : undefined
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
