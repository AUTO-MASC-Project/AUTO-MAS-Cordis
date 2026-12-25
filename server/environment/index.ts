import type { Context } from 'cordis'
import { optionalText } from '../adapters.ts'
import type { Runner, Script } from '../execution.ts'
import type { MasFiles } from '../files.ts'
import type { AdapterTargets } from '../adapters.ts'
import type { PreparedTargets, TargetRunOptions } from '../run-lifecycle.ts'
import type { MasDatabase } from '../database.ts'
import { database as getDatabase, type Feature } from '../features.ts'
import type { UiRegistry } from '../ui.ts'
import type { FieldSecrets } from '../field-secrets.ts'
import type { MirrorChyan } from '../mirrorchyan.ts'
import { Android, androidPackage } from './android.ts'
import { EmulatorRegistry, managedEmulator } from './emulators.ts'
import { instanceIndex } from './managed-instance.ts'
import { GameRegistry } from './games.ts'
import { host as defaultHost, type EnvironmentHost } from './host.ts'
import { installationSection } from './installation-pages.ts'
import { InstallationRegistry, type InstallationServices } from './installations.ts'
import { editorAccess, emulatorSection, gameSection, profileAccess, profileSection } from './pages.ts'
import { prepareEnvironment, resourceKeys } from './prepare.ts'

export type { EmulatorConnection } from './connection.ts'
export type {
  EmulatorAction, EmulatorDiscoveryRules, EmulatorDriver, EmulatorInstance, EmulatorMaintenance, EmulatorOperation, EmulatorPrepareContext,
  EmulatorProfile, TargetProfile,
} from './emulators.ts'
export { cloudServices, gameExecutable } from './games.ts'
export type { CloudProvider, GamePlatform, GameProfile, TargetPlan } from './games.ts'
export type { Cleanup, CommandResult, DesktopProcess, EnvironmentHost, HostProcess } from './host.ts'
export type { InstanceControl } from './managed-instance.ts'
export type {
  CatalogEntry, InstallArtifact, InstallContext, Installation, InstallationAction, InstallationCheck, InstallationProvider, InstallationSnapshot, InstallationUpdate,
  UpdateResult, UpdateSource,
} from './installations.ts'
export type { GithubAsset, GithubRelease, GithubResource } from './github.ts'
export { EmulatorRegistry, GameRegistry, InstallationRegistry }

/** Service `mas.environment`: emulators, games, script programs and the preparation that runs before every hosted script. */
export class Environment {
  readonly emulators: EmulatorRegistry
  readonly games: GameRegistry
  readonly installations: InstallationRegistry
  private readonly host: EnvironmentHost
  private readonly files?: MasFiles

  /** Loads the profiles and installations for synchronous reads. Call `dispose` when done. */
  static async open(database: MasDatabase, options: { host?: EnvironmentHost; files?: MasFiles; services?: InstallationServices } = {}) {
    const host = options.host ?? defaultHost
    const parts: { dispose(): void }[] = []
    try {
      const emulators = await EmulatorRegistry.open(database, host)
      parts.push(emulators)
      const games = await GameRegistry.open(database)
      parts.push(games)
      const installations = await InstallationRegistry.open(database, options.services ?? { mirrorchyan: () => undefined, revealCdk: async () => undefined }, { files: options.files })
      return new Environment(emulators, games, installations, host, options.files)
    } catch (error) {
      for (const part of parts) part.dispose()
      throw error
    }
  }

  /** Prefer `Environment.open`. Takes ownership of the registries. */
  constructor(emulators: EmulatorRegistry, games: GameRegistry, installations: InstallationRegistry, host: EnvironmentHost = defaultHost, files?: MasFiles) {
    this.host = host
    this.files = files
    this.emulators = emulators
    this.games = games
    this.installations = installations
  }

  dispose() {
    this.emulators.dispose()
    this.games.dispose()
    this.installations.dispose()
  }

  /**
   * Updates the script program (`script.installation`) when it asks for updates before runs, then starts or borrows
   * the planned emulator and game (`script.target`) and closes them by the plan's policy when the run ends.
   * `place` puts the programs somewhere other than this desktop, such as the Windows desktop session.
   */
  prepare(script: Script, options: TargetRunOptions, declaration?: AdapterTargets,
    place: (host: EnvironmentHost) => EnvironmentHost = host => host): Promise<PreparedTargets> {
    return prepareEnvironment({ emulators: this.emulators, games: this.games, installations: this.installations, host: place(this.host), files: this.files },
      script, options, declaration)
  }

