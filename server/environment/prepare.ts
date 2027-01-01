import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { adapterTargets, optionalText, targetSupport, textList, type AdapterTargets } from '../adapters.ts'
import type { Script } from '../execution.ts'
import type { MasFiles } from '../files.ts'
import { errorText, runLogger, type RunLogger } from '../logging.ts'
import type { PreparedTargets, RunOutcome, RunTarget, TargetProcess, TargetRunOptions } from '../run-lifecycle.ts'
import { Android, androidActivity, androidPackage, launcherIntent } from './android.ts'
import { adbEnvironment, waitReady } from './connection.ts'
import { emulatorKey, managedEmulator, type EmulatorProfile, type EmulatorRegistry, type TargetProfile } from './emulators.ts'
import type { GameIdentity } from './game-catalog.ts'
import { gameExecutable, type GameProfile, type GameRegistry, type TargetPlan } from './games.ts'
import { desktopKey, launchUrl, timed, type Cleanup, type EnvironmentHost, type HostProcess } from './host.ts'
import type { InstallationRegistry } from './installations.ts'
import { starwardLaunchUri } from './starward.ts'

type Stage = 'emulator' | 'game'
type Connection = { address?: string; adbPath: string; adbServerPort?: number }

export type EnvironmentParts = { emulators: EmulatorRegistry; games: GameRegistry; installations?: InstallationRegistry; host: EnvironmentHost; files?: MasFiles }

function connection(emulator?: EmulatorProfile, game?: GameProfile): Connection {
  const android = game?.platform === 'android' ? game : undefined
  if (managedEmulator(emulator?.kind)) return { adbPath: 'adb' }
  return { address: optionalText(emulator?.address) || optionalText(android?.address) || undefined,
    adbPath: optionalText(emulator?.adbPath) || optionalText(android?.adbPath) || 'adb' }
}

/** The plan ScriptManager.prepareRun put on the snapshot. A script without one runs without a target. */
function planOf(script: Script): TargetPlan {
  const plan = script.target
  return plan && typeof plan === 'object' && typeof plan.kind === 'string' ? plan : { kind: 'other', launch: 'script', close: 'started', running: 'restart' }
}

/** The running game process to go on with: the only one, or the only one with a window. Anything else is ambiguous. */
function borrowable<T extends { windowHandle?: number }>(rows: T[]): T | undefined {
  const visible = rows.filter(row => row.windowHandle)
  if (visible.length > 1 || !visible.length && rows.length > 1) throw new Error('找到多个同名的游戏进程，无法确定要继续使用哪一个。请关闭多余的，或将「游戏已在运行时」改为关闭后重新打开')
  return visible[0] ?? rows[0]
}

/** How long closed processes get to disappear before the run gives up on starting the program again. */
const restartSeconds = 15

/** Ends every running process of the program and waits until they are gone, so the run starts from a fresh one. */
async function closeRunning(runtime: EnvironmentHost, executable: string, name: string, signal: AbortSignal, logger: RunLogger) {
  const rows = await runtime.desktop(executable, signal)
  if (!rows.length) return
  if (!runtime.terminate) throw new Error('当前主机无法结束游戏进程')
  logger.info(`游戏 ${name} 已在运行，关闭后重新打开`)
  for (const row of rows) await runtime.terminate(row.pid, signal)
  const deadline = Date.now() + restartSeconds * 1000
  while ((await runtime.desktop(executable, signal)).length) {
    if (Date.now() >= deadline) throw new Error(`游戏 ${name} 未能关闭，请手动关闭后重试，或将「游戏已在运行时」改为继续使用`)
    await runtime.pause(500, signal)
  }
}

/** The adapter's exit grace for this run in whole seconds, clamped to 0..3600. */
function exitGrace(targets: AdapterTargets, script: Readonly<Script>) {
  const raw = typeof targets.exitGraceSeconds === 'function' ? targets.exitGraceSeconds(script) : targets.exitGraceSeconds
  const seconds = Math.round(Number(raw))
  return Number.isFinite(seconds) ? Math.min(Math.max(seconds, 0), 3600) : 0
}

