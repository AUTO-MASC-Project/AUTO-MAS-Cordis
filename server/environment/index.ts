import type { Context } from 'cordis'
import { optionalText } from '../adapters.ts'
import type { Runner, Script } from '../execution.ts'
import type { Feature } from '../features.ts'
import type { MasFiles } from '../files.ts'
import type { AdapterTargets } from '../adapters.ts'
import type { PreparedTargets, TargetRunOptions } from '../run-lifecycle.ts'
import type { Store } from '../storage.ts'
import type { UiRegistry } from '../ui.ts'
import type { FieldSecrets } from '../field-secrets.ts'
import type { MirrorChyan } from '../mirrorchyan.ts'
import { EmulatorRegistry } from './emulators.ts'
import { GameRegistry } from './games.ts'
import { host as defaultHost, type EnvironmentHost } from './host.ts'
import { installationSection } from './installation-pages.ts'
import { InstallationRegistry, type InstallationServices } from './installations.ts'
import { emulatorSection, gameSection, profileAccess, profileSection } from './pages.ts'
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
  InstallArtifact, InstallContext, Installation, InstallationAction, InstallationCheck, InstallationProvider, InstallationSnapshot, InstallationUpdate,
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

  constructor(store: Store, options: { host?: EnvironmentHost; files?: MasFiles; services?: InstallationServices } = {}) {
    this.host = options.host ?? defaultHost
    this.files = options.files
    this.emulators = new EmulatorRegistry(store, this.host)
    this.games = new GameRegistry(store)
    this.installations = new InstallationRegistry(store, options.services ?? { mirrorchyan: () => undefined, revealCdk: async () => undefined }, { files: options.files })
  }

  /**
   * Updates the script program (`script.installation`) when it asks for updates before runs, then starts or borrows
   * the planned emulator and game (`script.target`) and closes them by the plan's policy when the run ends.
   */
  prepare(script: Script, options: TargetRunOptions, declaration?: AdapterTargets): Promise<PreparedTargets> {
    return prepareEnvironment({ emulators: this.emulators, games: this.games, installations: this.installations, host: this.host, files: this.files },
      script, options, declaration)
  }

  /** Keys that keep two runs from using the same emulator instance, ADB device, game or cloud service at once. */
  resourceKeys(script: Script) { return resourceKeys(script, this.installations) }
}

export function createEnvironmentFeature(files?: MasFiles): Feature {
  return { id: 'environment', name: '运行环境', description: '管理模拟器、游戏和脚本程序，并在托管运行前准备它们', required: true, component: {
    inject: ['mas.storage-core', 'mas.ui'],
    provide: ['mas.environment'], apply(ctx: Context) {
      const store = ctx.get('mas.storage-core') as Store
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
      }
      const environment = new Environment(store, { files, services })
      ctx.provide('mas.environment', environment)
      const { emulators } = environment
      const ui = ctx.get('mas.ui') as UiRegistry
      ui.optionSource(ctx, 'emulators.instances', {
        // Listing instances starts the emulator manager's command line, so the list is kept for half a minute.
        cache: { key: context => optionalText(context.values.emulatorId), ttl: 30_000 },
        resolve: context => emulators.instances(optionalText(context.values.emulatorId)),
      })
      ui.scope(ctx, undefined, {
        'emulators.maintenance': input => emulators.maintenanceOf(input.emulatorId),
        'emulators.discovery': () => emulators.discovery(),
        'emulators.screenshot': input => emulators.screenshot(input),
      }, {
        'emulators.inspect': input => emulators.inspect(input.emulatorId),
        'emulators.import': input => emulators.importDiscovered(input.ids),
        'emulators.operate': input => emulators.operate(input, ctx.get('mas.runner') as Runner | undefined),
      }, { capability: 'workspace.manage' })
      // Both sections belong to this plugin, so its detail page shows them as one panel.
      const sections = [...[emulatorSection(emulators), gameSection(environment.games)].map(section => profileSection(ctx, store, section)),
        installationSection(ctx, store, environment.installations)]
      ui.panel(ctx, 'environment', sections.flatMap(section => section.components),
        Object.assign({}, ...sections.map(section => section.queries)), Object.assign({}, ...sections.map(section => section.actions)), profileAccess)
    },
  } }
}