  /**
   * Reads an Android game's version over ADB from its own address, or from the running emulator it is set on. The
   * device must be online; the version is stored with the game.
   */
  async readGameVersion(id: string, signal = AbortSignal.timeout(15_000)) {
    const game = this.games.get(id)
    if (!game) throw new Error('游戏配置不存在')
    const pkg = androidPackage(game.packageName)
    if (game.platform !== 'android' || !pkg) throw new Error('只有填写了应用包名的安卓游戏可以读取版本')
    const emulator = this.emulators.list().find(item => !managedEmulator(item.kind) && item.address && item.address === game.address)
    const address = optionalText(game.address) || optionalText(emulator?.address)
    if (!address) throw new Error('请为安卓游戏填写 ADB 地址；使用托管模拟器时，版本会在下次运行时读取')
    const android = new Android({ address, adbPath: optionalText(game.adbPath) || optionalText(emulator?.adbPath) || 'adb' }, this.host)
    if (!await android.ready(signal)) throw new Error('ADB 设备未连接或尚未开机')
    const version = await android.packageVersion(pkg, signal)
    if (!version) throw new Error(`设备上没有安装 ${pkg}`)
    await this.games.recordVersion(id, version)
    return version
  }

  /** Keys that keep two runs from using the same emulator instance, ADB device, game or cloud service at once. */
  resourceKeys(script: Script) { return resourceKeys(script, this.installations) }
}

export function createEnvironmentFeature(files?: MasFiles): Feature {
  return { id: 'environment', name: '运行环境', description: '管理模拟器、游戏和脚本程序，并在托管运行前准备它们', required: true, component: {
    inject: ['mas.database', 'mas.ui'],
    provide: ['mas.environment'], async apply(ctx: Context) {
      const database = getDatabase(ctx)
      const services: InstallationServices = {
        mirrorchyan: () => ctx.get('mas.mirrorchyan') as MirrorChyan | undefined,
        async revealCdk(installation) {
          const secrets = ctx.get('mas.field-secrets') as FieldSecrets | undefined
          return secrets?.reveal(installation.update.cdk, { kind: 'installation', id: installation.id }, 'cdk')
        },
        claim(installation) {
          const runner = ctx.get('mas.runner') as Runner | undefined
          return runner?.claim([`installation:${installation.id}`, `path:${environment.installations.root(installation)}`], '脚本程序正在被运行中的任务使用')
            ?? (() => {})
        },
        idle() {
          const runner = ctx.get('mas.runner') as Runner | undefined
          return !runner?.busy()
        },
      }
      const environment = await Environment.open(database, { files, services })
      ctx.effect(() => () => environment.dispose())
      ctx.provide('mas.environment', environment)
      // Programs set to update daily are looked at once an hour; each is asked at most once a day.
      const daily = () => { environment.installations.autoUpdate(Date.now()).catch(error => ctx.logger('environment').warn(error)) }
      const startup = setTimeout(daily, 60_000)
      const hourly = setInterval(daily, 3_600_000)
      ctx.effect(() => () => { clearTimeout(startup); clearInterval(hourly) })
      const { emulators } = environment
      const ui = ctx.get('mas.ui') as UiRegistry
      // The instance select of the emulator profile editor; its sourceBy field is `<driver>:command`.
      ui.optionSource(ctx, 'emulators.form-instances', {
        access: profileAccess, cache: false,
        async resolve(context) {
          const key = Object.keys(context.values).find(name => name.endsWith(':command'))
          const command = key ? optionalText(context.values[key]) : ''
          if (!key || !command) return []
          const selected = context.selected?.map(value => instanceIndex(value)).find(value => value !== undefined)
          return emulators.instanceOptions(key.slice(0, -':command'.length), command, selected)
        },
      })
      ui.scope(ctx, undefined, {
        'emulators.maintenance': input => emulators.maintenanceOf(input.emulatorId),
        'emulators.discovery': () => emulators.discovery(),
        'emulators.screenshot': input => emulators.screenshot(input),
      }, {
        'emulators.inspect': input => emulators.inspect(input.emulatorId),
        'emulators.import': input => emulators.importDiscovered(input.ids),
        'emulators.operate': input => emulators.operate(input, ctx.get('mas.runner') as Runner | undefined),
        'games.read-version': input => environment.readGameVersion(optionalText(input.id)),
      }, { level: profileAccess, actions: { 'emulators.import': editorAccess } })
      // Both sections belong to this plugin, so its detail page shows them as one panel.
      const sections = [...[emulatorSection(emulators), gameSection(environment.games)].map(section => profileSection(ctx, database, section)),
        installationSection(ctx, database, environment.installations)]
      // One page holds all three sections as tabs (`?tab=emulators|games|installations`); editors are sub-routes.
      ui.scope(ctx, {
        id: 'environment', path: '/environment', view: 'builtin:environment', title: '运行环境', icon: 'environment',
        description: '管理模拟器、游戏和脚本程序，查看版本并管理脚本程序的更新。', components: sections.flatMap(section => section.components),
      }, {}, {}, { level: profileAccess })
      ui.panel(ctx, 'environment', sections.flatMap(section => section.components),
        Object.assign({}, ...sections.map(section => section.queries)), Object.assign({}, ...sections.map(section => section.actions)),
        { level: profileAccess, actions: Object.fromEntries(['emulators.save', 'emulators.remove', 'games.save', 'games.remove', 'installations.save',
          'installations.install', 'installations.remove'].map(name => [name, editorAccess])) })
    },
  } }
}
