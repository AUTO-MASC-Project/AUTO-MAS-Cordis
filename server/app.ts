import { createMasFiles } from './files.ts'
import { ManagedFilesService } from './managed-files.ts'
import { FieldSecrets } from './field-secrets.ts'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { copyFile, lstat, mkdir, open, readFile, realpath, stat, unlink } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { Context, Inject, type Component } from 'cordis'
import { Loader } from '@cordisjs/loader'
import { WebSocket, WebSocketServer } from 'ws'
import appRelease from '../package.json' with { type: 'json' }
import { createBuiltinLoader } from './builtin-loader.ts'
import { checkRuntimePeer, runtimeVersion } from './plugin-compatibility.ts'
import { failureReason } from './plugin-failures.ts'
import { builtinPackageName, builtinPluginGroup, builtinPluginId, pluginPackagePrefix } from './builtin-sources.ts'
import type { DesktopHost } from './desktop-host.ts'
import { wantedServices, type Feature, type Want } from './features.ts'
import type { Runner } from './execution.ts'
import type { Scheduler } from './scheduler.ts'
import type { WorkflowEngine } from './workflow-engine.ts'
import type { TableName } from './database.ts'
import { startStorage } from './storage-runtime.ts'
import { writeStorageFile } from './storage-config.ts'
import type { StorageStatus } from './storage-bootstrap.ts'
import { operationStatus, viewAssetPrefix, type LevelEntry, type UiAccess, type UiRegistry, type Input } from './ui.ts'
import { DownloadFile } from './download.ts'
import { FieldError } from './fields.ts'
import type { PluginSettings, SettingsService } from './settings.ts'
import { confirmationOf } from './confirmations.ts'
import { themeAssetPrefix, type ThemeService } from './theme.ts'
import { CredentialVault, type EncryptedCredential } from './community/vault.ts'
import { describeSchema, isSchema, mergeConfig, parseConfig, prepareConfigSchema, publicConfig, schemaForLevel, schemaLevel, schemaLevels, secretAt, secretValues, type SchemaNode, type Schema } from './schema.ts'
import { WebAuth, type AuthIdentity } from './auth.ts'
import type { AccessPrincipal, AccessService, ChangeScope } from './access.ts'
import { adminLevel, type AccessLevel } from './access-policy.ts'
import { registerAccess } from './access-plugin.ts'
import { httpsOrigins, isLoopback, loadListenerSettings, registerListenerSettings, type ListenerSettings } from './runtime-listener.ts'
import { LoaderConsoleExporter } from './lifecycle-logs.ts'
import { logLevels, protectSecrets, type LogLevel } from './logging.ts'
import { createHmrFeature, externalComponent, isDevelopmentModule, isPluginModuleEntry, reloadablePluginUrl, watchWorkspacePluginModules } from './plugin-hmr.ts'
import { listWorkspacePlugins, officialWorkspaceOverrides, pathInWorkspace, readWorkspacePlugin, workspaceFolder, workspacePluginId, workspaceSource, type PluginLoadKind } from './plugin-workspace.ts'
import { addPluginGroup, clearPluginPreferences, customPluginGroups, displayPreferences, mirrorPluginDisplay, publicPluginProfiles, readPluginProfiles, saveDisplayPreferences,
  savePluginProfiles, type ExternalPlugin, type ExternalPluginVersion } from './plugin-preferences.ts'
import { runtimeName } from './environment-install.ts'
import type { NetworkService } from './network.ts'
import { activeProject, environmentManager } from './runtime-releases.ts'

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

function declaredServices(component?: Pick<Component, 'provide' | 'inject'> & { want?: Want }) {
  const offer = component?.provide
  return {
    provides: (Array.isArray(offer) ? offer : [offer]).filter((name): name is string => typeof name === 'string' && !!name),
    dependsOn: Object.keys(Inject.resolve(component?.inject)),
    want: wantedServices(component?.want),
  }
}