async function workingDirectory(parts: EnvironmentParts, section: 'emulators' | 'games', profile: Pick<TargetProfile, 'id' | 'cwd'>) {
  if (profile.cwd || !parts.files) return profile.cwd
  return parts.files.forPlugin('environment').data(section, createHash('sha256').update(profile.id).digest('hex'))
}

/** Keys that keep two runs from using the same script program, emulator instance, ADB device, game or cloud service at once. */
export function resourceKeys(script: Script, installations?: InstallationRegistry): string[] {
  const installation = script.installation
  const program = installation ? [`installation:${installation.id}`, `path:${installations?.root(installation) ?? installation.path}`] : []
  const plan = planOf(script)
  if (plan.kind === 'other') return program
  const { emulator, game } = plan
  const managed = managedEmulator(emulator?.kind)
  const android = game?.platform === 'android' ? game : undefined
  const address = connection(emulator, game).address
  const desktop = game?.platform === 'pc' ? [game.command, gameExecutable(game)] : []
  const keys = [emulator && !managed && `target:emulator:${emulator.id}`, game && !(managed && android) && `target:game:${game.id}`,
    managed && plan.instance !== undefined && emulator?.command && `target:${emulatorKey({ ...emulator, instanceIndex: Number(plan.instance) })}`,
    address && `adb:${address.toLowerCase()}`, ...desktop.map(executable => executable && `target:desktop:${desktopKey(executable)}`),
    game?.platform === 'pc' && game.launcher === 'starward' && game.gameBiz && `target:starward:${game.gameBiz}`,
    game?.platform === 'cloud' && game.service && `target:cloud:${game.service}`]
  return [...new Set([...program, ...keys.filter((key): key is string => Boolean(key))])]
}

/**
 * The「更新脚本程序」stage: installs an update of the script's program when it asks for updates before runs. A failed
 * update keeps the installed version and the run goes on; only cancelling the run stops it.
 */
async function updateInstallation(parts: EnvironmentParts, script: Script, options: TargetRunOptions) {
  const snapshot = script.installation
  const registry = parts.installations
  const installation = snapshot && registry?.get(snapshot.id)
  if (!snapshot || !registry || !installation || !installation.update.beforeRun || installation.update.source === 'none') return
  const logger = runLogger(options)
  options.report?.('installation', 'started')
  const signal = timed(options.signal, 30 * 60)
  try {
    const result = await registry.update(installation.id, { signal, log: options.log, logger, claimed: true })
    if (result.updated && result.to && !Object.isFrozen(snapshot)) snapshot.version = result.to
    const message = result.updated ? `已更新到 ${result.to}` : result.reason ?? '已是最新版本'
    if (!result.updated) logger.info(`脚本程序 ${installation.name}：${message}`)
    options.report?.('installation', 'completed', message)
  } catch (error) {
    if (options.signal.aborted) {
      options.report?.('installation', 'cancelled')
      throw options.signal.reason
    }
    const message = signal.aborted ? '更新超时' : error instanceof Error ? error.message : String(error)
    logger.warn(`脚本程序 ${installation.name} 更新失败，沿用当前版本继续运行：${message}`)
    options.report?.('installation', 'failed', message)
  }
}

