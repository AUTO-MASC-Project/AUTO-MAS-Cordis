import { createMasFiles } from './files.ts'
import { ManagedFilesService } from './managed-files.ts'
import { FieldSecrets } from './field-secrets.ts'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { copyFile, lstat, mkdir, open, readFile, realpath, stat, unlink } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context, Inject, type Component } from 'cordis'
import { Loader } from '@cordisjs/loader'
import { WebSocket, WebSocketServer } from 'ws'
import appRelease from '../package.json' with { type: 'json' }
import { createBuiltinLoader } from './builtin-loader.ts'
import { checkRuntimePeer, runtimeVersion, unmetRequirements } from './plugin-compatibility.ts'
import { launcherInfo } from './runtime-releases.ts'
import { builtinPackageName, builtinPluginGroup, builtinPluginId, pluginPackagePrefix } from './builtin-sources.ts'
import type { DesktopHost } from './desktop-host.ts'
import type { Feature } from './features.ts'
import type { Runner } from './execution.ts'
import type { Scheduler } from './scheduler.ts'
import type { WorkflowEngine } from './workflow-engine.ts'
import type { TableName } from './database.ts'
import { startStorage } from './storage-runtime.ts'
import { writeStorageFile } from './storage-config.ts'
import type { StorageStatus } from './storage-bootstrap.ts'
import { viewAssetPrefix, type UiAccess, type UiRegistry, type Input } from './ui.ts'
import { DownloadFile } from './download.ts'
import { FieldError } from './fields.ts'
import type { SettingsService } from './settings.ts'
import { themeAssetPrefix, type ThemeService } from './theme.ts'
import { CredentialVault, type EncryptedCredential } from './community/vault.ts'
import { describeSchema, isSchema, mergeConfig, parseConfig, prepareConfigSchema, publicConfig, type SchemaNode, type Schema } from './schema.ts'
import { WebAuth, type AuthIdentity } from './auth.ts'
import type { AccessPrincipal, AccessService } from './access.ts'
import { registerAccess } from './access-plugin.ts'
import { httpsOrigins, isLoopback, loadListenerSettings, registerListenerSettings, type ListenerSettings } from './runtime-listener.ts'
import { LoaderConsoleExporter } from './lifecycle-logs.ts'
import { createHmrFeature, externalComponent, isDevelopmentModule, isPluginModuleEntry, reloadablePluginUrl, watchWorkspacePluginModules } from './plugin-hmr.ts'
import { listWorkspacePlugins, officialWorkspaceOverrides, pathInWorkspace, readWorkspacePlugin, workspaceFolder, workspacePluginId, workspaceSource, type PluginLoadKind } from './plugin-workspace.ts'
import { addPluginGroup, clearPluginPreferences, customPluginGroups, displayPreferences, mirrorPluginDisplay, publicPluginProfiles, readPluginProfiles, saveDisplayPreferences,
  savePluginProfiles, type ExternalPlugin, type ExternalPluginVersion } from './plugin-preferences.ts'
import { hostDependencyVersion, officialLockUrl, releaseCollection, selectedRelease, retainBundledRelease, stageBuiltinRelease, type ReleaseSelection } from './plugin-releases.ts'
import { describeMarketPackage } from './market.ts'
import { SetupCoordinator, type SetupInstalled, type SetupLockEntry } from './setup.ts'
import type { SetupHost } from './setup-flow.ts'

const api = '/api/ui/v1'
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json',
  '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.cur': 'image/x-icon', '.gif': 'image/gif',
}

/** Names the form field a FieldError belongs to. Plugins may load their own copy of the class, so the name is checked too. */
function fieldOf(error: unknown) {
  const field = error instanceof FieldError || error instanceof Error && error.name === 'FieldError' ? (error as FieldError).field : undefined
  return typeof field === 'string' ? { field } : {}
}

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  response.end(JSON.stringify(value))
}

async function body(request: IncomingMessage): Promise<Input> {
  if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) throw new Error('请求需要 application/json')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 20 * 1024 * 1024) throw new Error('请求体超出 20 MB')
    chunks.push(chunk)
  }
  const result: unknown = JSON.parse(Buffer.concat(chunks).toString())
  if (typeof result !== 'object' || result === null || Array.isArray(result)) throw new Error('请求体需要 JSON 对象')
  return result as Input
}

function declaredServices(component?: Pick<Component, 'provide' | 'inject'>) {
  const offer = component?.provide
  return {
    provides: (Array.isArray(offer) ? offer : [offer]).filter((name): name is string => typeof name === 'string' && !!name),
    dependsOn: Object.keys(Inject.resolve(component?.inject)),
  }
}

type SetupAssets = { yaml: string; lock: SetupLockEntry[]; agreement?: string }
type AppOptions = { dataDir: string; workspaceRoot?: string; webDir?: string; webOrigin?: string; token?: string; desktopToken?: string; remote?: boolean; headless?: boolean;
  hmr?: boolean; hmrCapable?: boolean; loaderLogs?: boolean; logWebAddress?: boolean; desktopHost?: DesktopHost;
  restartRuntime?: () => void; setupAssets?: SetupAssets; sourceSetup?: boolean; listenerSource?: string; primaryServer?: Server;
  startupSignal?: AbortSignal; storageProgress?: (status: StorageStatus) => void;
  listenerSettings?: ListenerSettings; onStorageLocked?: () => Promise<void> }

async function packagedSetupAssets(): Promise<SetupAssets | undefined> {
  if (!import.meta.url.endsWith('.js')) return undefined
  const [yaml, lock] = await Promise.all([
    readFile(new URL('../auto-mas.yml', import.meta.url), 'utf8'),
    readFile(new URL('../setup-lock.json', import.meta.url), 'utf8'),
  ])
  return { yaml, lock: JSON.parse(lock) }
}

const windowsSetupPlugins = new Set(['baah', 'bettergi', 'zenless', 'okww', 'oknte', 'whimbox', 'mss', 'hsr', 'maaend', 'src',
  'emulator-mumu', 'emulator-ldplayer', 'emulator-modavd'])

function setupPlatformIssue(id: string, desktopHost?: DesktopHost) {
  if (windowsSetupPlugins.has(id) && process.platform !== 'win32') return '此插件需要 Windows 主机'
  if (['desktop-session', 'virtual-display'].includes(id) && (process.platform !== 'win32' || process.arch !== 'x64')) return '此插件需要 Windows x64 主机'
  if (id === 'notification-windows' && (process.platform !== 'win32' || !desktopHost?.notify)) return '此插件需要 Windows 桌面客户端启动后端'
}

export async function createApp(options: AppOptions) {
  if (options.webOrigin && !httpsOrigins(options.webOrigin)) throw new Error('MAS_WEB_ORIGIN 必须是 HTTPS 源地址')
  const newDataDirectory = !['storage-state.json', 'storage.yml', 'mas.db'].some(name => existsSync(resolve(options.dataDir, name)))
  const listenerSettings = options.listenerSettings ?? await loadListenerSettings(options.dataDir)
  const storage = await startStorage(options.dataDir, status => {
    if (status.message) console.info(`[storage] ${status.message}`)
    if (status.confirmOverwrite) console.info(`[storage] confirmOverwrite=${status.confirmOverwrite}`)
    options.storageProgress?.(status)
  }, options.startupSignal, options.onStorageLocked)
  const context = new Context()
  try {
    return await assembleApp(context, storage, options, listenerSettings, newDataDirectory)
  } catch (error) {
    try { await context.fiber.dispose() } finally { await storage.close() }
    throw error
  }
}

