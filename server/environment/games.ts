import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { TargetClose, TargetKind } from '../adapters.ts'
import type { TargetRunOptions } from '../run-lifecycle.ts'
import type { DatabaseMirror, MasDatabase, Row } from '../database.ts'
import type { EmulatorProfile } from './emulators.ts'
import { fileVersion } from './file-version.ts'
import { starwardExecutable } from './starward.ts'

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
  /** Runs using this game take place in the Windows desktop session (docs/contracts/targets.md §2.8). */
  desktopSession?: boolean
  gameBiz?: string; installPath?: string
  /** Version last read from the device (Android); desktop versions are read from the files when listed. */
  version?: string; versionAt?: number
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

/** The game's own process on the desktop: `windowExecutable` when set, else the started program or Starward's game file. */
export function gameExecutable(game: GameProfile) {
  if (game.platform !== 'pc') return undefined
  if (game.launcher === 'starward') return game.windowExecutable || (game.installPath ? starwardExecutable(game.gameBiz, game.installPath) : undefined)
  return game.windowExecutable || game.command
}

export class GameRegistry {
  private readonly database: MasDatabase
  private readonly profiles: DatabaseMirror<'games'>
  private readonly clouds = new Map<string, CloudProvider>()

  /** Loads the game profiles for synchronous reads. Call `dispose` when done. */
  static async open(database: MasDatabase) {
    return new GameRegistry(database, await database.mirror('games'))
  }

  /** Prefer `GameRegistry.open`. Takes ownership of `profiles`. */
  constructor(database: MasDatabase, profiles: DatabaseMirror<'games'>) {
    this.database = database
    this.profiles = profiles
  }

  get(id: string) { return this.profiles.get(id) }
  list() { return this.profiles.list() }
  dispose() { this.profiles.dispose() }

  async recordVersion(id: string, version: string) {
    const current = this.get(id)
    if (current && current.version !== version) await this.database.put('games', { ...current, version, versionAt: Date.now() })
  }

  /**
   * Version of a game. Desktop games: `game_version` from the `config.ini` beside the game (HoYoverse layout,
   * Starward install directory), otherwise the executable's version resource. Android: the version stored by the last
   * run or refresh. Undefined for cloud games and when nothing can be read.
   */
  async version(game: GameProfile): Promise<string | undefined> {
    if (game.platform === 'android') return game.version
    if (game.platform !== 'pc') return undefined
    const executable = [gameExecutable(game), game.launcher === 'starward' ? undefined : game.command].find(path => path && isAbsolute(path))
    for (const directory of [game.launcher === 'starward' ? game.installPath : undefined, executable && dirname(executable)]) {
      if (!directory) continue
      const ini = await readFile(join(directory, 'config.ini'), 'utf8').catch(() => '')
      const found = /^\s*game_version\s*=\s*([^\s;#]{1,64})\s*$/mu.exec(ini)?.[1]
      if (found) return found
    }
    return executable ? fileVersion(executable) : undefined
  }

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
}