/** Starts the planned emulator and game or goes on with running ones, and closes them by the plan's policy when the run ends. */
export async function prepareEnvironment(parts: EnvironmentParts, script: Script, options: TargetRunOptions, declaration?: AdapterTargets): Promise<PreparedTargets> {
  const targets = declaration ?? adapterTargets(undefined)
  const logger = runLogger(options)
  await updateInstallation(parts, script, options)
  const plan = planOf(script)
  const emulator = plan.kind === 'emulator' ? plan.emulator : undefined
  const game = plan.kind === 'other' ? undefined : plan.game
  const target = connection(emulator, game)
  const runtime = parts.host
  // Emulator, Android app and cloud provider cleanup, unwound in reverse.
  const undo: Cleanup[] = []
  // Desktop game state for the close policy.
  const desktop = { executable: game ? gameExecutable(game) : undefined, launched: [] as HostProcess[], owned: new Set<number>(), borrowed: undefined as number | undefined,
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
      logger.info(`等待游戏自行退出，最多 ${grace} 秒`)
      while (Date.now() < deadline && tracked(await listed()).length) await runtime.pause(1000, signal)
    }
    const errors = await failures(desktop.launched.splice(0).reverse().map(process => process.close))
    const rows = await listed().catch(error => { errors.push(error); return [] })
    // 'started' never reaches a borrowed process: only those this run launched, or that appeared during a script launch.
    const victims = plan.close === 'always' ? rows : desktop.before ? rows.filter(row => !desktop.before!.has(row.pid))
      : rows.filter(row => desktop.owned.has(row.pid))
    if (victims.length && !runtime.terminate) errors.push(new Error('当前主机无法结束游戏进程'))
    else errors.push(...await failures(victims.map(row => () => runtime.terminate!(row.pid, signal))))
    if (victims.length) logger.info(`已关闭游戏 ${game.name}`)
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
      if (!handed) logger.info(`${label}已就绪 · ${profile.name}`)
      options.report?.(name, handed ? 'delegated' : 'completed', handed)
      return result
    } catch (error) {
      const cause = options.signal.aborted ? options.signal.reason : signal.aborted ? new Error(`${label}就绪超时`) : error
      const message = cause instanceof Error ? cause.message : String(cause)
      logger[options.signal.aborted ? 'info' : 'warn'](`${label}${options.signal.aborted ? '已取消' : '准备失败'} · ${profile.name}：${message}`)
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
      if (parts.emulators.managedBusy(emulator)) throw new Error('所选模拟器正在进行实例维护')
      if (managedEmulator(emulator.kind)) {
        const driver = parts.emulators.requireDriver(emulator.kind)
        if (plan.instance === undefined) throw new Error(`模拟器配置「${emulator.name}」未选择实例`)
        Object.assign(target, await driver.prepare({ profile: emulator, index: plan.instance, command: driver.command(emulator.command), host: runtime,
          signal, undo, options, close: plan.close, probeAdb: (connection, request) => new Android(connection, runtime).ready(request) }))
        return
      }
      const android = new Android(target, runtime)
      await android.connect(signal)
      const initial = await android.status(signal)
      let process: HostProcess | undefined
      if (initial === 'absent' && android.address === emulator.address && emulator.command) {
        process = await runtime.start(emulator.command, emulator.args ?? [], await workingDirectory(parts, 'emulators', emulator), signal)
        if (plan.close !== 'never') undo.push(process.close)
        logger.info(`已启动模拟器 ${emulator.name}`)
      } else if (initial !== 'absent') {
        logger.info(`正在使用现有模拟器 ${emulator.name}`)
        const command = android.address === emulator.address ? emulator.command : undefined
        // Without a program of its own the address may be a real device, which is never closed.
        if (plan.close === 'always' && command && runtime.terminate) undo.push(async () => {
          const cleanup = AbortSignal.timeout(40000)
          for (const row of await runtime.desktop(command, cleanup)) await runtime.terminate!(row.pid, cleanup)
        })
      } else throw new Error('ADB 目标当前不在线，请启动设备或为此地址配置模拟器前台程序')
      if (initial !== 'ready') await waitReady(async () => await android.ready(signal) ? true : undefined, signal, runtime, process)
    })
    reachedGame = true
    await stage('game', game, async signal => {
      if (!game || game.enabled === false) throw new Error('所选游戏不存在或已停用')
      if (game.platform === 'android') {
        appStarted = await prepareAndroidGame(game, target, !!emulator, runtime, signal, undo, options, plan.close)
        desktop.settled = appStarted
        // The version is read along the way; a failure leaves the stored one.
        const pkg = androidPackage(game.packageName)
        if (pkg) await new Android(target, runtime).packageVersion(pkg, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
          .then(version => { if (version) return parts.games.recordVersion(game.id, version) }).catch(() => {})
        return
      }
      if (game.platform === 'cloud') {
        if (plan.launch === 'script') return
        const provider = parts.games.cloudProvider(game.service)
        if (!provider) throw new Error(`云游戏「${parts.games.cloudLabel(game.service)}」没有可用的启动插件`)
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
        if (executable && ['win32', 'linux'].includes(runtime.platform)) {
          if (plan.running === 'restart') await closeRunning(runtime, executable, game.name, signal, logger)
          desktop.before = new Set((await runtime.desktop(executable, signal)).map(row => row.pid))
        }
        return
      }
      if (!['win32', 'linux'].includes(runtime.platform)) throw new Error('当前主机不支持受管桌面游戏')
      const waitWindow = game.waitForWindow === true || await targets.window?.(script) === true
      if (waitWindow && runtime.platform !== 'win32') throw new Error('窗口就绪检查仅适用于 Windows')
      const windowOf = (pid: number) => waitReady(async () => (await runtime.desktop(executable!, signal)).find(item => item.pid === pid)?.windowHandle || undefined, signal, runtime)
      const link = game.launcher === 'starward' ? 'Starward' : game.launcher === 'url' ? '启动链接' : undefined
      if (link && (runtime.platform !== 'win32' || !runtime.openUrl)) throw new Error(`通过${link === 'Starward' ? ' Starward ' : link}启动游戏仅适用于 Windows`)
      if (game.launcher === 'url' && !executable) throw new Error('请在游戏配置中填写游戏进程')
      if (!link && (!game.command || !isAbsolute(game.command))) throw new Error('请为桌面游戏选择绝对可执行文件路径')
      if (plan.running === 'restart') await closeRunning(runtime, executable!, game.name, signal, logger)
      const running = borrowable(await runtime.desktop(executable!, signal))
      if (running) {
        logger.info(`正在使用现有游戏 ${game.name}`)
        desktop.borrowed = running.pid
        gameProcess = { pid: running.pid, windowHandle: waitWindow && !running.windowHandle ? await windowOf(running.pid) : running.windowHandle || undefined, started: false }
        return
      }
      if (link) {
        await targets.beforeLaunch?.(plan, { ...options, signal, executionTarget: script.executionTarget })
        desktop.before = new Set()
        await runtime.openUrl!(game.launcher === 'url' ? launchUrl(game.url).url : starwardLaunchUri(game.gameBiz, game.installPath), signal)
        logger.info(`已请求${link === 'Starward' ? ' Starward ' : '通过启动链接'}启动游戏 · ${game.name}`)
        desktop.settled = true
        if (!waitWindow && game.launcher === 'starward') return
        const found = await waitReady(async () => {
          const rows = (await runtime.desktop(executable!, signal)).filter(item => !waitWindow || item.windowHandle)
          if (rows.length > 1) throw new Error('找到多个同名的游戏进程，无法确定本轮启动的实例')
          return rows[0]
        }, signal, runtime)
        desktop.before = undefined
        desktop.owned.add(found.pid)
        gameProcess = { pid: found.pid, windowHandle: found.windowHandle || undefined, started: true }
        return
      }
      const prepared = await targets.beforeLaunch?.(plan, { ...options, signal, executionTarget: script.executionTarget })
      if (prepared?.args) args = textList(prepared.args)
      const launcher = !!game.windowExecutable && desktopKey(game.windowExecutable) !== desktopKey(game.command!)
      const process = await runtime.start(game.command!, args, await workingDirectory(parts, 'games', game), signal)
      desktop.launched.push(process)
      logger.info(`已启动桌面游戏 ${game.name}`)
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
      logger.info(`等待游戏就绪 ${Math.min(settle, 300)} 秒`)
      await runtime.pause(Math.min(settle, 300) * 1000, options.signal)
    }
    const env = adbEnvironment(target.adbServerPort)
    const prepared = env ? { ...script, env: { ...script.env, ...env } } : script
    return { script: prepared, target: runTarget(plan, target, { args, process: gameProcess, session, appStarted, identity: game && parts.games.identity(game) }), close }
  } catch (error) {
    try { await close('error') } catch (cleanup) { logger.warn(`模拟器或游戏清理失败：${errorText(cleanup)}`) }
    if (!reachedGame) options.report?.('game', 'skipped', '模拟器准备未完成')
    throw error
  }
}