async function assembleApp(context: Context, storage: Awaited<ReturnType<typeof startStorage>>, options: AppOptions, listenerSettings: ListenerSettings,
  newDataDirectory: boolean) {
  const { database, fresh } = storage
  /** A synchronous copy of a small configuration collection, released with the app. */
  async function mirror<K extends TableName>(collection: K) {
    const copy = await database.mirror(collection)
    context.effect(() => () => copy.dispose())
    return copy
  }
  const pluginStates = await mirror('plugins')
  const pluginConfigs = await mirror('plugin-config')
  const pluginSchemas = await mirror('plugin-schema')
  const pluginServiceRows = await mirror('plugin-services')
  const releases = await mirror(releaseCollection)
  const display = await mirrorPluginDisplay(database)
  context.effect(() => () => display.dispose())
  const previousBrowser = await database.get('webui', 'browser-access')
  const inheritedOrigin = previousBrowser?.enabled ? previousBrowser.origin : undefined
  const webOrigins = httpsOrigins(options.webOrigin ?? listenerSettings.active.webOrigin ?? inheritedOrigin) ?? []
  const proxyOrigin = (request: IncomingMessage) => {
    const host = request.headers.host?.toLowerCase()
    return webOrigins.find(origin => origin.host === host)
  }
  const viaHttpsProxy = (request: IncomingMessage) => !!proxyOrigin(request)
  const hmrCapable = options.hmrCapable ?? options.hmr ?? false
  if (options.loaderLogs || options.logWebAddress || hmrCapable) {
    await context.use(LoaderConsoleExporter, options.loaderLogs ? {} : { levels: { loader: -1 } })
  }
  const ws = new WebSocketServer({ noServer: true, maxPayload: 16384 })
  const socketRequests = new WeakMap<WebSocket, IncomingMessage>()
  const getAccess = () => context.get('mas.access') as AccessService | undefined
  const closeAuthSocket = (client: WebSocket) => {
    if (client.readyState !== WebSocket.OPEN) return
    client.send(JSON.stringify({ type: 'auth-changed' }))
    client.close(4001, 'Authentication changed')
  }
  const auth = await WebAuth.load(database, { token: options.token, desktopToken: options.desktopToken,
    changed: () => {
      for (const client of ws.clients) closeAuthSocket(client)
    } })
  const savedAuthEnabled = pluginStates.get('auth')?.enabled
  const configured = auth.configuration().configured
  if (savedAuthEnabled === true && !configured) {
    throw new Error('控制台认证已启用，但保存的凭据无法读取。请从备份恢复认证配置。')
  }
  const tokenAdmin = auth.hasApiToken() || !!options.desktopToken && auth.desktopAutoLogin()
  const authEnabled = configured && (savedAuthEnabled !== false || !tokenAdmin)
  if (authEnabled && savedAuthEnabled !== true) await database.put('plugins', { id: 'auth', enabled: true })
  auth.setEnabled(authEnabled)
  const registrationFile = resolve(options.dataDir, 'admin-registration.key')
  const registrationKey = !configured && !options.headless ? randomBytes(32).toString('base64url') : undefined
  if (registrationKey) await writeStorageFile(registrationFile, registrationKey + '\n')
  function registrationFor(request: IncomingMessage) {
    if (!registrationKey || auth.configuration().configured) return
    const trusted = !viaHttpsProxy(request) && auth.bearer(request)
    const peer = request.socket.remoteAddress
    const local = fresh && newDataDirectory && !options.remote && !webOrigins.length && !tokenAdmin
      && !!peer && isLoopback(peer) && !Object.keys(request.headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-'))
    return { tokenRequired: !trusted && !local }
  }
  const authPluginConfig = () => ({ username: auth.configuration().username, desktopAutoLogin: auth.desktopAutoLogin() })
  function principalFor(identity: AuthIdentity | undefined): AccessPrincipal | undefined {
    if (identity?.kind === 'trusted') return { role: 'admin', level: 5 }
    const access = getAccess()
    const actor = identity ? access?.principal(identity) : access?.guest()
    if (actor?.role === 'admin' || getUI()?.supportsAccountScopes) return actor
  }
  function requestAccess(request: IncomingMessage): UiAccess | undefined {
    if (registrationFor(request)) return
    const access = getAccess()
    const actor = principalFor(auth.identity(request, viaHttpsProxy(request)))
    if (actor) return { actor, allows: requirement => access?.allows(actor, requirement) ?? actor.role === 'admin' }
  }
  function authStatus(request: IncomingMessage, identity = auth.identity(request, viaHttpsProxy(request))) {
    const registration = registrationFor(request)
    const principal = !registration ? principalFor(identity) : undefined
    return { ...auth.status(request, viaHttpsProxy(request)), authenticated: !!identity && !!principal,
      ...(registration && { registration }), ...(principal && { principal }) }
  }
  let eventTimer: ReturnType<typeof setTimeout> | undefined
  let logEventTimer: ReturnType<typeof setTimeout> | undefined
  let publishing = true
  let revision = 0
  const broadcast = (data: string) => {
    for (const client of ws.clients) {
      const request = socketRequests.get(client)
      if (!request || requestAccess(request)?.actor.role !== 'admin') closeAuthSocket(client)
      else if (client.readyState === WebSocket.OPEN && client.bufferedAmount < 65536) client.send(data)
    }
  }
  const publish = () => {
    if (!publishing || eventTimer) return
    eventTimer = setTimeout(() => {
      eventTimer = undefined
      broadcast(JSON.stringify({ type: 'changed', revision: ++revision }))
    }, 125)
    eventTimer.unref()
  }
  registerAccess(context, publish, storage.historyQueries)
  const publishLogs = () => {
    if (!publishing || logEventTimer || !ws.clients.size) return
    logEventTimer = setTimeout(() => {
      logEventTimer = undefined
      broadcast('{"type":"logger-changed"}')
    }, 125)
    logEventTimer.unref()
  }

  const pluginRoot = resolve(options.dataDir, 'plugins')
  await mkdir(pluginRoot, { recursive: true })
  const workspacePath = options.workspaceRoot && resolve(options.workspaceRoot)
  if (workspacePath) await mkdir(workspacePath, { recursive: true })
  const workspaceRoot = workspacePath ? await realpath(workspacePath) : undefined
  async function developmentRoot() {
    const root = await realpath(pluginRoot)
    const directory = resolve(root, 'dev')
    const info = await lstat(directory).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    return info?.isDirectory() ? realpath(directory) : undefined
  }
  const sourceRoot = fileURLToPath(new URL('./', import.meta.url))
  let hotReloading = false
  let pluginsReady = false
  let firstSchedulerStart = true
  let firstCommunityStart = true
  const files = createMasFiles(options.dataDir)
  await context.use({ name: 'mas-file-service', provide: ['mas.files'], apply(ctx) { ctx.provide('mas.files', files) } })
  const managedFiles = new ManagedFilesService(options.dataDir)
  await context.use({ name: 'mas-managed-files', provide: ['mas.managed-files'], apply(ctx) { ctx.provide('mas.managed-files', managedFiles) } })
  const fieldSecrets = new FieldSecrets(options.dataDir)
  await context.use({ name: 'mas-field-secrets', provide: ['mas.field-secrets'], apply(ctx) { ctx.provide('mas.field-secrets', fieldSecrets) } })
  const overrides = await officialWorkspaceOverrides()
  const builtins = await createBuiltinLoader({
    version: appRelease.version, dataDir: options.dataDir, files, database, auth, desktopHost: options.desktopHost, publish, publishLogs,
    storageStatus: storage.status, storageDrivers: storage.drivers, historyQueries: storage.historyQueries,
    listener() {
      const address = server.address()
      return address && typeof address === 'object' ? { address: address.address, port: address.port, source: options.listenerSource } : undefined
    },
    isReloading: () => hotReloading,
    consumeSchedulerStartup() {
      const first = firstSchedulerStart
      firstSchedulerStart = false
      return first
    },
    consumeCommunityStartup() {
      const first = firstCommunityStart
      firstCommunityStart = false
      return first
    },
  }, { hot: hmrCapable, overrides, activeDriver: storage.activeDriver, preferSource: options.hmr === true && process.env.MAS_DEV_USE_PLUGIN_RELEASES !== '1' },
  message => context.logger('loader').warn(message))
  context.effect(() => builtins.dispose)
  const catalog = new Map<string, Feature>()
  for (const id of builtins.ids) {
    const feature = await builtins.load(id)
    if (feature) catalog.set(id, feature)
  }
  type ExternalVersion = ExternalPluginVersion
  type External = ExternalPlugin
  const external = new Map<string, External>()
  const localPackages = new Map<string, { name: string; version?: string }>()
  function rememberPackage(id: string, metadata?: Record<string, unknown>) {
    if (typeof metadata?.name === 'string') localPackages.set(id, { name: metadata.name,
      version: typeof metadata.version === 'string' ? metadata.version : undefined })
  }
  const failedImports = new Set<string>()
  const schemas = new Map<string, Schema>()
  const inspected = new Set<string>()
  for (const feature of catalog.values()) if (isSchema(feature.component.Config)) schemas.set(feature.id, feature.component.Config)
  const vault = new CredentialVault(options.dataDir, 'plugin')
  const unreadableConfigs = new Set<string>()
  const configUnavailable = '无法解密此插件的配置。请恢复正确的本机配置密钥，然后重启服务。'
  async function readConfig(id: string) {
    const row = await database.get('plugin-config', id)
    if (!row) return undefined
    try { return await decryptConfig(id, row.secret) }
    catch {
      unreadableConfigs.add(id)
      throw new Error(configUnavailable)
    }
  }
  async function decryptConfig(id: string, secret?: EncryptedCredential): Promise<unknown> {
    return secret && JSON.parse(await vault.reveal(id, secret))
  }
  async function pluginModule(source: string) {
    const folder = workspaceFolder(source)
    const workspace = folder !== undefined && workspaceRoot ? await readWorkspacePlugin(workspaceRoot, folder) : undefined
    if (workspace?.officialFactory) throw new Error('请将官方插件仓登记到官方开发工作区后按原插件 ID 加载')
    if (folder !== undefined && !workspace) throw new Error('工作区插件不可用，请检查目录、清单和入口')
    const root = workspace?.directory ?? await realpath(pluginRoot)
    const path = workspace?.entry ?? await realpath(resolve(root, source))
    const delta = pathInWorkspace(root, path)
    if (!delta || !isPluginModuleEntry(path)) {
      throw new Error('插件入口必须是插件目录内的 JavaScript 或 TypeScript 模块')
    }
    const info = await stat(path)
    if (!info.isFile()) throw new Error('插件入口必须是文件')
    let metadata = workspace?.manifest
    if (!workspace) {
      const parts = delta.split(sep)
      const depth = parts[0] === 'market' || parts[0] === 'dev' ? 2 : 1
      if (parts.length > depth) {
        const manifestPath = resolve(root, ...parts.slice(0, depth), 'package.json')
        const manifest = await readFile(manifestPath, 'utf8').catch(error => {
          if (error.code !== 'ENOENT' || parts[0] === 'market' && /^[a-f0-9]{64}$/u.test(parts[1])) throw error
        })
        if (manifest !== undefined) metadata = JSON.parse(manifest)
      }
    }
    if (metadata) checkRuntimePeer(metadata)
    const url = pathToFileURL(path).href
    return { workspace, metadata, url: hmrCapable && (workspace || isDevelopmentModule(source)) && isDevelopmentModule(delta)
      ? reloadablePluginUrl(url) : `${url}?v=${info.mtimeMs}` }
  }

  class MasLoader extends Loader {
    override async import(name: string) {
      const feature = catalog.get(name)
      if (feature) {
        const current = hmrCapable && name !== 'hmr' ? await builtins.load(name) ?? feature : feature
        catalog.set(name, current)
        if (isSchema(current.component.Config)) schemas.set(name, prepareConfigSchema(current.component.Config))
        else schemas.delete(name)
        return { default: current.component }
      }
      const plugin = external.get(name)
      if (!plugin) throw new Error(`未知插件: ${name}`)
      try {
        const { url, metadata } = await pluginModule(plugin.source)
        rememberPackage(name, metadata)
        const { component, schema } = externalComponent(await import(url))
        const services = declaredServices(component)
        await database.transaction(async tx => {
          await tx.put('plugin-services', { id: name, ...services })
          if (schema) await tx.put('plugin-schema', { id: name, schema: describeSchema(schema) })
          else await tx.remove('plugin-schema', name)
        })
        if (schema) schemas.set(name, schema)
        else schemas.delete(name)
        inspected.add(name)
        failedImports.delete(name)
        return { default: component }
      } catch (error) {
        failedImports.add(name)
        throw error
      }
    }
  }
  await context.use(MasLoader)
  const loader = context.get('loader') as Loader
  const pluginFailed = (id: string, entryId: string) => failedImports.has(id) || loader.resolve(entryId).innerFiber?.state === 3
  loader.enableLogs = options.loaderLogs === true || !options.headless
  const ids = new Map<string, string>()
  const adding = new Set<string>()
  let setup: SetupCoordinator | undefined
  let restartLease: ReturnType<typeof setTimeout> | undefined
  const getUI = () => context.get('mas.ui') as UiRegistry
  const getThemes = () => context.get('mas.theme') as ThemeService | undefined
  const enableSetting = (id: string) => id === 'hmr' ? (options.hmr ? 'hmr:dev' : 'hmr:start') : id
  // The watcher drains its own transactions on dispose, so its definition is
  // host code rather than a module that this same watcher may replace.
  const reloadHooks: Parameters<typeof createHmrFeature>[2] = {
    acquire() {
      const execution = context.get('mas.runner') as Runner | undefined
      const scheduling = context.get('mas.scheduler') as Scheduler | undefined
      const workflow = context.get('mas.workflow') as WorkflowEngine | undefined
      if (hotReloading || !pluginsReady || !publishing || adding.size || setup?.busy || restartLease || execution?.busy() || scheduling?.busy() || workflow?.busy()) return
      hotReloading = true
      return () => { hotReloading = false }
    },
    async settled(fibers) {
      try {
        const names = new Set([...catalog.keys(), ...inspected])
        for (const fiber of fibers) {
          const name = fiber.entry?.options.name
          if (name && (catalog.has(name) || external.has(name))) names.add(name)
        }
        // Disabled components have no live fiber but can still expose their schema.
        await Promise.allSettled([...names].map(name => loader.import(name)))
      } finally { publish() }
    },
  }
  catalog.set('hmr', hmrCapable ? await builtins.hmrFeature(createHmrFeature, sourceRoot, pluginRoot, reloadHooks)
    : createHmrFeature(sourceRoot, pluginRoot, reloadHooks))
  if (hmrCapable) {
    const watched = new Set([...overrides.values()].map(plugin => plugin.repository)
      .filter(root => !workspaceRoot || !pathInWorkspace(workspaceRoot, root)))
    if (workspaceRoot && workspaceRoot !== await realpath(pluginRoot)) watched.add(workspaceRoot)
    for (const root of watched) context.inject(['hmr'], scope => {
      scope.effect(() => watchWorkspacePluginModules(root, scope.hmr, reloadHooks, scope.logger('hmr')))
    })
  }
  function pendingBuiltinVersion(id: string) {
    if (builtins.usingSource(id)) return undefined
    const selection = releases.get(id)
    const active = builtins.release(id)
    if (selection) return active?.key === selection.key ? undefined : selection.version
    return active?.key ? builtins.bundledVersion(id) : undefined
  }
  function pluginServices(id: string) {
    return catalog.has(id) ? declaredServices(catalog.get(id)?.component)
      : pluginServiceRows.get(id)
  }
  const describe = (feature: Pick<Feature, 'id' | 'name' | 'packageName' | 'description' | 'required'>) => {
    const entryId = ids.get(feature.id)
    const entry = entryId ? loader.resolve(entryId) : undefined
    let status = '等待依赖'
    if (entry?.disabled) status = '已停用'
    else if (entry?.innerFiber?.state === 2) status = '已启用'
    else if (entryId && pluginFailed(feature.id, entryId)) status = '启动失败'
    if (unreadableConfigs.has(feature.id)) status = '配置不可读'
    const plugin = external.get(feature.id)
    const fromWorkspace = plugin && workspaceFolder(plugin.source) !== undefined
    const packageName = plugin ? (fromWorkspace ? plugin.name : marketplaceName(plugin) ?? localPackages.get(feature.id)?.name ?? basename(plugin.source).replace(/\.[cm]?[jt]s$/i, ''))
      : feature.packageName ?? builtinPackageName(feature.id)
    const shortName = packageName.slice(packageName.lastIndexOf('/') + 1)
    const group = shortName.startsWith(`${pluginPackagePrefix}theme-`) || shortName.startsWith('theme-') ||
        shortName.startsWith('masc-plugin-theme-') || shortName.startsWith('cordis-mas-plugin-theme-') ? 'theme'
      : plugin ? 'external' : builtinPluginGroup(feature.id)
    const version = plugin ? marketplaceName(plugin) ? /@([^@]+)$/u.exec(plugin.name)?.[1] : localPackages.get(feature.id)?.version : builtins.version(feature.id)
    const pendingVersion = plugin
      ? plugin.pending?.name.match(/@([^@]+)$/u)?.[1]
      : pendingBuiltinVersion(feature.id)
    const sourceManaged = plugin ? !marketplaceName(plugin) : builtins.usingSource(feature.id)
    return { id: feature.id, name: feature.name, packageName, sourceManaged, version, pendingVersion,
      pendingApply: pendingVersion ? pendingApply(feature.id) : undefined, ...displayPreferences(display, feature.id, group),
      description: feature.description, enabled: !entry?.disabled, canUninstall: !!plugin, marketInstalled: !!(plugin && marketplaceName(plugin)),
      required: feature.required === true, status,
      canManageProfiles: schemas.has(feature.id) && feature.id !== 'setup' && feature.id !== 'auth' && !unreadableConfigs.has(feature.id),
      configurable: schemas.has(feature.id) || pluginSchemas.has(feature.id) }
  }
  function externalFeature(plugin: External) {
    const folder = workspaceFolder(plugin.source)
    const description = folder === undefined ? `本地模块 · ${plugin.source}` : `工作区 · external/${folder}`
    return { id: plugin.id, name: plugin.name, description, required: false }
  }
  function installedFeature(id: string): Pick<Feature, 'id' | 'name' | 'packageName' | 'description' | 'required' | 'adapter'> | undefined {
    const plugin = external.get(id)
    return catalog.get(id) ?? (plugin && externalFeature(plugin))
  }
  const marketplaceName = (plugin: ExternalVersion) => plugin.source.replaceAll('\\', '/').startsWith('market/')
    ? plugin.name.replace(/@[^@]+$/u, '') : undefined
  const currentMarketPlugin = (name: string) => [...external.values()].find(plugin => marketplaceName(plugin) === name)
  function preventBusyReconfiguration(id: string) {
    const execution = context.get('mas.runner') as Runner | undefined
    const scheduling = context.get('mas.scheduler') as Scheduler | undefined
    const workflow = context.get('mas.workflow') as WorkflowEngine | undefined
    if ((execution?.busy() || scheduling?.busy() || workflow?.busy()) && (catalog.get(id)?.adapter || ['scheduler', 'execution', 'webui', 'maa-updates'].includes(id))) {
      throw new Error('仍有任务运行，请完成或停止任务后再更改该插件')
    }
  }
  function preventSetupReconfiguration() {
    if (setup?.busy || restartLease) throw new Error('正在应用初始化，请稍后更改插件')
  }

  function displayName(value: string, limit: number) {
    if (value.length > limit || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`名称须在 ${limit} 个字符内，且不可包含控制字符`)
    return value
  }

  function requireProfileSchema(id: string) {
    const schema = schemas.get(id)
    if (id === 'auth' || id === 'setup' || !schema) throw new Error('该插件不支持多份配置')
    if (unreadableConfigs.has(id)) throw new Error(configUnavailable)
    return schema
  }

  async function applyPluginConfig(id: string, entryId: string, current: unknown, next: unknown, commit: () => Promise<unknown>) {
    preventBusyReconfiguration(id)
    try {
      await loader.update(entryId, { config: next })
      await loader.await()
      if (!loader.resolve(entryId).disabled && pluginFailed(id, entryId)) throw new Error('插件初始化失败')
      await commit()
    } catch {
      try {
        await loader.update(entryId, { config: current })
        await loader.await()
        if (!loader.resolve(entryId).disabled && pluginFailed(id, entryId)) throw new Error('旧配置启动失败')
      } catch {
        throw new Error('应用插件配置失败，旧配置未能重新加载。请重启服务。')
      }
      throw new Error('应用插件配置失败，已重新加载旧配置。')
    }
  }

  async function loadSetupAssets(): Promise<SetupAssets | undefined> {
    if (!options.sourceSetup) return packagedSetupAssets()
    const [yaml, index, externalLock] = await Promise.all([
      readFile(new URL('../auto-mas.yml', import.meta.url), 'utf8'),
      readFile(new URL('../scripts/published-plugin-integrity.json', import.meta.url), 'utf8'),
      readFile(officialLockUrl(), 'utf8'),
    ])
    const published = [...JSON.parse(index), ...JSON.parse(externalLock)] as SetupLockEntry[]
    const publishedDigests = new Map(published.map(entry => [`${entry.name}@${entry.version}`, entry.integrity]))
    const lock = (await Promise.all([...builtins.ids, 'hmr'].map(async id => {
      const name = builtinPackageName(id)
      const version = builtins.bundledVersion(id)
      const path = builtins.bundledManifest(id)
      if (!version || !path) return []
      const manifest = await readFile(path, 'utf8')
      return [{ id, name, version, integrity: publishedDigests.get(`${name}@${version}`),
        presentation: describeMarketPackage(JSON.parse(manifest)) }]
    }))).flat()
    const currentNames = new Set(lock.map(entry => entry.name))
    return { yaml, lock: [...lock, ...published.filter(entry => !currentNames.has(entry.name))] }
  }
  const setupAssets = options.headless || pluginStates.get('setup')?.enabled === false ? undefined
    : options.setupAssets ?? await loadSetupAssets().catch(() => {
      context.logger('setup').warn('初始化清单或发行锁不可读取')
      return undefined
    })
  const agreement = setupAssets && (setupAssets.agreement ?? await readFile(new URL('../LICENSE', import.meta.url), 'utf8').catch(() => undefined))
  async function finishSetup() {
    const entry = ids.get('setup')
    if (!entry || !publishing || adding.size || hotReloading || restartLease || setup?.busy) throw new Error('正在切换插件，请稍后完成初始化')
    const next = { initialized: true }
    adding.add('setup')
    try {
      const secret = await vault.seal('setup', JSON.stringify(next))
      await loader.update(entry, { config: next, disabled: true })
      await loader.await()
      if (!loader.resolve(entry).disabled) throw new Error('初始化插件未停用')
      await database.transaction(async tx => {
        await tx.put('plugin-config', { id: 'setup', secret })
        await tx.put('plugins', { id: 'setup', enabled: false })
        await tx.remove('initialization', 'rerun')
      })
    } catch (error) {
      await loader.update(entry, { config: { initialized: false }, disabled: false }).catch(() => undefined)
      await loader.await()
      throw error
    } finally {
      adding.delete('setup')
      publish()
    }
  }

  if (setupAssets && agreement) {
    function inspectSetup(id: string): SetupInstalled {
      const feature = catalog.get(id)
      const entryId = ids.get(id)
      const entry = entryId ? loader.resolve(entryId) : undefined
      const enabled = entry ? !entry.disabled : undefined
      const selection = releases.get(id)
      const release = builtins.release(id)
      const pending = !builtins.usingSource(id) && selection && release?.key !== selection.key
      const savedEnabled = pluginStates.get(enableSetting(id))?.enabled
      return {
        version: feature ? builtins.version(id) : undefined,
        pendingVersion: pending ? selection.version : undefined,
        versionPinned: builtins.usingSource(id) || process.env.MAS_IGNORE_PLUGIN_RELEASES === '1' || storage.activeDriver?.id === id,
        activeKey: release?.key,
        enabled, savedEnabled: typeof savedEnabled === 'boolean' ? savedEnabled : undefined,
        configured: id === 'auth' ? auth.configuration().configured : pluginConfigs.has(id),
        required: feature?.required,
        unavailable: id === 'hmr' && !hmrCapable ? '当前后端未开启热重载运行环境' : setupPlatformIssue(id, options.desktopHost),
        failed: unreadableConfigs.has(id) || enabled === true && entry?.innerFiber?.state !== 2,
      }
    }
    const assets = setupAssets
    const installation = await SetupCoordinator.create({ database, dataDir: options.dataDir, defaultYaml: assets.yaml,
      lock: assets.lock, fresh, reinitializing: !!await database.get('initialization', 'rerun'), inspect: inspectSetup, enableKey: enableSetting, publish,
      async prepareConfig(id, draft, release) {
        if (id === 'auth') {
          const credentials = await auth.prepareCredentials(draft)
          return async tx => { await auth.writePreparedCredentials(tx, credentials) }
        }
        const schema = release ? (await builtins.inspectRelease(release)).component.Config : schemas.get(id)
        if (!isSchema(schema)) throw new Error('该插件未声明可导入的配置')
        const next = mergeConfig(describeSchema(schema), undefined, draft)
        parseConfig(schema, next)
        const secret = await vault.seal(id, JSON.stringify(next ?? null))
        return async tx => { await tx.put('plugin-config', { id, secret }) }
      },
    })
    setup = installation
    function restartRunner() {
      if (!publishing || !options.desktopHost || setup?.status().phase !== 'pending-restart' || restartLease || adding.size || hotReloading) return
      const execution = context.get('mas.runner') as Runner | undefined
      const scheduling = context.get('mas.scheduler') as Scheduler | undefined
      const workflow = context.get('mas.workflow') as WorkflowEngine | undefined
      if (execution?.busy() || scheduling?.busy() || workflow?.busy()) return
      return execution
    }
    const setupHost: SetupHost = {
      installation,
      agreement,
      canRestart: () => !!restartRunner(),
      restart() {
        const execution = restartRunner()
        if (!execution) return false
        const resume = execution.pauseStarts()
        restartLease = setTimeout(() => {
          restartLease = undefined
          resume()
          publish()
        }, 10000)
        restartLease.unref()
        return true
      },
      beforeStart() {
        if (!publishing || hotReloading || adding.size || restartLease) throw new Error('插件正在切换，请稍后重试')
      },
      finish: finishSetup,
    }
    await context.use({ name: 'mas-setup-host', apply(ctx) { ctx.provide('mas.setup-host', setupHost) } })
  }

  function requiresRestart(metadata?: Record<string, unknown>) {
    const mas = metadata?.mas
    return !!mas && typeof mas === 'object' && 'restartRequired' in mas && mas.restartRequired === true
  }
  function tasksRunning() {
    return (context.get('mas.runner') as Runner | undefined)?.busy() ||
      (context.get('mas.scheduler') as Scheduler | undefined)?.busy() ||
      (context.get('mas.workflow') as WorkflowEngine | undefined)?.busy()
  }

  // Staged versions that could not switch at once. Live switches wait for running tasks
  // (and for the market request that replaces the market itself); restart-only versions
  // staged by this process restart the Runtime once it is idle. Versions found pending at
  // startup already failed to load, so they never trigger an automatic restart.
  const idleSwitches = new Set<string>()
  const idleRestarts = new Set<string>()
  const updateHolds = new Set<symbol>()
  // A newly installed Runtime release, switched to by the next idle restart.
  let runtimeRestart = false
  let switchTimer: ReturnType<typeof setTimeout> | undefined
  function scheduleSwitches(delay = 2000) {
    if (switchTimer || !publishing || !idleSwitches.size && !idleRestarts.size && !runtimeRestart) return
    switchTimer = setTimeout(() => {
      switchTimer = undefined
      void applyIdleSwitches().catch(error => context.logger('loader').warn(error))
    }, delay)
    switchTimer.unref()
  }
  function switchWhenIdle(id: string) {
    idleRestarts.delete(id)
    idleSwitches.add(id)
    scheduleSwitches()
    return { restartRequired: false, deferred: true }
  }
  function restartWhenIdle(id: string) {
    idleSwitches.delete(id)
    if (!options.restartRuntime) return { restartRequired: true }
    idleRestarts.add(id)
    scheduleSwitches()
    return { restartRequired: false, autoRestart: true }
  }
  function pendingApply(id: string) {
    return idleSwitches.has(id) ? 'idle-switch' as const : idleRestarts.has(id) ? 'auto-restart' as const : 'restart' as const
  }
  const hasPendingVersion = (id: string) => external.has(id) ? !!external.get(id)!.pending : pendingBuiltinVersion(id) !== undefined
  const switchesBlocked = () => !pluginsReady || hotReloading || adding.size > 0 || updateHolds.size > 0 || !!setup?.busy || !!restartLease || tasksRunning()
  async function applyIdleSwitches() {
    if (!publishing) return
    for (const id of [...idleSwitches]) {
      if (switchesBlocked()) return scheduleSwitches(5000)
      idleSwitches.delete(id)
      if (!hasPendingVersion(id)) continue
      adding.add(id)
      try {
        const plugin = external.get(id)
        if (plugin) await switchExternalPending(id, plugin)
        else await applyBuiltinSelection(id, releases.get(id), true)
      } catch (error) {
        context.logger('loader').warn(`插件 ${id} 切换到待应用版本失败，已保留当前版本，重启后会再次尝试。${(error as Error).message}`)
      } finally {
        adding.delete(id)
        publish()
      }
    }
    for (const id of idleRestarts) if (!hasPendingVersion(id)) idleRestarts.delete(id)
    if (!idleRestarts.size && !runtimeRestart || idleSwitches.size) return scheduleSwitches(5000)
    if (switchesBlocked() || setup?.status().phase === 'pending-restart') return scheduleSwitches(5000)
    context.logger('loader').info(`正在重启 Runtime 以应用 ${[...idleRestarts, ...runtimeRestart ? ['Runtime'] : []].join('、')} 的新版本`)
    requestRuntimeRestart()
  }
  async function switchExternalPending(id: string, plugin: External) {
    if (!plugin.pending) return
    const next = { ...plugin, ...plugin.pending, pending: undefined, previous: { name: plugin.name, source: plugin.source } }
    const switched = await replaceEntry(id, () => { external.set(id, next) }, () => external.set(id, plugin),
      () => database.put('external-plugins', next))
    if (!switched) {
      if (tasksRunning()) switchWhenIdle(id); else restartWhenIdle(id)
    }
  }

  // A new entry imports the selected module. Restarting the old fiber would reuse its component.
  async function replaceEntry(id: string, activate: () => void | Promise<void>, restore: () => void, commit: () => unknown = () => {}) {
    const old = ids.get(id)
    const disabled = old ? loader.resolve(old).disabled : pluginStates.get(id)?.enabled !== true
    const config = old ? loader.resolve(old).options.config : await readConfig(id)
    async function remove() {
      const current = ids.get(id)
      if (!current) return
      try { await loader.resolve(current).dispose() }
      finally {
        loader.remove(current)
        ids.delete(id)
        await loader.await()
      }
    }
    async function create() {
      const entry = await loader.create({ name: id, disabled, config })
      ids.set(id, entry)
      await loader.await()
      if (pluginFailed(id, entry)) throw new Error('插件版本加载失败，请查看插件日志')
    }
    if (tasksRunning()) return false
    const resume = (context.get('mas.runner') as Runner | undefined)?.pauseStarts()
    let unloading = true
    try {
      await remove()
      unloading = false
      await activate()
      await create()
      await commit()
      return true
    } catch (error) {
      await remove()
      restore()
      if (old) await create()
      if (old && unloading) return false
      throw error
    } finally { resume?.() }
  }

  function assertReleaseMode(id: string) {
    if (hotReloading) throw new Error('插件正在热重载，请稍后重试')
    if (builtins.usingSource(id) || process.env.MAS_IGNORE_PLUGIN_RELEASES === '1') throw new Error('当前正在联调源码或忽略发行版本，无法切换市场版本')
  }

  async function applyBuiltinSelection(id: string, prior: ReleaseSelection | undefined, idle = false) {
    try {
      const selection = releases.get(id)
      const release = selection ? selectedRelease(options.dataDir, selection) : builtins.bundledRelease(id)
      const version = release?.version ?? builtins.bundledVersion(id)
      const old = catalog.get(id)
      // Bootstrap services need a fresh host.
      if (old?.required || ['auth', 'hmr', 'setup'].includes(id) || storage.activeDriver?.id === id ||
        builtins.release(id)?.restartRequired || release?.restartRequired || unreadableConfigs.has(id)) {
        return { id, version, ...restartWhenIdle(id) }
      }
      // The market may be serving this very request, so it switches after the request settles.
      if (tasksRunning() || id === 'market' && !idle) return { id, version, ...switchWhenIdle(id) }
      const next = release && await builtins.releasedFeature(release)
      let undo: (() => void) | undefined
      const switched = await replaceEntry(id, async () => {
        undo = builtins.selectLive(id, selection ? release : undefined)
        const feature = next ?? await builtins.load(id)
        if (!feature) throw new Error('插件版本不可用')
        catalog.set(id, feature)
      }, () => {
        undo?.()
        if (old) catalog.set(id, old); else catalog.delete(id)
      })
      if (switched) return { id, version, restartRequired: false }
      return { id, version, ...(tasksRunning() ? switchWhenIdle(id) : restartWhenIdle(id)) }
    } catch (error) {
      if (prior) await database.put(releaseCollection, prior); else await database.remove(releaseCollection, id)
      throw error
    }
  }

  function requestRuntimeRestart() {
    if (!options.restartRuntime) throw new Error('此宿主未提供 Runtime 重启入口')
    if (setup?.busy || adding.size || hotReloading || restartLease || tasksRunning()) throw new Error('仍有任务或插件操作进行中，请稍后重启')
    const resume = (context.get('mas.runner') as Runner | undefined)?.pauseStarts()
    restartLease = setTimeout(options.restartRuntime, 200)
    context.effect(() => () => resume?.())
    return { message: '正在重启 Runtime' }
  }

  const canRestart = (actor?: AccessPrincipal) => !!options.restartRuntime && (actor?.role === 'admin' || !!getAccess()?.allows(actor, { capability: 'system.manage' }))
  await context.use({ name: 'mas-runtime-control', apply(ctx) {
    ctx.provide('mas.runtime-control', {
      canRestart,
      restart(actor?: AccessPrincipal) {
        if (!canRestart(actor)) throw new Error('当前账号或宿主不允许重启 Runtime')
        return requestRuntimeRestart()
      },
      /** Restarts once no task or plugin operation is running. False when this host cannot restart itself. */
      restartWhenIdle() {
        if (!options.restartRuntime) return false
        runtimeRestart = true
        scheduleSwitches()
        return true
      },
    })
  } })
  function applyMessage(result: { restartRequired: boolean; deferred?: boolean; autoRestart?: boolean }, switched: string) {
    return result.deferred ? '已暂存，任务结束后自动切换到新版本' : result.autoRestart ? '已暂存，空闲时自动重启以应用新版本'
      : result.restartRequired ? '已暂存，重启后应用新版本' : switched
  }
  const pluginManager = {
    /** What a package version still needs from this host, checked before downloading it. */
    compatibility(manifest: unknown) {
      return unmetRequirements(manifest && typeof manifest === 'object' ? manifest as Record<string, any> : {}, hostDependencyVersion)
    },
    /** The running Runtime, and whether it can update itself from npm. */
    runtime() {
      return { version: runtimeVersion(), onlineUpdates: !!launcherInfo() && !!options.restartRuntime }
    },
    restartForUpdates() {
      if (!this.list().some(p => p.pendingVersion)) throw new Error('没有等待重启的插件更新')
      return requestRuntimeRestart()
    },
    /** Keeps pending versions from switching or restarting the Runtime while the caller works. */
    holdUpdates() {
      const hold = Symbol('update-hold')
      updateHolds.add(hold)
      return () => {
        if (updateHolds.delete(hold)) scheduleSwitches()
      }
    },
    builtinId: builtinPluginId,
    async retainOptionalBundle() {
      preventSetupReconfiguration()
      const retained: { name: string; version: string }[] = []
      const failures: { name: string; error: string }[] = []
      if (hotReloading) throw new Error('插件正在热重载')
      for (const release of builtins.optionalBundled()) {
        if (!catalog.has(release.id) || adding.has(release.id)) continue
        const selection = releases.get(release.id)
        const activeKey = builtins.release(release.id)?.key
        if (activeKey && (selection?.key === activeKey || selection?.previous?.key === activeKey)) continue
        adding.add(release.id)
        try {
          const entry = ids.get(release.id)
          const enabled = !!entry && !loader.resolve(entry).disabled
          await retainBundledRelease(database, options.dataDir, release, enabled, !!selection)
          retained.push({ name: release.name, version: release.version })
        } catch (error) {
          failures.push({ name: release.name, error: error instanceof Error ? error.message : String(error) })
        } finally { adding.delete(release.id) }
      }
      publish()
      return { retained, failures }
    },
    async useVersion(id: string, version: string, archive?: string, name?: string) {
      preventSetupReconfiguration()
      if (builtinPluginId(builtinPackageName(id)) !== id) throw new Error('没有此官方插件')
      if (adding.has(id)) throw new Error('该插件正在更新')
      assertReleaseMode(id)
      if (archive && (archive.length > 20 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(archive))) throw new Error('插件归档无效或过大')
      adding.add(id)
      try {
        const prior = releases.get(id)
        const active = builtins.release(id)
        const staged = await stageBuiltinRelease(database, options.dataDir, id, version,
          archive ? Buffer.from(archive, 'base64') : undefined, { name, activeKey: active?.key })
        const applied = await applyBuiltinSelection(id, prior)
        return { ...staged, ...applied, message: applyMessage(applied, '已切换版本') }
      }
      finally { adding.delete(id); publish() }
    },
    async resetVersion(id: string) {
      preventSetupReconfiguration()
      if (builtinPluginId(builtinPackageName(id)) !== id || adding.has(id)) throw new Error('插件不存在或正在更新')
      assertReleaseMode(id)
      const release = releases.get(id)
      const active = builtins.release(id)
      const activeKey = active?.key
      if (!release && active && activeKey) {
        await database.put(releaseCollection, { id, key: activeKey, version: active.version })
        publish()
        return { id, version: builtins.version(id), restartRequired: false }
      }
      if (release && release.key !== activeKey) {
        if (release.previous && release.previous.key === activeKey) await database.put(releaseCollection, { id, ...release.previous })
        else await database.remove(releaseCollection, id)
        publish()
        return { id, version: builtins.version(id), restartRequired: false }
      }
      if (release?.previous) {
        const { key, version } = release
        await database.put(releaseCollection, { id, ...release.previous, previous: { key, version } })
      } else if (builtins.bundledVersion(id)) {
        await database.remove(releaseCollection, id)
      } else throw new Error('尚无可回退的插件版本')
      adding.add(id)
      try { return await applyBuiltinSelection(id, release) }
      finally { adding.delete(id); publish() }
    },
    async resetMarketVersion(name: string) {
      preventSetupReconfiguration()
      const plugin = currentMarketPlugin(name)
      if (!plugin) throw new Error('市场插件尚未安装')
      if (adding.has(plugin.id) || hotReloading) throw new Error('插件正在更新')
      if (!plugin.pending && !plugin.previous) throw new Error('尚无可回退的插件版本')
      if (!plugin.pending && plugin.previous) {
        const restored = await this.install(plugin.previous.name, plugin.previous.source)
        return { ...restored, version: plugin.previous.name.match(/@([^@]+)$/u)?.[1] }
      }
      const next = { ...plugin, pending: undefined }
      await database.put('external-plugins', next)
      external.set(next.id, next)
      publish()
      return { id: next.id, version: next.name.match(/@([^@]+)$/u)?.[1], restartRequired: false }
    },
    list: () => [...[...catalog.values(), ...[...external.values()].map(externalFeature)].map(describe),
      ...releases.list().filter(release => !catalog.has(release.id)).map(release => ({
        id: release.id, name: builtinPackageName(release.id), packageName: builtinPackageName(release.id),
        ...displayPreferences(display, release.id, builtinPluginGroup(release.id)),
        status: '待重启或加载失败', enabled: false, pendingVersion: release.version, pendingApply: 'restart' as const,
        description: '重启服务后加载已暂存的插件版本。若仍不可用，请检查系统日志。',
      }))],
    groups: () => customPluginGroups(display),
    async createGroup(name: string): Promise<void> {
      const group = displayName(name, 48)
      if ([...pluginManager.groups(), ...pluginManager.list().map(plugin => plugin.defaultGroup)].some(existing =>
        existing?.toLowerCase() === group.toLowerCase())) throw new Error('此分组已存在')
      await addPluginGroup(database, group)
      publish()
    },
    async moveGroup(id: string, group?: string | null): Promise<void> {
      const plugins = pluginManager.list()
      if (!plugins.some(plugin => plugin.id === id)) throw new Error('插件不存在')
      if (typeof group === 'string' && !pluginManager.groups().includes(group) && !plugins.some(plugin => plugin.defaultGroup === group)) {
        throw new Error('分组不存在')
      }
      await database.transaction(tx => saveDisplayPreferences(tx, id, { group }))
      publish()
    },
    async rename(id: string, name: string): Promise<void> {
      if (!installedFeature(id) && !releases.has(id)) throw new Error('插件不存在')
      const label = displayName(name, 80) || undefined
      await database.transaction(tx => saveDisplayPreferences(tx, id, { label }))
      publish()
    },
    async detail(id: string) {
      const feature = installedFeature(id)
      if (!feature) throw new Error('插件不存在')
      const schema = schemas.get(id)
      const wire: SchemaNode | undefined = schema ? describeSchema(schema) : pluginSchemas.get(id)?.schema
      const featureLinks: Record<string, string> = { home: '/', scripts: '/scripts', 'script-manager': '/scripts', scheduler: '/scheduler', plans: '/plans', history: '/history',
        market: '/market', settings: '/settings', 'theme-suzuran': '/settings', logger: '/logs', community: '/community', emulators: '/emulators', games: '/games', blockly: '/blockly' }
      const placement = (context.get('mas.settings') as SettingsService | undefined)?.locationFor(id)
      const credential = id === 'auth' ? auth.configuration() : undefined
      const profiles = schema && id !== 'auth' && id !== 'setup' ? publicPluginProfiles(await readPluginProfiles(database, id)) : undefined
      const config = credential ? authPluginConfig() : await readConfig(id).catch(() => undefined)
      const summary = describe(feature)
      const target = placement ?? (feature.adapter ? `/scripts/new/${feature.id}` : featureLinks[id])
      const href = summary.status === '已启用' && target && getUI().resolve(target) ? target : undefined
      const configError = unreadableConfigs.has(id) ? configUnavailable : undefined
      let configValidationError: string | undefined
      if (schema && !configError && id !== 'auth') {
        try { parseConfig(schema, config) }
        catch (error) { configValidationError = (error as Error).message }
      }
      const entryId = ids.get(id)
      const fiber = entryId ? loader.resolve(entryId).innerFiber : undefined
      const staticServices = pluginServices(id)
      const provides = [...new Set([...(staticServices?.provides ?? []), ...Array.from(fiber?.provisions ?? [], service => service.name)])].sort()
      const dependsOn = [...new Set([...(staticServices?.dependsOn ?? []), ...Object.keys(fiber?.inject ?? {})])].sort()
      const optionalServices = [...new Set(catalog.get(id)?.optionalServices ?? [])].filter(name => !dependsOn.includes(name)).sort()
      return { ...summary, href, provides, dependsOn, optionalServices, panels: placement ? [] : getUI().panels.get(id) ?? [],
        profiles: configError ? undefined : profiles,
        credentialConfigured: credential?.configured, schema: wire, editable: !!schema && !configError &&
          (id !== 'setup' || pluginStates.get('setup')?.enabled === false),
        configError, configValidationError,
        canInspect: external.has(id) && !inspected.has(id) && !configError,
        config: wire ? publicConfig(wire,
          config === undefined && wire.meta?.required !== true && ['object', 'intersect', 'dict'].includes(wire.type) ? {} : config) : undefined }
    },
    async inspect(id: string) {
      if (!external.has(id)) throw new Error('请选择已登记的第三方插件')
      if (hotReloading || adding.has(id)) throw new Error('插件配置正在更新')
      if (unreadableConfigs.has(id)) throw new Error(configUnavailable)
      adding.add(id)
      try {
        await loader.import(id)
      } catch {
        throw new Error('无法载入插件声明，请检查模块入口与依赖')
      } finally {
        adding.delete(id)
        publish()
      }
    },
    async save(id: string, draft: unknown, profileId?: string) {
      preventSetupReconfiguration()
      const schema = schemas.get(id)
      const entryId = ids.get(id)
      if (!schema || !entryId) throw new Error('该插件的配置 Schema 尚未加载')
      if (hotReloading || adding.has(id)) throw new Error('插件配置正在更新')
      if (profileId !== undefined && (await readPluginProfiles(database, id)).active !== profileId) throw new Error('生效的配置已切换，请刷新后再保存')
      preventBusyReconfiguration(id)
      adding.add(id)
      try {
        if (id === 'auth') {
          await auth.configure(draft)
          return authPluginConfig()
        }
        const wire = describeSchema(schema)
        const current = await readConfig(id)
        if (id === 'setup') {
          if (pluginStates.get(id)?.enabled !== false || !loader.resolve(entryId).disabled ||
              !draft || typeof draft !== 'object' || !('initialized' in draft) || draft.initialized !== false) {
            throw new Error('请在完成初始化后关闭「已初始化」开关，并重启后端')
          }
          const next = { initialized: false }
          const secret = await vault.seal(id, JSON.stringify(next))
          await database.transaction(async tx => {
            await tx.put('plugin-config', { id, secret })
            await tx.remove('initialization', 'wizard')
            await tx.remove('initialization', 'setup')
            await tx.put('initialization', { id: 'rerun' })
            await tx.put('plugins', { id, enabled: true })
          })
          return next
        }
        const next = mergeConfig(wire, current, draft)
        parseConfig(schema, next)
        const secret = await vault.seal(id, JSON.stringify(next ?? null))
        await applyPluginConfig(id, entryId, current, next, () => database.put('plugin-config', { id, secret }))
        return publicConfig(wire, next)
      } finally { adding.delete(id); publish() }
    },
    async reload(id: string) {
      preventSetupReconfiguration()
      const entryId = ids.get(id)
      if (!entryId || id === 'setup') throw new Error('该插件无法重载配置')
      if (hotReloading || adding.has(id)) throw new Error('插件配置正在更新')
      if (unreadableConfigs.has(id)) throw new Error(configUnavailable)
      preventBusyReconfiguration(id)
      adding.add(id)
      try {
        const entry = loader.resolve(entryId)
        if (!entry.disabled && entry.innerFiber?.state === 2) {
          await entry.innerFiber.restart()
          await loader.await()
        } else if (!entry.disabled) {
          await loader.update(entryId, { config: id === 'auth' ? authPluginConfig() : await readConfig(id) })
          await loader.await()
        }
        if (!entry.disabled && pluginFailed(id, entryId)) throw new Error('插件重载失败，请查看后端日志')
      } finally { adding.delete(id); publish() }
    },
    async cloneProfile(id: string, name: string) {
      requireProfileSchema(id)
      if (hotReloading || adding.has(id)) throw new Error('插件配置正在更新')
      const profile = await database.transaction(async tx => {
        const profiles = await readPluginProfiles(tx, id)
        const profile = { id: randomUUID(), name: displayName(name, 80), secret: (await tx.get('plugin-config', id))?.secret }
        if (profiles.items.some(item => item.name === profile.name)) throw new Error('此配置名称已存在')
        profiles.items.push(profile)
        await savePluginProfiles(tx, profiles)
        return profile
      })
      publish()
      return { id: profile.id, name: profile.name }
    },
    async renameProfile(id: string, profileId: string, name: string) {
      requireProfileSchema(id)
      if (hotReloading || adding.has(id)) throw new Error('插件配置正在更新')
      await database.transaction(async tx => {
        const profiles = await readPluginProfiles(tx, id)
        const profile = profiles.items.find(item => item.id === profileId)
        if (!profile) throw new Error('配置不存在')
        const next = displayName(name, 80)
        if (profiles.items.some(item => item.id !== profileId && item.name === next)) throw new Error('此配置名称已存在')
        profile.name = next
        await savePluginProfiles(tx, profiles)
      })
      publish()
    },
    async removeProfile(id: string, profileId: string) {
      requireProfileSchema(id)
      if (hotReloading || adding.has(id)) throw new Error('插件配置正在更新')
      await database.transaction(async tx => {
        const profiles = await readPluginProfiles(tx, id)
        if (profiles.active === profileId) throw new Error('请先切换到另一份配置')
        profiles.items = profiles.items.filter(item => item.id !== profileId)
        await savePluginProfiles(tx, profiles)
      })
      publish()
    },
    async switchProfile(id: string, profileId: string) {
      preventSetupReconfiguration()
      const schema = requireProfileSchema(id)
      const entryId = ids.get(id)
      if (!entryId) throw new Error('插件不存在')
      if (hotReloading || adding.has(id)) throw new Error('插件配置正在更新')
      preventBusyReconfiguration(id)
      const profiles = await readPluginProfiles(database, id)
      if (profiles.active === profileId) return
      const active = profiles.items.find(item => item.id === profiles.active)
      const target = profiles.items.find(item => item.id === profileId)
      if (!active || !target) throw new Error('配置不存在')
      adding.add(id)
      try {
        const current = await readConfig(id)
        const next = await decryptConfig(id, target.secret)
        if (next !== undefined || !loader.resolve(entryId).disabled) parseConfig(schema, next)
        active.secret = (await database.get('plugin-config', id))?.secret
        const secret = target.secret
        delete target.secret
        profiles.active = target.id
        await applyPluginConfig(id, entryId, current, next, () => database.transaction(async tx => {
          if (secret) await tx.put('plugin-config', { id, secret })
          else await tx.remove('plugin-config', id)
          await savePluginProfiles(tx, profiles)
        }))
      } finally { adding.delete(id); publish() }
    },
    workspaceOptions: workspaceRoot ? async () => (await listWorkspacePlugins(workspaceRoot))
      .filter(plugin => !external.has(workspacePluginId(workspaceRoot, plugin.folder)))
      .map(plugin => ({ value: plugin.folder, label: `${plugin.name} · ${plugin.folder}` })) : undefined,
    async loadOptions() {
      const dev = await developmentRoot()
      const [workspaces, development] = await Promise.all([
        workspaceRoot ? listWorkspacePlugins(workspaceRoot) : [],
        dev ? listWorkspacePlugins(dev) : [],
      ])
      const root = dev && await realpath(pluginRoot)
      return [
        ...this.list().map(plugin => ({ kind: 'installed', id: plugin.id,
          label: (overrides.has(plugin.id) ? '本地源码 · ' : '') + (('label' in plugin && plugin.label) || plugin.name),
          packageName: plugin.packageName, enabled: plugin.enabled, available: ids.has(plugin.id) && plugin.id !== 'setup' &&
            (plugin.id !== 'hmr' || hmrCapable) && !('required' in plugin && plugin.required) })),
        ...workspaces.filter(plugin => workspaceRoot && !external.has(workspacePluginId(workspaceRoot, plugin.folder)))
          .map(plugin => ({ kind: 'workspace', id: plugin.folder, label: plugin.name, packageName: plugin.name })),
        ...development.flatMap(plugin => {
          const source = root && pathInWorkspace(root, plugin.entry)?.replaceAll(sep, '/')
          return source && !external.has(`local:${source}`)
            ? [{ kind: 'development', id: plugin.folder, label: plugin.name, packageName: plugin.name }] : []
        }),
      ]
    },
    async load(kind: PluginLoadKind, id: string) {
      if (kind === 'workspace') {
        if (!workspaceRoot) throw new Error('当前宿主未启用插件工作区')
        id = (await this.installWorkspace(id)).id
      } else if (kind === 'development') {
        const dev = await developmentRoot()
        const plugin = dev && await readWorkspacePlugin(dev, id)
        const source = plugin && pathInWorkspace(await realpath(pluginRoot), plugin.entry)?.replaceAll(sep, '/')
        if (!source) throw new Error('本地开发插件不可用，请检查目录、清单和入口')
        id = (await this.install(plugin.name, source)).id
      }
      const entryId = ids.get(id)
      if (!entryId) throw new Error('插件不存在或尚未生效')
      if (loader.resolve(entryId).disabled) await this.toggle(id, true)
      return { id, enabled: true }
    },
    async installWorkspace(folder: string) {
      return this.install('', workspaceSource(folder))
    },
    async install(name: string, source: string) {
      if (hotReloading) throw new Error('插件正在热重载，请稍后安装')
      if (isAbsolute(source)) {
        const requested = resolve(source)
        const selected = await realpath(requested)
        const delta = pathInWorkspace(await realpath(pluginRoot), selected)
        const workspaceEntry = workspaceRoot && workspacePath && (pathInWorkspace(workspacePath, requested)
          ?? pathInWorkspace(workspaceRoot, requested) ?? pathInWorkspace(workspaceRoot, selected))
        if (workspaceRoot && workspaceEntry) {
          const folder = workspaceEntry.split(sep)[0]
          const workspace = await readWorkspacePlugin(workspaceRoot, folder)
          if (workspace?.entry !== selected) throw new Error('请选择工作区插件清单中的入口，或使用工作区登记')
          source = workspaceSource(workspace.folder)
        } else if (delta) source = delta
        else {
          if (!isPluginModuleEntry(selected) || !(await stat(selected)).isFile()) throw new Error('请选择独立的 JavaScript 或 TypeScript 模块')
          const folder = `import-${randomUUID()}`
          await mkdir(resolve(pluginRoot, folder))
          source = `${folder}/${basename(selected)}`
          await copyFile(selected, resolve(pluginRoot, source))
        }
      }
      preventSetupReconfiguration()
      const { workspace, metadata } = await pluginModule(source)
      if (workspace) {
        name = workspace.name
        source = workspaceSource(workspace.folder)
      }
      const marketName = marketplaceName({ name, source })
      const previous = marketName && currentMarketPlugin(marketName) || undefined
      const id = workspace && workspaceRoot ? workspacePluginId(workspaceRoot, workspace.folder)
        : previous?.id ?? (marketName ? `npm:${marketName}` : `local:${source.replaceAll('\\', '/')}`)
      if (hotReloading) throw new Error('插件正在热重载，请稍后安装')
      if (adding.has(id)) throw new Error('插件正在更新')
      if (previous) {
        if (previous.source === source || previous.pending?.source === source) throw new Error('该插件版本已登记')
        adding.add(id)
        try {
          const old = await pluginModule(previous.source).catch(() => undefined)
          const activeEntry = ids.get(id)
          const unknownActive = !old && activeEntry && loader.resolve(activeEntry).innerFiber?.state === 2
          const live = !unknownActive && !unreadableConfigs.has(id) && !requiresRestart(old?.metadata) && !requiresRestart(metadata)
          if (live && !tasksRunning()) {
            const next = { ...previous, name, source, pending: undefined, previous: { name: previous.name, source: previous.source } }
            const switched = await replaceEntry(id, () => { external.set(id, next) }, () => external.set(id, previous),
              () => database.put('external-plugins', next))
            if (switched) return { id, restartRequired: false }
          }
          const staged = { ...previous, pending: { name, source } }
          database.put('external-plugins', staged)
          external.set(id, staged)
          return { id, ...(live && tasksRunning() ? switchWhenIdle(id) : restartWhenIdle(id)) }
        } finally { adding.delete(id); publish() }
      }
      if (external.has(id)) throw new Error('插件已登记')
      adding.add(id)
      try {
        rememberPackage(id, metadata)
        const plugin = { id, name, source, enabled: false }
        external.set(id, plugin)
        try {
          ids.set(id, await loader.create({ name: id, disabled: true }))
          await database.put('external-plugins', plugin)
        } catch (error) {
          external.delete(id)
          throw error
        }
        return { id }
      } finally { adding.delete(id) }
    },
    async uninstall(id: string) {
      if (!external.has(id)) throw new Error('只能卸载额外登记的本地插件')
      if (hotReloading || adding.has(id)) throw new Error('插件配置正在更新')
      adding.add(id)
      try {
        const entry = ids.get(id)!
        await loader.update(entry, { disabled: true })
        loader.remove(entry)
        await loader.await()
        await database.transaction(async tx => {
          await tx.remove('external-plugins', id)
          await tx.remove('plugins', id)
          await tx.remove('plugin-schema', id)
          await tx.remove('plugin-services', id)
          await tx.remove('plugin-config', id)
          await clearPluginPreferences(tx, id)
        })
        schemas.delete(id)
        localPackages.delete(id)
        inspected.delete(id)
        failedImports.delete(id)
        unreadableConfigs.delete(id)
        ids.delete(id)
        external.delete(id)
      } finally { adding.delete(id) }
    },
    async toggle(id: string, requested?: boolean) {
      preventSetupReconfiguration()
      if (id === 'setup') throw new Error('初始化插件由向导自动管理')
      const feature = installedFeature(id)
      const entryId = ids.get(id)
      if (!feature || !entryId) throw new Error('插件不存在')
      if (feature.required) throw new Error('该运行组件为必需组件')
      if (hotReloading || adding.has(id)) throw new Error('插件配置正在更新')
      const enabled = requested ?? loader.resolve(entryId).disabled
      if (enabled && id === 'hmr' && !hmrCapable) throw new Error('当前后端缺少 HMR 所需的 Node.js 启动参数')
      if (enabled && unreadableConfigs.has(id)) throw new Error(configUnavailable)
      if (enabled && id === 'auth') auth.assertConfigured()
      if (!enabled && id === 'auth' && !auth.hasApiToken() && (!options.desktopToken || !auth.desktopAutoLogin())) {
        throw new Error('停用密码登录前，请配置 MAS_TOKEN 或启用 Desktop 自动登录，以保留超级管理员访问权限')
      }
      if (!enabled || id === 'maa-updates') preventBusyReconfiguration(id)
      adding.add(id)
      try {
        if (enabled && id !== 'auth') {
          if (external.has(id) && !inspected.has(id)) await loader.import(id)
          const schema = schemas.get(id)
          if (schema) parseConfig(schema, await readConfig(id))
        }
        try {
          await loader.update(entryId, { disabled: !enabled,
            ...(enabled && id === 'auth' ? { config: authPluginConfig() } : {}) })
          await loader.await()
          if (enabled && pluginFailed(id, entryId)) throw new Error('Plugin start failed')
        } catch {
          if (enabled) await loader.update(entryId, { disabled: true }).catch(() => undefined)
          throw new Error(enabled ? '插件启动失败，请查看后端日志' : '插件停用失败，请查看后端日志')
        }
        await database.put('plugins', { id: enableSetting(id), enabled })
        if (id === 'auth') auth.setEnabled(enabled)
        return describe(feature)
      } finally {
        adding.delete(id)
        publish()
      }
    },
  }
  await context.use({ name: 'mas-plugin-manager', apply(ctx) { ctx.provide('mas.plugins', pluginManager) } })
  for (const feature of catalog.values()) {
    const authEntry = feature.id === 'auth'
    const credential = authEntry ? auth.configuration() : undefined
    const config = credential ? authPluginConfig() : await readConfig(feature.id).catch(() => undefined)
    const persisted = pluginStates.get(enableSetting(feature.id))?.enabled
    const defaultEnabled = feature.id === 'setup' ? !!agreement : feature.id === 'hmr' ? !!options.hmr : feature.id === 'desktop' ? !!options.desktopHost
      : feature.id.startsWith('storage-') ? false
      : !feature.id.match(/^notification-(?!center$)/u) && builtins.bundledByDefault(feature.id)
        && (feature.id !== 'logger' || !options.headless)
    const enabled = authEntry ? authEnabled : feature.required || (feature.id !== 'hmr' || hmrCapable) && !unreadableConfigs.has(feature.id) &&
      (typeof persisted === 'boolean' ? persisted : defaultEnabled)
    let entry = await loader.create({ name: feature.id, disabled: !enabled, config })
    await loader.await()
    while (enabled && loader.resolve(entry).innerFiber?.state === 3 && builtins.rejectStaged(feature.id)) {
      const fallback = await builtins.load(feature.id)
      if (!fallback) break
      loader.remove(entry)
      await loader.await()
      catalog.set(feature.id, fallback)
      if (isSchema(fallback.component.Config)) schemas.set(feature.id, fallback.component.Config)
      else schemas.delete(feature.id)
      entry = await loader.create({ name: fallback.id, disabled: false, config })
      await loader.await()
    }
    ids.set(feature.id, entry)
  }
  for (const plugin of await database.list('external-plugins')) {
    const folder = workspaceFolder(plugin.source)
    if (folder !== undefined && (!workspaceRoot || plugin.id !== workspacePluginId(workspaceRoot, folder))) continue
    if (!marketplaceName(plugin)) {
      const local = await pluginModule(plugin.source).catch(() => undefined)
      rememberPackage(plugin.id, local?.metadata)
    }
    const pending = process.env.MAS_IGNORE_PLUGIN_RELEASES === '1' ? undefined : plugin.pending
    let selected = pending ? { ...plugin, ...pending, pending: undefined, previous: { name: plugin.name, source: plugin.source } } : plugin
    if (pending) try { await pluginModule(pending.source) }
    catch (error) {
      selected = { ...plugin, pending: undefined }
      context.logger('loader').warn(`市场插件 ${plugin.id} 的待更新入口不可用，已保留上一版本。${(error as Error).message}`)
    }
    external.set(plugin.id, selected)
    const config = await readConfig(plugin.id).catch(() => undefined)
    const disabled = unreadableConfigs.has(plugin.id) || pluginStates.get(plugin.id)?.enabled !== true
    let entry = await loader.create({ name: plugin.id, disabled, config })
    await loader.await()
    if (pending && (failedImports.has(plugin.id) || !disabled && pluginFailed(plugin.id, entry))) {
      loader.remove(entry)
      await loader.await()
      selected = { ...plugin, pending: undefined }
      external.set(plugin.id, selected)
      entry = await loader.create({ name: plugin.id, disabled, config })
      await loader.await()
      context.logger('loader').warn(`市场插件 ${plugin.id} 更新后启动失败，已恢复上一版本。`)
    }
    ids.set(plugin.id, entry)
    if (pending) await database.put('external-plugins', selected)
  }
  pluginsReady = true
  await setup?.reconcile()
  const root = options.webDir || builtins.webRoot() || fileURLToPath(new URL('../dist/web/', import.meta.url))
  function sameOrigin(request: IncomingMessage): boolean {
    try {
      const host = request.headers.host
      if (!host) return false
      const origin = request.headers.origin
      const proxied = proxyOrigin(request)
      if (proxied) return !origin || new URL(origin).origin === proxied.origin
      if (!options.remote && !isLoopback(new URL(`http://${host}`).hostname.replace(/^\[|\]$/gu, ''))) return false
      if (!origin) return true
      const address = new URL(origin)
      return (address.protocol === 'http:' || address.protocol === 'https:') && address.host.toLowerCase() === host.toLowerCase()
    } catch { return false }
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (!sameOrigin(request)) return json(response, 403, { error: '来源地址无权访问' })
    const passwordOnly = viaHttpsProxy(request)
    const accepting = () => publishing && (!passwordOnly || auth.isEnabled() || !!registrationFor(request))
    const unavailable = () => json(response, 503, { error: '控制台访问尚未就绪' })
    if (!accepting()) return unavailable()
    const url = new URL(request.url || '/', 'http://mas.local')
    const method = request.method
    if (method === 'GET' && url.pathname === '/health') return json(response, 200, { ok: true })
    if (!options.headless && url.pathname === '/api/auth/register') {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST')
        return json(response, 405, { error: '仅支持 POST' })
      }
      const input = await body(request)
      const registration = registrationFor(request)
      if (!registration || !registrationKey) return json(response, 409, { error: '超级管理员已注册，请登录' })
      if (registration.tokenRequired) {
        const digest = (value: string) => createHash('sha256').update(value).digest()
        if (typeof input.token !== 'string' || input.token.length > 256 || !timingSafeEqual(digest(input.token), digest(registrationKey))) {
          return json(response, 403, { error: '注册码无效，请查看 Runtime 数据目录中的 admin-registration.key' })
        }
      }
      const entry = ids.get('auth')
      if (!entry || !publishing || hotReloading || adding.has('auth')) return unavailable()
      adding.add('auth')
      try {
        const credentials = await auth.prepareCredentials({ username: input.username, password: input.password })
        if (!publishing) return unavailable()
        try {
          await loader.update(entry, { disabled: false, config: { username: credentials.username, desktopAutoLogin: true } })
          await loader.await()
          if (pluginFailed('auth', entry)) throw new Error('控制台认证插件启动失败，请查看后端日志')
          const result = await auth.register(request, credentials, passwordOnly)
          response.setHeader('set-cookie', result.cookie)
          await unlink(registrationFile).catch(() => {})
          publish()
          return json(response, 200, authStatus(request, result.identity))
        } catch (error) {
          if (!auth.configuration().configured) {
            await loader.update(entry, { disabled: true })
            await loader.await()
          }
          throw error
        }
      } finally { adding.delete('auth') }
    }
    if (!options.headless && url.pathname === '/api/auth') {
      if (method === 'GET') return json(response, 200, authStatus(request))
      if (method !== 'POST') {
        response.setHeader('allow', 'GET, POST')
        return json(response, 405, { error: '仅支持 GET 和 POST' })
      }
      if (registrationFor(request)) return json(response, 409, { error: '请先注册超级管理员' })
      const input = await body(request)
      if (!accepting()) return unavailable()
      const result = await auth.login(request, input, passwordOnly)
      if (!accepting()) return unavailable()
      if (result.status === 429) {
        response.setHeader('retry-after', String(result.retryAfter))
        return json(response, 429, { error: '登录尝试次数过多，请稍后重试' })
      }
      if (result.status === 401) return json(response, 401, { error: '凭据无效' })
      const status = authStatus(request, result.identity)
      if (!status.authenticated) return json(response, 503, { error: '当前 WebUI 未提供普通账号访问能力' })
      response.setHeader('set-cookie', result.cookie)
      return json(response, 200, status)
    }
    if (!options.headless && url.pathname === '/api/auth/logout') {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST')
        return json(response, 405, { error: '仅支持 POST' })
      }
      response.setHeader('set-cookie', auth.logout(request, passwordOnly))
      return json(response, 200, authStatus(request))
    }
    const registry = getUI()
    const extension = registry?.routes.get(url.pathname)
    if (extension) {
      const access = requestAccess(request)
      if (!access) return json(response, 401, { error: '请先登录' })
      if (method !== 'POST') {
        response.setHeader('allow', 'POST')
        return json(response, 405, { error: '仅支持 POST' })
      }
      const input = await body(request)
      if (!accepting()) return unavailable()
      const current = requestAccess(request)
      if (!current) return json(response, 401, { error: '请先登录' })
      if (current.actor.role !== 'admin' && !registry.allowsRoute(current, url.pathname, input)) {
        return json(response, 403, { error: '无权访问此接口' })
      }
      await extension(request, response, input, current.actor)
      return
    }
    if (options.headless) return json(response, 404, { error: 'Web 控制台已停用' })
    if (url.pathname.startsWith('/api/')) {
      const access = requestAccess(request)
      if (!access) return json(response, 401, { error: '请先登录' })
      const admin = access.actor.role === 'admin'
      const ui = registry
      if (method === 'GET' && url.pathname === `${api}/pages`) {
        const pages = admin ? [...ui.pages.values()] : ui.visiblePages(access)
        return json(response, 200, { pages: pages.map(page => ui.describePage(page, access)), revision: admin ? revision : 0,
          appearance: admin ? getThemes()?.snapshot() : undefined })
      }
      if (method === 'GET' && url.pathname === `${api}/page`) {
        const path = url.searchParams.get('path')
        if (!path || !path.startsWith('/') || path.startsWith('//')) return json(response, 400, { error: '页面地址无效' })
        const page = ui.resolve(path.length > 1 ? path.replace(/\/$/, '') : path, access)
        return json(response, page ? 200 : 404, page ? { page: ui.describePage(page, access) } : { error: '页面不存在或对应插件未启用' })
      }
      const themeAsset = url.pathname.startsWith(themeAssetPrefix)
      if ((method === 'GET' || method === 'HEAD') && (themeAsset || url.pathname.startsWith(viewAssetPrefix))) {
        const asset = themeAsset ? (admin ? await getThemes()?.asset(url.pathname) : undefined) : await ui.viewAsset(url.pathname, access)
        if (!accepting()) return unavailable()
        if (!asset) return json(response, 404, { error: '页面资源不存在' })
        const headers = { 'content-type': asset.type, 'cache-control': 'no-store',
          'content-security-policy': 'sandbox', 'x-content-type-options': 'nosniff' }
        const buffered = 'body' in asset && asset.body
        // Video backgrounds are fetched in ranges; browsers need them to loop and to start before the file is complete.
        const range = !buffered && asset.size > 0 ? /^bytes=(\d*)-(\d*)$/u.exec(request.headers.range ?? '') : null
        if (range && (range[1] || range[2])) {
          const last = asset.size - 1
          const start = range[1] ? Number(range[1]) : Math.max(0, asset.size - Number(range[2]))
          const end = range[1] && range[2] ? Math.min(Number(range[2]), last) : last
          if (start > end || start > last) {
            response.writeHead(416, { ...headers, 'content-range': `bytes */${asset.size}` })
            response.end()
            return
          }
          response.writeHead(206, { ...headers, 'accept-ranges': 'bytes', 'content-length': end - start + 1,
            'content-range': `bytes ${start}-${end}/${asset.size}` })
          if (method === 'HEAD') response.end()
          else createReadStream(asset.path, { start, end }).on('error', error => response.destroy(error)).pipe(response)
          return
        }
        response.writeHead(200, { ...headers, 'content-length': asset.size, ...(buffered ? {} : { 'accept-ranges': 'bytes' }) })
        if (method === 'HEAD') response.end()
        else if (buffered) response.end(buffered)
        else createReadStream(asset.path).on('error', error => response.destroy(error)).pipe(response)
        return
      }
      if (method === 'GET' && url.pathname.startsWith(`${api}/download/`)) {
        const id = url.pathname.slice(`${api}/download/`.length)
        const download = ui.downloads.get(id)
        const mayDownload = () => {
          const current = requestAccess(request)
          return current && current.actor.userId === access.actor.userId && current.actor.role === access.actor.role
            && (current.actor.role === 'admin' || ui.allowsDownload(current, id, url.searchParams))
        }
        if (!download || !mayDownload()) return json(response, 404, { error: '下载不存在' })
        const data = await download(url.searchParams, access.actor)
        if (!accepting()) return unavailable()
        if (!mayDownload()) return json(response, 404, { error: '下载不存在' })
        if (data === undefined) return json(response, 404, { error: '下载不存在' })
        if (DownloadFile.is(data)) {
          const input = await (data.open ? data.open() : open(data.path, 'r')).catch(() => undefined)
          const info = await input?.stat().catch(() => undefined)
          if (!input || !info?.isFile()) {
            await input?.close()
            return json(response, 404, { error: '下载文件不存在' })
          }
          if (!accepting() || !mayDownload()) {
            await input.close()
            return json(response, 404, { error: '下载不存在' })
          }
          response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': info.size, 'cache-control': 'no-store',
            'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(data.name)}`, 'x-content-type-options': 'nosniff' })
          const stream = input.createReadStream()
          response.once('close', () => stream.destroy())
          stream.on('error', error => response.destroy(error)).pipe(response)
          return
        }
        response.setHeader('content-disposition', `attachment; filename="mas-${id}.json"`)
        return json(response, 200, data)
      }
      if (method === 'POST' && [`${api}/query`, `${api}/actions`].includes(url.pathname)) {
        const { id, input = {} } = await body(request)
        if (!accepting()) return unavailable()
        if (typeof id !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) return json(response, 400, { error: '查询或操作格式无效' })
        const mutation = url.pathname.endsWith('/actions')
        const action = (mutation ? ui.actions : ui.queries).get(id)
        const current = requestAccess(request)
        if (!current) return json(response, 401, { error: '请先登录' })
        if (current.actor.role !== 'admin' && (!action || !ui.allowsHandler(current, mutation, id, input as Input))) {
          return json(response, 403, { error: '无权执行此操作' })
        }
        if (!action) return json(response, 404, { error: '当前插件未注册此操作' })
        const isCurrent = () => {
          if (!accepting()) return false
          const active = requestAccess(request)
          return !!active && active.actor.role === current.actor.role && active.actor.userId === current.actor.userId
            && (active.actor.role === 'admin' || ui.allowsHandler(active, mutation, id, input as Input))
        }
        const data = await action(input as Input, current.actor, isCurrent)
        if (!mutation && !isCurrent()) return json(response, 403, { error: '访问权限已变更' })
        if (mutation) publish()
        return json(response, 200, { data: data ?? null })
      }
      return json(response, 404, { error: 'API 不存在' })
    }
    if (method !== 'GET' && method !== 'HEAD') return json(response, 405, { error: '不支持的请求方法' })
    const pathname = decodeURIComponent(url.pathname)
    const admin = requestAccess(request)?.actor.role === 'admin'
    const communityFile = ['/community-sms-verification.js', '/miyoushe-verification.js',
      '/kuro-verification.html', '/jiaojiaojiao-verification.html', '/miyoushe-verification.html'].includes(pathname)
    let assetRoot = root
    if (communityFile) {
      const plugin = ids.get('community')
      if (!admin || !plugin || loader.resolve(plugin).disabled) return json(response, 404, { error: '页面资源不存在' })
      const packaged = builtins.packagedRoot('community')
      if (packaged && existsSync(resolve(packaged, 'dist/public'))) assetRoot = resolve(packaged, 'dist/public')
    }
    let file = resolve(assetRoot, `.${pathname}`)
    const inside = relative(assetRoot, file)
    if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return json(response, 403, { error: '路径无权访问' })
    if (pathname === '/' || !extname(pathname)) file = resolve(root, 'index.html')
    if (passwordOnly || !admin || communityFile) {
      const [webRoot, requested] = await Promise.all([realpath(assetRoot).catch(() => undefined), realpath(file).catch(() => undefined)])
      if (!webRoot || !requested) return json(response, 404, { error: '页面资源不存在' })
      const path = relative(webRoot, requested).split(sep).join('/')
      const extension = extname(path).toLowerCase()
      const shell = path === 'index.html' || path === 'masc-avatar.jpg'
        || (path.startsWith('assets/') && extension !== '.html' && Object.hasOwn(mime, extension))
      const adminResource = admin && path !== '..' && !path.startsWith('../') && !isAbsolute(path)
        && (path.startsWith('blockly-media/') || ['community-sms-verification.js', 'miyoushe-verification.js',
          'kuro-verification.html', 'jiaojiaojiao-verification.html', 'miyoushe-verification.html'].includes(path))
      if (!shell && !adminResource) return json(response, 404, { error: '页面资源不存在' })
      file = requested
    }
    const info = await stat(file).catch(() => undefined)
    if (!accepting()) return unavailable()
    if (!info?.isFile()) return json(response, 404, { error: 'WebUI 尚未构建，请运行 npm run build' })
    const contentPolicy = communityFile && pathname === '/kuro-verification.html'
      ? "sandbox allow-scripts allow-popups; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"
      : communityFile && ['/jiaojiaojiao-verification.html', '/miyoushe-verification.html'].includes(pathname)
        ? "sandbox allow-scripts; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"
        : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"
    response.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream', 'content-length': info.size,
      'cache-control': extname(file) === '.html' ? 'no-cache' : 'public, max-age=3600', 'x-content-type-options': 'nosniff',
      'content-security-policy': contentPolicy })
    if (method === 'HEAD') return response.end()
    createReadStream(file).on('error', error => response.destroy(error)).pipe(response)
  }

  const server = options.primaryServer ?? createServer()
  options.primaryServer?.removeAllListeners('request')
  server.on('request', (request, response) => {
    void handle(request, response).catch(error => {
      if (!response.headersSent && !response.destroyed) json(response, 400, { error: error instanceof Error ? error.message : String(error),
        ...fieldOf(error) })
      else response.destroy()
    })
  })
  server.on('upgrade', (request, socket, head) => {
    if (options.headless || !publishing || request.url !== `${api}/events` || !sameOrigin(request)
      || requestAccess(request)?.actor.role !== 'admin') {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    ws.handleUpgrade(request, socket, head, client => {
      socketRequests.set(client, request)
      const expiry = auth.sessionExpiry(request, viaHttpsProxy(request))
      if (expiry !== undefined) {
        const timer = setTimeout(() => {
          if (!requestAccess(request)) closeAuthSocket(client)
        }, Math.max(0, expiry - Date.now()))
        timer.unref()
        client.once('close', () => clearTimeout(timer))
      }
      // The console pings so it can notice a link that died without a close frame.
      client.on('message', data => {
        if (data.toString() === 'ping' && client.readyState === WebSocket.OPEN) client.send('{"type":"pong"}')
      })
      client.send(JSON.stringify({ type: 'snapshot', revision, heartbeat: true }))
    })
  })

  const announceAddress = () => {
    const address = server.address()
    if (address && typeof address !== 'string') context.emit('mas/web-listening', address)
  }
  if (options.logWebAddress && !options.headless) {
    if (server.listening) announceAddress()
    else server.on('listening', announceAddress)
  }
  if (!options.headless) {
    context.inject(['mas.settings', 'mas.ui'], ctx => registerListenerSettings(ctx, listenerSettings, auth, inheritedOrigin, () => {
      const address = server.address()
      return address && typeof address !== 'string' ? address : undefined
    }))
  }
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    publishing = false
    clearTimeout(eventTimer)
    clearTimeout(logEventTimer)
    clearTimeout(restartLease)
    clearTimeout(switchTimer)
    await setup?.close()
    const hmrEntry = ids.get('hmr')
    if (hmrEntry && !loader.resolve(hmrEntry).disabled) {
      await loader.update(hmrEntry, { disabled: true })
      await loader.await()
    }
    const scheduler = context.get('mas.scheduler') as Scheduler | undefined
    const workflow = context.get('mas.workflow') as WorkflowEngine | undefined
    const runner = context.get('mas.runner') as Runner | undefined
    for (const client of ws.clients) client.terminate()
    ws.close()
    await Promise.all([
      scheduler?.close(), workflow?.close(), runner?.close(),
      new Promise<void>(resolve => server.close(() => resolve())),
    ])
    try {
      for (const id of [...ids.values()].reverse()) if (id !== hmrEntry) await loader.update(id, { disabled: true })
      await context.fiber.dispose()
    } finally { await storage.close() }
  })()
  return { server, close }
}
