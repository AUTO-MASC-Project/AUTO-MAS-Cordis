import type { Context } from 'cordis'
import { optionalText } from '../adapters.ts'
import type { Runner, Script } from '../execution.ts'
import type { MasFiles } from '../files.ts'
import type { AdapterTargets } from '../adapters.ts'
import type { PreparedTargets, TargetRunOptions } from '../run-lifecycle.ts'
import type { MasDatabase } from '../database.ts'
import { database as getDatabase, owned, type Feature } from '../features.ts'
import type { UiRegistry } from '../ui.ts'
import type { FieldSecrets } from '../field-secrets.ts'
import type { MirrorChyan } from '../mirrorchyan.ts'
import { network } from '../network.ts'
import { Android, androidPackage } from './android.ts'
import { EmulatorRegistry, managedEmulator } from './emulators.ts'
import { instanceIndex } from './managed-instance.ts'
import { GameRegistry } from './games.ts'
import { host as defaultHost, type EnvironmentHost } from './host.ts'
import { installationSection } from './installation-pages.ts'
import { InstallationRegistry, type InstallationServices } from './installations.ts'
import { editorAccess, emulatorSection, gameSection, profileAccess, profileSection } from './pages.ts'
import { prepareEnvironment, resourceKeys } from './prepare.ts'
import { textParams } from '../operations.ts'
import { Schema } from '../schema.ts'

export type { EmulatorConnection } from './connection.ts'
export type {
  EmulatorAction, EmulatorDiscoveryRules, EmulatorDriver, EmulatorInstance, EmulatorMaintenance, EmulatorOperation, EmulatorPrepareContext,
  EmulatorProfile, TargetProfile,
} from './emulators.ts'
export { cloudServices, gameExecutable } from './games.ts'
export type { GameDefinition, GameIdentity } from './game-catalog.ts'
export type { CloudProvider, GamePlatform, GameProfile, TargetPlan } from './games.ts'
export type { Cleanup, CommandResult, DesktopProcess, EnvironmentHost, HostProcess } from './host.ts'
export type { InstanceControl } from './managed-instance.ts'
export type {
  CatalogEntry, Installation, InstallationAction, InstallationCheck, InstallationProvider, InstallationSnapshot, InstallationUpdate, UpdateResult,
} from './installations.ts'
export { releaseInstaller, releaseUpdater } from './release-updater.ts'
export type {
  CdkCheck, InstallArtifact, InstallContext, InstallationUpdater, ReleaseUpdaterOptions, UpdateCheck, UpdateContext, UpdateSource, UpdateWorkContext,
} from './release-updater.ts'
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
      const installations = await InstallationRegistry.open(database, options.services ?? { mirrorchyan: () => undefined,
        network() { throw new Error('没有提供网络服务') }, revealCdk: async () => undefined }, { files: options.files, host })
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

  /** 后台的安装和更新停下后才返回。 */
  dispose() {
    this.emulators.dispose()
    this.games.dispose()
    return this.installations.dispose()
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

const toggleParams = Schema.object({ id: Schema.string().required().description('配置 ID'), value: Schema.boolean().description('启用') })

export function createEnvironmentFeature(files?: MasFiles): Feature {
  return { id: 'environment', name: '运行环境', description: '管理模拟器、游戏和脚本程序，并在托管运行前准备它们', required: true, component: {
    inject: ['mas.database', 'mas.ui', 'mas.network'],
    want: ['mas.mirrorchyan', 'mas.field-secrets', 'mas.runner'],
    provide: ['mas.environment'], async apply(ctx: Context) {
      const database = getDatabase(ctx)
      const services: InstallationServices = {
        mirrorchyan: () => ctx.get('mas.mirrorchyan') as MirrorChyan | undefined,
        network: () => network(ctx),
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
      const environment: Environment = await owned(ctx, () => Environment.open(database, { files, services }), opened => opened.dispose())
      ctx.provide('mas.environment', environment)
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
      }, { level: profileAccess, actions: { 'emulators.import': editorAccess }, operations: {
        'emulators.maintenance': { name: '查看模拟器实例', description: '实例列表、运行状态，以及这种模拟器支持的管理操作（actions 里的 id）。', params: textParams({ emulatorId: '模拟器配置 ID' }) },
        'emulators.discovery': { name: '查看模拟器搜索结果' },
        'emulators.screenshot': { name: '模拟器截图', params: textParams({ emulatorId: '模拟器配置 ID' }, { index: '实例编号' }), output: 'PNG 图片' },
        'emulators.inspect': { name: '检查模拟器', params: textParams({ emulatorId: '模拟器配置 ID' }) },
        'emulators.import': { name: '登记搜索到的模拟器', params: Schema.object({ ids: Schema.array(Schema.string()).required().description('搜索结果的 ID') }) },
        'emulators.operate': { name: '管理模拟器实例', description: '启动、关闭、设置、新建、安装应用或删除实例，可用的操作见「查看模拟器实例」。删除的实例不能恢复。', effect: 'destructive',
          params: Schema.object({ emulatorId: Schema.string().required().description('模拟器配置 ID'), operation: Schema.string().required().description('操作 ID'), index: Schema.string().description('实例编号'),
            indices: Schema.array(Schema.string()).description('operation 为 set 时一次设置多个实例') }) },
        'games.read-version': { name: '读取游戏版本', params: textParams({ id: '游戏配置 ID' }) },
      } })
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
        { level: profileAccess, forms: Object.assign({}, ...sections.map(section => section.forms)), operations: {
          'emulators.list': { name: '列出模拟器配置' }, 'games.list': { name: '列出游戏配置' }, 'installations.list': { name: '列出脚本程序', description: '已登记的脚本程序、版本和更新状态。' },
          'emulators.toggle': { name: '启停模拟器配置', params: toggleParams }, 'games.toggle': { name: '启停游戏配置', params: toggleParams }, 'installations.toggle': { name: '启停脚本程序', params: toggleParams },
          'emulators.save': { name: '保存模拟器配置' }, 'games.save': { name: '保存游戏配置' }, 'installations.save': { name: '登记脚本程序', description: '登记或修改本机已经安装的程序，不会安装任何东西。' },
          'emulators.remove': { name: '删除模拟器配置', description: '只删除配置，不删除模拟器本身，不能恢复。', effect: 'destructive' },
          'games.remove': { name: '删除游戏配置', description: '只删除配置，不删除游戏本身，不能恢复。', effect: 'destructive' },
          'installations.remove': { name: '移除脚本程序', description: '取消登记，磁盘上的文件保留。使用它的托管需要重新选择。', params: textParams({ id: '脚本程序 ID' }), effect: 'destructive' },
          'installations.install': { name: '安装脚本程序', description: '在主机上下载并安装程序，会消耗一次 Mirror酱下载次数。', effect: 'host' },
          'installations.finish': { name: '登记安装好的程序', description: '用户在安装程序里装完后，填写实际的安装位置并登记。' },
          'installations.check': { name: '检查脚本程序更新', params: textParams({ id: '脚本程序 ID' }) },
          'installations.update': { name: '更新脚本程序', description: '下载新版本并覆盖程序文件，会消耗一次 Mirror酱下载次数。', params: textParams({ id: '脚本程序 ID' }), effect: 'host' },
        }, actions: Object.fromEntries(['emulators.save', 'emulators.remove', 'games.save', 'games.remove', 'installations.save',
          'installations.install', 'installations.finish', 'installations.remove'].map(name => [name, editorAccess])) })
    },
  } }
}