/** Starts the Android app unless it already runs, and returns whether this run started it. */
async function prepareAndroidGame(game: GameProfile, target: Connection, emulatorReady: boolean, runtime: EnvironmentHost,
  signal: AbortSignal, undo: Cleanup[], options: TargetRunOptions, close: TargetPlan['close']): Promise<boolean> {
  const logger = runLogger(options)
  const pkg = androidPackage(game.packageName)
  const activity = pkg ? androidActivity(game.activity) : undefined
  const android = new Android(target, runtime)
  if (!emulatorReady && !await android.ready(signal)) throw new Error('游戏的 ADB 设备尚未就绪')
  if (!pkg) return false
  const user = await android.currentUser(signal)
  /** Stops the app whoever started it. */
  const stopAny = async () => {
    const result = await android.run(['shell', 'am', 'force-stop', '--user', user ?? 'current', pkg], AbortSignal.timeout(8000))
    if (result.code) throw new Error('无法停止安卓游戏')
    logger.info(`已关闭游戏 ${game.name}`)
  }
  if ((await android.pids(pkg, signal)).length) {
    logger.info(`正在使用现有游戏 ${game.name}`)
    if (close === 'always') undo.push(stopAny)
    return false
  }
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
  logger.info(`${borrowed ? '正在使用现有游戏' : '已请求启动游戏'} ${game.name}`)
  let ownedIdentity = ''
  if (close === 'always') undo.push(stopAny)
  else if (!borrowed && close !== 'never') undo.push(async () => {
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
  if (close === 'started' && !borrowed && (!user || !ownedIdentity)) logger.warn('设备未提供可核验的游戏进程或用户标识，收尾时将保留该进程')
  return !borrowed
}

const absolute = (path: string | undefined) => path && isAbsolute(path) ? path : undefined

function runTarget(plan: TargetPlan, adb: Connection, state: { args: string[]; process?: TargetProcess; session?: Record<string, unknown>; appStarted: boolean; identity?: GameIdentity }): RunTarget {
  const identity = state.identity ? { identity: state.identity } : {}
  const { emulator, game } = plan
  if (plan.kind === 'emulator') {
    if (!adb.address) throw new Error('请选择模拟器或为安卓游戏配置唯一 ADB 地址')
    const env = adbEnvironment(adb.adbServerPort)
    return { kind: 'emulator', adb: { serial: adb.address, adbPath: adb.adbPath, ...(adb.adbServerPort !== undefined ? { serverPort: adb.adbServerPort } : {}), ...(env ? { env } : {}) },
      ...(emulator ? { emulator: { id: emulator.id, name: emulator.name, driver: emulator.kind ?? 'adb', ...(plan.instance !== undefined ? { instance: plan.instance } : {}) } } : {}),
      ...(game ? { app: { gameId: game.id, name: game.name, packageName: game.packageName, activity: game.activity, ...identity, started: state.appStarted } } : {}) }
  }
  if (plan.kind === 'pc' && game) {
    return { kind: 'pc', launch: plan.launch, close: plan.close, game: { id: game.id, name: game.name, launcher: game.launcher ?? 'exe',
      // Links know the game only by its process; a bare name is no program a script could start.
      executable: game.launcher === 'starward' || game.launcher === 'url' ? absolute(gameExecutable(game)) : game.command, args: [...state.args], cwd: game.cwd,
      windowExecutable: game.windowExecutable, installPath: game.installPath, gameBiz: game.gameBiz, url: game.url, ...identity }, ...(state.process ? { process: state.process } : {}) }
  }
  if (plan.kind === 'cloud' && game) {
    return { kind: 'cloud', launch: plan.launch, close: plan.close, game: { id: game.id, name: game.name, service: game.service ?? '', executable: game.command, args: [...state.args], ...identity },
      ...(state.process ? { process: state.process } : {}), ...(state.session ? { session: state.session } : {}) }
  }
  return { kind: 'other' }
}