type AppOptions = { dataDir: string; workspaceRoot?: string; webDir?: string; webOrigin?: string; token?: string; desktopToken?: string; remote?: boolean; headless?: boolean;
  hmr?: boolean; hmrCapable?: boolean; loaderLogs?: boolean; logWebAddress?: boolean; logLevel?: LogLevel; desktopHost?: DesktopHost;
  restartRuntime?: () => void; listenerSource?: string; primaryServer?: Server;
  startupSignal?: AbortSignal; storageProgress?: (status: StorageStatus) => void;
  listenerSettings?: ListenerSettings; onStorageLocked?: () => Promise<void> }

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
  /** Whether secrets may be sent back to this caller (docs/contracts/credentials.md §2.6). `sameOrigin` was checked before. */
  const trustedConnection = (request: IncomingMessage) => {
    const { headers, socket } = request
    if (!socket.remoteAddress || !isLoopback(socket.remoteAddress)) return false
    if (viaHttpsProxy(request)) {
      const forwarded = String(headers['x-forwarded-proto'] ?? 'https').split(',', 1)[0].trim().toLowerCase()
      return headers.origin !== undefined && forwarded === 'https'
    }
    return !Object.keys(headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-'))
      && isLoopback(new URL(`http://${headers.host}`).hostname.replace(/^\[|\]$/gu, ''))
  }
  const hmrCapable = options.hmrCapable ?? options.hmr ?? false
  if (options.loaderLogs || options.logWebAddress || hmrCapable) {
    await context.use(LoaderConsoleExporter, { levels: { default: logLevels.indexOf(options.logLevel ?? 'info'), ...options.loaderLogs ? {} : { loader: -1 } } })
  }
  const ws = new WebSocketServer({ noServer: true, maxPayload: 16384 })
  const socketRequests = new WeakMap<WebSocket, { request: IncomingMessage; actor: AccessPrincipal }>()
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
    return identity ? access?.principal(identity) : access?.guest()
  }
  function requestAccess(request: IncomingMessage): UiAccess | undefined {
    if (registrationFor(request)) return
    const access = getAccess()
    const identity = auth.identity(request, viaHttpsProxy(request))
    // A refused access token does not turn into a guest.
    const actor = identity || !auth.presentsToken(request) ? principalFor(identity) : undefined
    if (!actor) return
    // Administrators may look at the console the way an account below their level sees it. Nothing can be changed then.
    const previewed = request.headers['x-mas-preview']
    if (previewed !== undefined) {
      if (typeof previewed !== 'string' || !access?.manages(actor, access.accountLevel(previewed))) return
      const principal = access.principalOf(previewed)
      return { actor: principal, allows: requirement => access.permits(principal.level, previewed, requirement ?? {}), preview: true }
    }
    return { actor, allows: requirement => access?.allows(actor, requirement) ?? actor.role === 'admin' }
  }
  /** `requestAccess` 拒绝时的回应。认得出身份、只是无权预览所指账号时回 403；401 只表示未登录，控制台收到后会锁屏。 */
  function refuse(request: IncomingMessage, response: ServerResponse) {
    if (auth.presentsToken(request)) {
      response.setHeader('www-authenticate', 'Bearer')
      return json(response, 401, { error: '访问令牌无效、已过期或已停用' })
    }
    return !registrationFor(request) && principalFor(auth.identity(request, viaHttpsProxy(request)))
      ? json(response, 403, { error: '无权预览该账号' }) : json(response, 401, { error: '请先登录' })
  }
  function authStatus(request: IncomingMessage, identity = auth.identity(request, viaHttpsProxy(request))) {
    const registration = registrationFor(request)
    const principal = !registration ? principalFor(identity) : undefined
    const viewed = request.headers['x-mas-preview'] === undefined ? undefined : requestAccess(request)
    const preview = viewed?.preview ? { ...viewed.actor, username: auth.listAccounts().find(account => account.id === viewed.actor.userId)?.username } : undefined
    return { ...auth.status(request, viaHttpsProxy(request)), authenticated: !!identity && !!principal,
      ...(registration && { registration }), ...(principal && { principal }), ...(preview && { preview }) }
  }
  let eventTimer: ReturnType<typeof setTimeout> | undefined
  let logEventTimer: ReturnType<typeof setTimeout> | undefined
  let publishing = true
  let revision = 0
  // 热重载可能连带重建权限服务和界面注册表（改配置存储、控制台插件时如此），缺了它们就认不出账号。
  const servicesReady = () => !!context.get('mas.ui') && !!getAccess()
  // 冷启动时服务还没建好过，请求照常处理、不等待；建好过又缺了才是在重建。
  let servicesBuilt = false
  context.on('internal/service', () => { servicesBuilt ||= servicesReady() })
  const rebuilding = () => servicesBuilt && !servicesReady()
  /** 每个请求取一个：调用返回的函数等重建结束，整个请求累计最多等 10 秒。返回服务是否可用。 */
  function rebuildWait() {
    let remaining = 10_000
    return async () => {
      const started = Date.now()
      while (publishing && rebuilding() && Date.now() - started < remaining) await delay(20)
      remaining -= Date.now() - started
      return servicesReady()
    }
  }
  /** Who may listen to events (docs/contracts/access.md §2.10). */
  const eventActor = (request: IncomingMessage) => {
    const access = requestAccess(request)
    return access && !access.preview && access.actor.level >= 2 ? access.actor : undefined
  }
  /** The account behind an open link as it is now, or undefined once it signed out or its level changed. */
  const socketActor = (client: WebSocket) => {
    const opened = socketRequests.get(client)
    const actor = opened && eventActor(opened.request)
    return actor && actor.userId === opened.actor.userId && actor.level === opened.actor.level ? actor : undefined
  }
  const broadcast = (dataFor: (actor: AccessPrincipal) => string | undefined) => {
    // 重建中认不出连接是谁的，不能因此关掉它。
    if (!servicesReady()) return
    for (const client of ws.clients) {
      const actor = socketActor(client)
      if (!actor) {
        closeAuthSocket(client)
        continue
      }
      const data = dataFor(actor)
      if (data && client.readyState === WebSocket.OPEN && client.bufferedAmount < 65536) client.send(data)
    }
  }
  const pendingScopes = new Map<string, ChangeScope>()
  const publish = (concerns?: ChangeScope) => {
    if (!publishing) return
    if (concerns !== undefined) pendingScopes.set(JSON.stringify(concerns), concerns)
    if (eventTimer) return
    eventTimer = setTimeout(flushEvents, 125)
    eventTimer.unref()
  }
  function flushEvents() {
    // 服务重建中先不发，等它回来。
    if (rebuilding()) {
      eventTimer = setTimeout(flushEvents, 125)
      eventTimer.unref()
      return
    }
    eventTimer = undefined
    const scopes = [...pendingScopes.values()]
    pendingScopes.clear()
    const access = getAccess()
    revision++
    broadcast(actor => actor.role === 'admin' ? JSON.stringify({ type: 'changed', revision })
      : access && scopes.some(scope => access.concerns(actor, scope)) ? '{"type":"changed"}' : undefined)
  }
  registerAccess(context, auth, publish, storage.historyQueries)
  const publishLogs = () => {
    if (!publishing || logEventTimer || !ws.clients.size) return
    logEventTimer = setTimeout(() => {
      logEventTimer = undefined
      broadcast(actor => actor.role === 'admin' ? '{"type":"logger-changed"}' : undefined)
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
  }, { hot: hmrCapable, overrides, activeDriver: storage.activeDriver },
  message => context.logger('plugins').warn('%s', failureReason(message)))
  context.effect(() => builtins.dispose)
  const catalog = new Map<string, Feature>()
  for (const id of builtins.ids) {
    const feature = await builtins.load(id)
    if (feature) catalog.set(id, feature)
  }
  type ExternalVersion = ExternalPluginVersion
  type External = ExternalPlugin
  const external = new Map<string, External>()
  const npmProject = activeProject(options.dataDir)
  const npmPlugins = Object.entries(npmProject?.dependencies ?? {}).filter(([name]) => name !== runtimeName && !builtinPluginId(name))
    .map(([name, version]) => ({ id: 'npm:' + name, name: name + '@' + version, source: 'npm:' + name, enabled: false }))
  const localPackages = new Map<string, { name: string; version?: string }>()
  function rememberPackage(id: string, metadata?: Record<string, unknown>) {
    if (typeof metadata?.name === 'string') localPackages.set(id, { name: metadata.name,
      version: typeof metadata.version === 'string' ? metadata.version : undefined })
  }
  const failedImports = new Set<string>()
  // 出错原因给系统日志和插件详情用。载入模块出错和启动出错分开记，下一次成功时各自清掉。
  const importErrors = new Map<string, string>()
  const startErrors = new Map<string, { uid: number | null; reason: string }>()
  function reportFailure(id: string, error: unknown, config?: unknown) {
    const schema = schemas.get(id)
    const reason = failureReason(error, config, schema ? describeSchema(schema) : pluginSchemas.get(id)?.schema)
    // 来源不能用 loader：它和 hmr、webui 的消息会按生命周期格式过滤，原因会被丢掉。
    context.logger('plugins').error('插件 %s 载入或启动失败：%s', id, reason)
    return reason
  }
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
    const config: unknown = secret && JSON.parse(await vault.reveal(id, secret))
    protectConfig(id, config)
    return config
  }
  /** 插件启动失败时 Cordis 会直接记录原始错误，里面可能引用配置里的密钥，所以在插件拿到配置前登记。 */
  function protectConfig(id: string, config: unknown) {
    const schema = schemas.get(id)
    const node = schema ? describeSchema(schema) : pluginSchemas.get(id)?.schema
    if (node) protectSecrets(secretValues(node, config))
  }
  async function pluginModule(source: string) {
    if (npmProject && source.startsWith('npm:')) {
      const name = source.slice(4)
      if (!npmPlugins.some(plugin => plugin.source === source)) throw new Error('未安装此 npm 插件')
      const root = await realpath(resolve(npmProject.root, 'node_modules', name))
      const path = await realpath(fileURLToPath(import.meta.resolve(name)))
      if (!pathInWorkspace(root, path) || !isPluginModuleEntry(path)) throw new Error('npm 插件入口无效')
      const metadata = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
      checkRuntimePeer(metadata)
      return { metadata, url: pathToFileURL(path).href, workspace: undefined }
    }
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
        importErrors.delete(name)
        return { default: component }
      } catch (error) {
        failedImports.add(name)
        importErrors.set(name, reportFailure(name, error))
        throw error
      }
    }
  }
  await context.use(MasLoader)
  const loader = context.get('loader') as Loader
  context.on('internal/status', fiber => {
    const entry = fiber.entry
    if (!entry) return
    const id = entry.options.name
    // 插件里用 ctx.inject 之类开的子作用域沿用同一个 entry，出错一样记在这个插件上。
    const main = fiber.parent.fiber?.entry !== entry
    if (fiber.state === 1 && (main || startErrors.get(id)?.uid === fiber.uid)) startErrors.delete(id)
    else if (fiber.state === 3) {
      const { uid } = fiber
      void fiber.await().catch(error => startErrors.set(id, { uid, reason: reportFailure(id, error, entry.options.config) }))
    }
  })
  const pluginFailed = (id: string, entryId: string) => failedImports.has(id) || loader.resolve(entryId).innerFiber?.state === 3
  loader.enableLogs = options.loaderLogs === true || !options.headless
  const ids = new Map<string, string>()
  const adding = new Set<string>()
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
      if (hotReloading || !pluginsReady || !publishing || adding.size || restartLease || execution?.busy() || scheduling?.busy() || workflow?.busy()) return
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
    const sourceManaged = plugin ? !marketplaceName(plugin) : builtins.usingSource(feature.id)
    return { id: feature.id, name: feature.name, packageName, sourceManaged, version,
      ...displayPreferences(display, feature.id, group),
      description: feature.description, enabled: !entry?.disabled, canUninstall: !!plugin && !marketplaceName(plugin), marketInstalled: !!(plugin && marketplaceName(plugin)),
      required: feature.required === true, status,
      canManageProfiles: schemas.has(feature.id) && feature.id !== 'auth' && !unreadableConfigs.has(feature.id),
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
  const marketplaceName = (plugin: ExternalVersion) => plugin.source.startsWith('npm:') ? plugin.source.slice(4) : undefined
  function preventBusyReconfiguration(id: string) {
    const execution = context.get('mas.runner') as Runner | undefined
    const scheduling = context.get('mas.scheduler') as Scheduler | undefined
    const workflow = context.get('mas.workflow') as WorkflowEngine | undefined
    if ((execution?.busy() || scheduling?.busy() || workflow?.busy()) && (catalog.get(id)?.adapter || ['scheduler', 'workflow', 'execution', 'webui'].includes(id))) {
      throw new Error('仍有任务运行，请完成或停止任务后再更改该插件')
    }
  }
  function preventRestartReconfiguration() {
    if (restartLease) throw new Error('正在重启，请稍后更改插件')
  }

  function displayName(value: string, limit: number) {
    if (value.length > limit || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`名称须在 ${limit} 个字符内，且不可包含控制字符`)
    return value
  }

  function requireProfileSchema(id: string) {
    const schema = schemas.get(id)
    if (id === 'auth' || !schema) throw new Error('该插件不支持多份配置')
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

  function tasksRunning() {
    return (context.get('mas.runner') as Runner | undefined)?.busy() ||
      (context.get('mas.scheduler') as Scheduler | undefined)?.busy() ||
      (context.get('mas.workflow') as WorkflowEngine | undefined)?.busy()
  }

  let switchTimer: ReturnType<typeof setTimeout> | undefined
  function scheduleSwitches() {
    if (switchTimer || !publishing || !options.restartRuntime) return
    switchTimer = setTimeout(() => {
      switchTimer = undefined
      if (!publishing || restartLease) return
      if (!pluginsReady || hotReloading || adding.size || updates.busy() || tasksRunning()) return scheduleSwitches()
      requestRuntimeRestart()
    }, 2000)
    switchTimer.unref()
  }
  const updates = environmentManager(options.dataDir, runtimeVersion(), scheduleSwitches, storage.activeDriver?.id,
    name => context.get(name) !== undefined, () => (context.get('mas.network') as NetworkService | undefined)?.client(context).npm)
  context.effect(() => () => updates.discard())
  function requestRuntimeRestart() {
    if (!options.restartRuntime) throw new Error('此宿主未提供 Runtime 重启入口')
    if (adding.size || hotReloading || restartLease || updates.busy() || tasksRunning()) throw new Error('仍有任务或插件操作进行中，请稍后重启')
    const resume = (context.get('mas.runner') as Runner | undefined)?.pauseStarts()
    restartLease = setTimeout(options.restartRuntime, 200)
    context.effect(() => () => resume?.())
    return { message: '正在重启 Runtime' }
  }

  const canRestart = (actor?: AccessPrincipal) => !!options.restartRuntime && (getAccess()?.allows(actor, { level: 4 }) ?? actor?.role === 'admin')
  await context.use({ name: 'mas-runtime-control', apply(ctx) {
    ctx.provide('mas.runtime-control', {
      canRestart,
      restart(actor?: AccessPrincipal) {
        if (!canRestart(actor)) throw new Error('当前账号或宿主不允许重启 Runtime')
        return requestRuntimeRestart()
      },
    })
  } })
  const pluginManager = {
    environment: updates.environment,
    previewEnvironment: updates.previewEnvironment,
    applyEnvironment: updates.applyEnvironment,
    pinEnvironment: updates.pinEnvironment,
    rollbackEnvironment: updates.rollbackEnvironment,
    builtinId: builtinPluginId,
    list: () => [...catalog.values(), ...[...external.values()].map(externalFeature)].map(describe),
    /** Where the settings page shows a plugin, by plugin ID. */
    settingsLocations: () => (context.get('mas.settings') as Partial<SettingsService> | undefined)?.locations?.() ?? new Map<string, string>(),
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
      if (!installedFeature(id)) throw new Error('插件不存在')
      const label = displayName(name, 80) || undefined
      await database.transaction(tx => saveDisplayPreferences(tx, id, { label }))
      publish()
    },
    /** Plugins that decide who owns the host. Only the owner in person changes or switches them. */
    ownerOnly: (id: string) => id === 'auth' || id === 'setup',
    /** The lowest level that sees anything of a plugin's settings. */
    configLevel(id: string): AccessLevel {
      if (this.ownerOnly(id)) return 5
      const schema = schemas.get(id)
      const level = schema && schemaLevel(describeSchema(schema))
      return level === undefined || level > adminLevel ? adminLevel : level
    },
    /** What the settings page shows of the plugins that are switched on. */
    settings(): PluginSettings[] {
      return pluginManager.list().flatMap(plugin => {
        if (!plugin.enabled) return []
        const schema = schemas.get(plugin.id)
        const node = schema ? describeSchema(schema) : pluginSchemas.get(plugin.id)?.schema
        const configurable = !!node && !(node.type === 'object' && !Object.keys(node.dict ?? {}).length)
        return [{ id: plugin.id, title: plugin.label ?? plugin.name, description: plugin.description, configurable,
          group: plugin.group, panels: getUI().panels.get(plugin.id) ?? [] }]
      })
    },
    async detail(id: string, level: AccessLevel = 5) {
      const feature = installedFeature(id)
      if (!feature) throw new Error('插件不存在')
      const schema = schemas.get(id)
      const declared: SchemaNode | undefined = schema ? describeSchema(schema) : pluginSchemas.get(id)?.schema
      const wire = declared && schemaForLevel(declared, level)
      const featureLinks: Record<string, string> = { home: '/', scripts: '/scripts', hosting: '/scripts', scheduler: '/scheduler', plans: '/plans', history: '/history',
        market: '/market', settings: '/settings', 'theme-suzuran': '/settings', logger: '/logs', community: '/community', environment: '/environment', workflow: '/workflows' }
      const settingsHref = (context.get('mas.settings') as SettingsService | undefined)?.locationFor(id)
      const credential = id === 'auth' ? auth.configuration() : undefined
      const profiles = schema && id !== 'auth' ? publicPluginProfiles(await readPluginProfiles(database, id)) : undefined
      const config = credential ? authPluginConfig() : await readConfig(id).catch(() => undefined)
      const summary = describe(feature)
      const target = feature.adapter ? `/scripts/new/${feature.id}` : featureLinks[id]
      const href = summary.status === '已启用' && target && getUI().resolve(target) ? target : undefined
      const configError = unreadableConfigs.has(id) ? configUnavailable : undefined
      let configValidationError: string | undefined
      if (schema && !configError && id !== 'auth') {
        try { parseConfig(schema, config) }
        catch (error) { configValidationError = (error as Error).message }
      }
      const settings = { schema: wire, editable: !!schema && !configError && (level >= 5 || !this.ownerOnly(id)), configError, configValidationError,
        config: wire ? publicConfig(wire,
          config === undefined && wire.meta?.required !== true && ['object', 'intersect', 'dict'].includes(wire.type) ? {} : config) : undefined }
      // Below level 4 only the settings opened to that level are shown, not the plugin's state on this host.
      if (level < adminLevel) return { id, name: summary.name, label: summary.label, status: summary.status, ...settings }
      const entryId = ids.get(id)
      const fiber = entryId ? loader.resolve(entryId).innerFiber : undefined
      const staticServices = pluginServices(id)
      const provides = [...new Set([...(staticServices?.provides ?? []), ...Array.from(fiber?.provisions ?? [], service => service.name)])].sort()
      const dependsOn = [...new Set([...(staticServices?.dependsOn ?? []), ...Object.keys(fiber?.inject ?? {})])].sort()
      const want = [...new Set(staticServices?.want ?? [])].filter(name => !dependsOn.includes(name)).sort()
      const levels: LevelEntry[] = [
        ...fiber ? getUI().levelsOf(fiber) : [],
        ...declared ? schemaLevels(declared).map(({ key, ...item }): LevelEntry => ({ kind: 'config', label: key, ...item })) : [],
      ]
      return { ...summary, href, settingsHref, provides, dependsOn, want, levels, panels: settingsHref ? [] : getUI().panels.get(id) ?? [],
        profiles: configError ? undefined : profiles,
        error: importErrors.get(id) ?? startErrors.get(id)?.reason,
        credentialConfigured: credential?.configured, ...settings,
        canInspect: external.has(id) && !inspected.has(id) && !configError }
    },
    /** One secret of the saved settings, for the secret source `plugins.secret` (docs/contracts/credentials.md §2.5). */
    async reveal(id: string, path: readonly (string | number)[], level: AccessLevel): Promise<string | undefined> {
      if (id === 'auth') throw new Error('登录账号的密码只保存校验值，无法查看')
      const schema = schemas.get(id)
      const declared = schema ? describeSchema(schema) : pluginSchemas.get(id)?.schema
      const shown = declared && level >= this.configLevel(id) ? schemaForLevel(declared, level) : undefined
      if (!shown) throw new Error('没有可查看的配置项')
      if (unreadableConfigs.has(id)) throw new Error(configUnavailable)
      return secretAt(shown, await readConfig(id), path)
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
    async save(id: string, draft: unknown, profileId?: string, level: AccessLevel = 5) {
      preventRestartReconfiguration()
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
        const editable = schemaForLevel(wire, level, true)
        const shown = schemaForLevel(wire, level)
        if (!editable || !shown) throw new Error('没有权限修改此插件的配置')
        const next = mergeConfig(editable, current, draft)
        parseConfig(schema, next)
        protectConfig(id, next)
        const secret = await vault.seal(id, JSON.stringify(next ?? null))
        await applyPluginConfig(id, entryId, current, next, () => database.put('plugin-config', { id, secret }))
        return publicConfig(shown, next)
      } finally { adding.delete(id); publish() }
    },
    async reload(id: string) {
      preventRestartReconfiguration()
      const entryId = ids.get(id)
      if (!entryId) throw new Error('该插件无法重载配置')
      if (hotReloading || adding.has(id)) throw new Error('插件配置正在更新')
      if (unreadableConfigs.has(id)) throw new Error(configUnavailable)
      preventBusyReconfiguration(id)
      adding.add(id)
      try {
        const entry = loader.resolve(entryId)
        if (entry.disabled) throw new Error('插件已停用，启用后才能重载配置')
        const running = entry.innerFiber?.state === 2 ? entry.innerFiber : undefined
        const config = running ? undefined : id === 'auth' ? authPluginConfig() : await readConfig(id)
        try {
          if (running) await running.restart()
          else {
            // 启动出错的插件，配置没变时 Cordis 不会重启它，要先卸掉再装。
            if (entry.innerFiber?.state === 3) await loader.update(entryId, { disabled: true })
            await loader.update(entryId, { disabled: false, config })
          }
          await loader.await()
          if (pluginFailed(id, entryId)) throw new Error('Plugin reload failed')
        } catch {
          // 插件抛出的原文可能带凭据，这里只给结论，打过码的原因在详情和系统日志里。
          throw new Error('插件重载失败，请查看后端日志')
        }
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
      preventRestartReconfiguration()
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
          packageName: plugin.packageName, enabled: plugin.enabled, available: ids.has(plugin.id) &&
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
      preventRestartReconfiguration()
      const { workspace, metadata } = await pluginModule(source)
      if (workspace) {
        name = workspace.name
        source = workspaceSource(workspace.folder)
      }
      if (source.startsWith('npm:') || /^market[\\/]/u.test(source)) throw new Error('请通过插件市场管理 npm 依赖')
      const id = workspace && workspaceRoot ? workspacePluginId(workspaceRoot, workspace.folder)
        : 'local:' + source.replaceAll('\\', '/')
      if (hotReloading || adding.has(id)) throw new Error('插件正在更新')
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
      if (!external.has(id) || id.startsWith('npm:')) throw new Error('只能卸载额外登记的本地插件')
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
        importErrors.delete(id)
        startErrors.delete(id)
        unreadableConfigs.delete(id)
        ids.delete(id)
        external.delete(id)
      } finally { adding.delete(id) }
    },
    async toggle(id: string, requested?: boolean) {
      preventRestartReconfiguration()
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
      if (!enabled) preventBusyReconfiguration(id)
      adding.add(id)
      try {
        if (enabled && id !== 'auth') {
          if (external.has(id) && !inspected.has(id)) await loader.import(id).catch(error => { throw new Error(failureReason(error)) })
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
    const defaultEnabled = feature.id === 'hmr' ? !!options.hmr : feature.id === 'desktop' ? !!options.desktopHost
      : feature.id.startsWith('storage-') ? false
      : !feature.id.match(/^notification-(?!center$)/u) && builtins.isAvailable(feature.id)
        && (feature.id !== 'logger' || !options.headless)
    const enabled = authEntry ? authEnabled : feature.required || (feature.id !== 'hmr' || hmrCapable) && !unreadableConfigs.has(feature.id) &&
      (typeof persisted === 'boolean' ? persisted : defaultEnabled)
    const entry = await loader.create({ name: feature.id, disabled: !enabled, config })
    await loader.await()
    ids.set(feature.id, entry)
  }
  const localPlugins = (await database.list('external-plugins')).filter(plugin =>
    !plugin.id.startsWith('npm:') && !/^market[\\/]/u.test(plugin.source))
  for (const plugin of [...localPlugins, ...npmPlugins]) {
    const folder = workspaceFolder(plugin.source)
    if (folder !== undefined && (!workspaceRoot || plugin.id !== workspacePluginId(workspaceRoot, folder))) continue
    if (!marketplaceName(plugin)) {
      const local = await pluginModule(plugin.source).catch(() => undefined)
      rememberPackage(plugin.id, local?.metadata)
    }
    external.set(plugin.id, plugin)
    const config = await readConfig(plugin.id).catch(() => undefined)
    const disabled = unreadableConfigs.has(plugin.id) || pluginStates.get(plugin.id)?.enabled !== true
    const entry = await loader.create({ name: plugin.id, disabled, config })
    await loader.await()
    ids.set(plugin.id, entry)
  }
  if (process.env.MAS_RUNTIME_CANDIDATE === '1') {
    await loader.await()
    const errors: string[] = []
    const adapters = context.get('mas.adapters') as { get(id: string): unknown } | undefined
    for (const name of Object.keys(npmProject?.dependencies ?? {})) {
      const id = builtinPluginId(name)
      if (id && !catalog.has(id)) errors.push(name)
    }
    for (const [id, entryId] of ids) {
      const entry = loader.resolve(entryId)
      if (unreadableConfigs.has(id) || !entry.disabled && (pluginFailed(id, entryId) ||
          catalog.get(id)?.adapter && !adapters?.get(id))) errors.push(id)
    }
    if (errors.length) throw new Error('候选环境未通过插件启动检查：' + errors.join('、'))
  }
  pluginsReady = true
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
    const accepting: () => boolean = () => publishing && (!passwordOnly || auth.isEnabled() || !!registrationFor(request))
    const unavailable = () => json(response, 503, { error: '控制台访问尚未就绪' })
    if (!accepting()) return unavailable()
    const url = new URL(request.url || '/', 'http://mas.local')
    const method = request.method
    if (method === 'GET' && url.pathname === '/health') return json(response, 200, { ok: true })
    const rebuilt = rebuildWait()
    /** The caller of this request for `invoke` and routes, able to confirm itself again while work goes on. */
    const caller = (): UiAccess | undefined => {
      const access = requestAccess(request)
      if (!access) return
      const { role, userId, token } = access.actor
      return { ...access, settled: rebuilt, current: () => {
        const active = accepting() ? caller() : undefined
        return active && active.actor.role === role && active.actor.userId === userId && active.actor.token?.id === token?.id ? active : undefined
      } }
    }
    if (!await rebuilt() && url.pathname.startsWith('/api/')) {
      // 缺着服务认不出账号，回 503 而不是 401。重建超时后游客身份也判断不了，只放行本机可信令牌便于排查。
      const kind = auth.identity(request, passwordOnly)?.kind
      if (kind === 'account' || servicesBuilt && (kind !== 'trusted' || !getUI())) return unavailable()
    }
    if (!accepting()) return unavailable()
    if (auth.presentsToken(request) && servicesReady() && !requestAccess(request)) {
      const wait = auth.refusedToken(request)
      if (wait === undefined) return refuse(request, response)
      response.setHeader('retry-after', String(wait))
      return json(response, 429, { error: '访问令牌无效的请求过多，请稍后重试' })
    }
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
          await rebuilt()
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
      await rebuilt()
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
      if (!access) return refuse(request, response)
      if (method !== 'POST') {
        response.setHeader('allow', 'POST')
        return json(response, 405, { error: '仅支持 POST' })
      }
      const input = await body(request)
      await rebuilt()
      if (!accepting()) return unavailable()
      const current = requestAccess(request)
      if (!current) return refuse(request, response)
      if (!registry.allowsRoute(current, url.pathname, input)) {
        return json(response, 403, { error: '无权访问此接口' })
      }
      await extension(request, response, input, current.actor, caller())
      return
    }
    if (options.headless) return json(response, 404, { error: 'Web 控制台已停用' })
    if (url.pathname.startsWith('/api/')) {
      const access = requestAccess(request)
      if (!access) return refuse(request, response)
      const admin = access.actor.role === 'admin' && !access.preview
      const ui = registry
      if (method === 'GET' && url.pathname === `${api}/pages`) {
        return json(response, 200, { pages: ui.visiblePages(access).map(page => ui.describePage(page, access)), revision: admin ? revision : 0,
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
        const params = Object.fromEntries(url.searchParams)
        const asked = caller()!
        const mayDownload = () => {
          const current = asked.current!()
          return !!current && ui.mayInvoke(current, 'download', id, params)
        }
        // Whether a refused download exists stays untold.
        const data = await ui.invoke(asked, 'download', id, params).catch(error => {
          if (operationStatus(error) === undefined) throw error
        })
        if (!accepting()) return unavailable()
        if (data === undefined) return json(response, 404, { error: '下载不存在' })
        if (DownloadFile.is(data)) {
          const input = await (data.open ? data.open() : open(data.path, 'r')).catch(() => undefined)
          const info = await input?.stat().catch(() => undefined)
          await rebuilt()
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
        const { id, input = {}, confirmation } = await body(request)
        await rebuilt()
        if (!accepting()) return unavailable()
        if (typeof id !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) return json(response, 400, { error: '查询或操作格式无效' })
        const current = caller()
        if (!current) return refuse(request, response)
        const data = await ui.invoke(current, url.pathname.endsWith('/actions') ? 'action' : 'query', id, input as Input,
          { confirmation: typeof confirmation === 'string' ? confirmation : undefined })
        return json(response, 200, { data: data ?? null })
      }
      if (method === 'POST' && url.pathname === `${api}/reveal`) {
        const { source, input = {} } = await body(request)
        await rebuilt()
        if (typeof source !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) return json(response, 400, { error: '查看请求格式无效' })
        const mayReveal = (caller: UiAccess) => caller.actor.role === 'admin' && !caller.actor.token && !caller.preview && caller.actor.level >= adminLevel
        const current = requestAccess(request)
        if (!accepting()) return unavailable()
        if (!current) return refuse(request, response)
        if (!mayReveal(current)) return json(response, 403, { error: current.preview ? '预览时不能查看已保存的内容' : current.actor.token ? '已保存的内容只能由本人在网页上查看，不能使用访问令牌' : '只有管理员可以查看已保存的内容' })
        if (!trustedConnection(request)) return json(response, 403, { error: '当前连接不可信。请在运行 MASuzuran 的电脑上打开控制台，或通过设置里登记的 HTTPS 地址访问后再查看' })
        const spec = ui.secretSourceFor(current, source)
        if (!spec) return json(response, ui.hasSecretSource(source) ? 403 : 404, { error: ui.hasSecretSource(source) ? '无权查看此内容' : '对应插件未启用' })
        const value = await spec.reveal(input as Input, current.actor)
        await rebuilt()
        const active = requestAccess(request)
        if (!accepting() || !active || !mayReveal(active) || active.actor.userId !== current.actor.userId || ui.secretSourceFor(active, source) !== spec) {
          return json(response, 403, { error: '访问权限已变更' })
        }
        if (value === undefined || value === '') return json(response, 404, { error: '没有已保存的内容' })
        const { id, key, path } = input as Input
        context.logger('credentials').info('%s 查看了已保存的内容：%s', active.actor.username ?? '本机管理员',
          [source, id, key, ...Array.isArray(path) ? path : []].filter(item => typeof item === 'string' || typeof item === 'number').join(' / ').slice(0, 200))
        return json(response, 200, { value })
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
  // 还没回应完的请求，关闭时留时间给它们写完。
  const responding = new Set<ServerResponse>()
  server.on('request', (request, response) => {
    responding.add(response)
    response.once('close', () => responding.delete(response))
    void handle(request, response).catch(error => {
      const confirmation = confirmationOf(error)
      const status = operationStatus(error) ?? (confirmation || error instanceof Error && error.name === 'StaleFormError' ? 409 : 400)
      if (!response.headersSent && !response.destroyed) json(response, status, { error: error instanceof Error ? error.message : String(error),
        ...fieldOf(error), ...confirmation && { confirmation } })
      else response.destroy()
    })
  })
  server.on('upgrade', (request, socket, head) => {
    if (!rebuilding()) return upgrade(request, socket, head)
    // 握手还没接手，等待期间连接出错由这里处理。
    socket.on('error', () => socket.destroy())
    void rebuildWait()().then(() => { if (!socket.destroyed) upgrade(request, socket, head) })
  })
  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const actor = options.headless || !publishing || request.url !== `${api}/events` || !sameOrigin(request) ? undefined : eventActor(request)
    if (!actor) {
      // 握手过的连接不归 HTTP 服务管，只发结束会一直等对方断开。
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n', () => socket.destroy())
      return
    }
    ws.handleUpgrade(request, socket, head, client => {
      socketRequests.set(client, { request, actor })
      const expiry = auth.sessionExpiry(request, viaHttpsProxy(request))
      if (expiry !== undefined) {
        const timer = setTimeout(() => {
          if (!socketActor(client)) closeAuthSocket(client)
        }, Math.max(0, expiry - Date.now()))
        timer.unref()
        client.once('close', () => clearTimeout(timer))
      }
      // The console pings so it can notice a link that died without a close frame.
      client.on('message', data => {
        if (data.toString() === 'ping' && client.readyState === WebSocket.OPEN) client.send('{"type":"pong"}')
      })
      client.send(JSON.stringify({ type: 'snapshot', ...(actor.role === 'admin' && { revision }), heartbeat: true }))
    })
  }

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
  async function closeServer() {
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    for (const started = Date.now(); responding.size && Date.now() - started < 5000;) await delay(20)
    // server.close() 之后 Node 不再执行请求头超时，浏览器预连接这类没发完请求的连接得主动断开。
    server.closeAllConnections()
    await closed
  }
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    publishing = false
    clearTimeout(eventTimer)
    clearTimeout(logEventTimer)
    clearTimeout(restartLease)
    clearTimeout(switchTimer)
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
      closeServer(),
    ])
    try {
      for (const id of [...ids.values()].reverse()) if (id !== hmrEntry) await loader.update(id, { disabled: true })
      await context.fiber.dispose()
    } finally { await storage.close() }
  })()
  return { server, close }
}
