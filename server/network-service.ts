import { BlockList, isIP } from 'node:net'
import type { Context } from 'cordis'
import { Agent, Dispatcher, ProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import type { NetworkClient, NetworkConnections, NetworkException, NetworkService, WebSocketOptions } from './network.ts'

export type NetworkSettings = {
  mode: 'auto' | 'manual' | 'direct'
  proxy?: string
  username?: string
  password?: string
  bypass: string[]
  lan: boolean
  npm: { registry: string; proxy: boolean }
}

/** 契约里的依赖要与 Node 内置的 undici 同主版本，原生 fetch 才能用它的 Dispatcher。 */
const undiciMajor = '7'
export const automaticRegistry = 'auto'
export const publicRegistry = 'https://registry.npmjs.org/'
const proxyProtocols = new Set(['http:', 'https:', 'socks5:'])
const proxyVariable = /^(?:https?|all|no)_proxy$/iu
const loopbackNames = ['localhost', '127.0.0.1', '::1']
const privateRanges = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', 'fc00::/7', 'fe80::/10']

/** 校验并规整代理地址，没写协议时按 http 处理。账号密码另有字段，只有环境变量里的地址可以带。 */
export function proxyAddress(value: string, credentials = false): string {
  const text = value.trim()
  const url = URL.parse((/^[a-z][a-z\d+.-]*:\/\//iu.test(text) ? text : `http://${text}`).replace(/^socks5?h?:/iu, 'socks5:'))
  if (!url || !proxyProtocols.has(url.protocol) || !url.hostname || url.search || url.hash || url.pathname && url.pathname !== '/') {
    throw new Error('代理地址须以 http://、https:// 或 socks5:// 开头，例如 http://127.0.0.1:7890')
  }
  if (!credentials && (url.username || url.password)) throw new Error('代理的账号和密码请填到单独的输入框')
  // 转义不完整的账号密码在这里就报错，不留到发请求时。
  decodeURIComponent(url.username + url.password)
  return url.href
}

/** 校验直连名单的一项：域名、IP 或网段，可以带端口。 */
export function bypassEntry(value: string): string {
  const text = value.trim().toLowerCase()
  if (text === '*') return text
  const [address, prefix, ...rest] = text.split('/')
  if (prefix !== undefined) {
    const family = isIP(address)
    if (rest.length || !family || !/^\d{1,3}$/u.test(prefix) || Number(prefix) > (family === 4 ? 32 : 128)) throw new Error(`直连名单里的网段无效：${value}`)
    return text
  }
  if (isIP(text) || /^(?:\*?\.)?[\p{L}\p{N}_](?:[\p{L}\p{N}_.-]*[\p{L}\p{N}_])?(?::\d{1,5})?$/u.test(text) || /^\[[\da-f:.]+\](?::\d{1,5})?$/u.test(text)) return text
  throw new Error(`直连名单只能填域名、IP 或网段：${value}`)
}

function range(list: BlockList, entry: string) {
  const [address, prefix] = entry.split('/')
  const family = isIP(address) === 6 ? 'ipv6' : 'ipv4'
  if (prefix === undefined) list.addAddress(address, family)
  else list.addSubnet(address, Number(prefix), family)
}

const contains = (list: BlockList, host: string) => {
  const family = isIP(host)
  return !!family && list.check(host, family === 6 ? 'ipv6' : 'ipv4')
}

const loopback = new BlockList()
for (const entry of ['127.0.0.0/8', '::1']) range(loopback, entry)
const lan = new BlockList()
for (const entry of privateRanges) range(lan, entry)

/** 判断一个地址要不要直连。 */
function bypassMatcher(entries: readonly string[], local: boolean) {
  const addresses = new BlockList()
  const names: { name: string; port?: string }[] = []
  let all = false
  for (const entry of entries) {
    if (entry === '*') all = true
    else if (entry.includes('/') || isIP(entry)) range(addresses, entry)
    else {
      const [, name, port] = /^(.*?)(?::(\d+))?$/u.exec(entry)!
      names.push({ name: URL.parse(`http://${name.replace(/^\*?\./u, '')}`)?.hostname ?? name, port })
    }
  }
  return (url: URL) => {
    const named = url.hostname.toLowerCase().replace(/\.$/u, '')
    const host = named.replace(/^\[|\]$/gu, '')
    if (host === 'localhost' || host.endsWith('.localhost') || contains(loopback, host)) return true
    if (all || contains(addresses, host)) return true
    if (local && (contains(lan, host) || !isIP(host) && (!host.includes('.') || host.endsWith('.local')))) return true
    const port = url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? '443' : '80')
    return names.some(item => (named === item.name || named.endsWith(`.${item.name}`)) && (!item.port || item.port === port))
  }
}

type Plan = {
  source: string
  http?: string
  https?: string
  bypass: string[]
  bypasses(url: URL): boolean
}

/** 环境变量不区分大小写，小写优先，与 curl 和 undici 一致。 */
const variable = (env: NodeJS.ProcessEnv, name: string) => (env[name.toLowerCase()] || env[name.toUpperCase()] || '').trim()

function planOf(settings: NetworkSettings, env: NodeJS.ProcessEnv, warn: (message: string) => void): Plan {
  const plan = (source: string, http?: string, https?: string, extra: string[] = []): Plan => {
    const bypass = [...settings.bypass, ...extra]
    return { source, http, https, bypass, bypasses: bypassMatcher(bypass, settings.lan) }
  }
  if (settings.mode === 'manual') {
    if (!settings.proxy) throw new Error('请填写代理地址')
    const url = new URL(proxyAddress(settings.proxy))
    url.username = encodeURIComponent(settings.username ?? '')
    url.password = encodeURIComponent(settings.password ?? '')
    return plan('来自网络设置', url.href, url.href)
  }
  if (settings.mode === 'direct') return plan('网络设置里选了直连')
  const read = (name: string) => {
    const value = variable(env, name)
    if (!value) return undefined
    try { return proxyAddress(value, true) } catch {
      // 值里可能有账号密码，不写进日志。
      warn(`启动环境变量 ${name.toUpperCase()} 不是有效的代理地址，已忽略`)
      return undefined
    }
  }
  const http = read('http_proxy')
  const https = read('https_proxy') ?? http
  if (!http && !https) return plan('没有设置代理')
  const extra = variable(env, 'no_proxy').split(/[\s,]+/u).filter(Boolean).flatMap(entry => {
    try { return [bypassEntry(entry)] } catch {
      warn(`启动环境变量 NO_PROXY 里的「${entry}」无法识别，已忽略`)
      return []
    }
  })
  return plan('来自启动环境变量', http, https, extra)
}

type Handler = Dispatcher.DispatchHandler

/** 账号密码单独传：undici 对 SOCKS5 不解码地址里的转义，对 HTTP 会漏掉没有密码的账号。 */
function proxyAgent(proxy: string) {
  const url = new URL(proxy)
  const username = decodeURIComponent(url.username)
  const password = decodeURIComponent(url.password)
  url.username = url.password = ''
  const auth = !username && !password ? {} : url.protocol === 'socks5:' ? { username, password }
    : { token: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` }
  return new ProxyAgent({ uri: url.href, ...auth })
}

/**
 * 按目标地址把请求交给直连或代理的连接池。对象本身不变，改设置时只换里面的连接池，
 * 所以原生 fetch 和全局兜底都能一直拿着它。重定向的每一跳都会重新经过 `dispatch`。
 */
class Router extends Dispatcher {
  private readonly directPool = new Agent()
  private readonly pools = new Map<string, ProxyAgent>()
  private readonly proxyFor: (url: URL) => string | undefined
  private successor?: Dispatcher

  constructor(proxyFor: (url: URL) => string | undefined) {
    super()
    this.proxyFor = proxyFor
  }

  get direct(): Dispatcher { return this.directPool }

  override dispatch(options: Dispatcher.DispatchOptions, handler: Handler): boolean {
    if (this.successor) return this.successor.dispatch(options, handler)
    const proxy = this.proxyFor(new URL(String(options.origin)))
    if (!proxy) return this.directPool.dispatch(options, handler)
    let pool = this.pools.get(proxy)
    if (!pool) this.pools.set(proxy, pool = proxyAgent(proxy))
    return pool.dispatch(options, handler)
  }

  /** 放开现有的代理连接池。进行中的请求走完后才真正关闭。 */
  reset() {
    for (const pool of this.pools.values()) void pool.close().catch(() => {})
    this.pools.clear()
  }

  /** 停止选路，之后还拿着本对象的请求交给 `next`。 */
  retire(next: Dispatcher) {
    this.successor = next
    this.reset()
    void this.directPool.close().catch(() => {})
  }
}

const proxyLabel = (proxy: string) => {
  const url = new URL(proxy)
  return `${url.protocol}//${url.host}`
}

/** 作用域所属的插件。Loader 装配的插件以配置项名称为准，`fiber.name` 可能是 Loader 自己。 */
const pluginId = (fiber: Context['fiber']) =>
  (fiber as { entry?: { options?: { name?: string } } }).entry?.options?.name ?? fiber.name

type Declared = NetworkException & { id: string; plugin: string }

export class NetworkManager implements NetworkService {
  private settings: NetworkSettings
  private plan: Plan
  private readonly router: Router
  private readonly clients = new WeakMap<object, NetworkClient>()
  private readonly declared = new Set<Declared>()
  private readonly environmentRegistry: () => string | undefined
  private readonly warn: (message: string) => void
  private readonly processEnv: NodeJS.ProcessEnv
  private sequence = 0

  constructor(settings: NetworkSettings, options: { environmentRegistry?(): string | undefined; warn?(message: string): void; env?: NodeJS.ProcessEnv } = {}) {
    this.environmentRegistry = options.environmentRegistry ?? (() => undefined)
    this.warn = options.warn ?? (() => {})
    this.processEnv = options.env ?? process.env
    this.settings = settings
    this.plan = planOf(settings, this.processEnv, this.warn)
    this.router = new Router(url => this.route(url))
  }

  /** 换用新设置。服务对象和各插件手里的客户端都不变。 */
  update(settings: NetworkSettings) {
    this.plan = planOf(settings, this.processEnv, this.warn)
    this.settings = settings
    this.router.reset()
  }

  /** 让直接调用原生 fetch 和 WebSocket 的代码也按这里的设置选路。返回还原函数。 */
  installFallback(): () => void {
    const previous = getGlobalDispatcher()
    const bundled = process.versions.undici?.split('.')[0]
    if (bundled !== undiciMajor) {
      this.warn(`Node 内置的 undici 主版本是 ${bundled}，与网络插件的 ${undiciMajor} 不同，未经 mas.network 的请求不会使用代理`)
      return () => this.router.retire(previous)
    }
    setGlobalDispatcher(this.router)
    return () => {
      if (getGlobalDispatcher() === this.router) setGlobalDispatcher(previous)
      this.router.retire(previous)
    }
  }

  registry(): { registry: string; source: string } {
    const { registry } = this.settings.npm
    if (registry !== automaticRegistry) return { registry, source: '网络设置' }
    const recorded = this.environmentRegistry()
    return recorded ? { registry: recorded, source: '运行环境' } : { registry: publicRegistry, source: '默认' }
  }

  private route(url: URL): string | undefined {
    const proxy = url.protocol === 'https:' || url.protocol === 'wss:' ? this.plan.https : this.plan.http
    if (!proxy || this.plan.bypasses(url)) return undefined
    if (!this.settings.npm.proxy && url.host === new URL(this.registry().registry).host) return undefined
    return proxy
  }

  private childEnv(direct = false): NodeJS.ProcessEnv {
    const env = { ...this.processEnv }
    if (!direct && this.settings.mode === 'auto') return env
    for (const key of Object.keys(env)) if (proxyVariable.test(key)) delete env[key]
    if (direct || this.settings.mode === 'direct') return env
    const values = { HTTP_PROXY: this.plan.http, HTTPS_PROXY: this.plan.https,
      NO_PROXY: [...loopbackNames, ...this.settings.lan ? privateRanges : [], ...this.plan.bypass].join(',') }
    for (const [key, value] of Object.entries(values)) {
      if (!value) continue
      env[key] = value
      // curl 只认小写的 http_proxy。Windows 的变量名不分大小写，只写一份。
      if (process.platform !== 'win32') env[key.toLowerCase()] = value
    }
    return env
  }

  status() {
    const { http, https, source } = this.plan
    const proxies = [...new Set([https, http].flatMap(proxy => proxy ? [proxyLabel(proxy)] : []))]
    const { registry, source: registrySource } = this.registry()
    return { proxy: proxies.join('，') || undefined, source, registry, registrySource }
  }

  exceptions(): readonly Readonly<Declared>[] { return [...this.declared] }

  /** 说明访问该地址走哪条线路，不含账号密码。 */
  describe(url: string) {
    const proxy = this.route(new URL(url))
    return proxy ? `经代理 ${proxyLabel(proxy)}` : '直连'
  }

  client(ctx: Context): NetworkClient {
    const fiber = ctx.fiber
    const known = this.clients.get(fiber)
    if (known) return known
    const lifetime = new AbortController()
    ctx.effect(() => () => {
      this.clients.delete(fiber)
      lifetime.abort(new Error('插件已停用，网络请求已取消'))
    })
    const client: NetworkClient = {
      ...connections(this.router, lifetime.signal),
      proxyFor: url => this.route(new URL(url)),
      env: () => this.childEnv(),
      npm: { registry: () => this.registry(), env: () => this.childEnv(!this.settings.npm.proxy) },
      direct: exception => {
        if (!exception.summary.trim() || !exception.reason.trim()) throw new Error('网络例外须写明影响和原因')
        ctx.effect(() => {
          const entry = { ...exception, id: String(++this.sequence), plugin: pluginId(fiber) }
          this.declared.add(entry)
          return () => { this.declared.delete(entry) }
        })
        return connections(this.router.direct, lifetime.signal)
      },
    }
    this.clients.set(fiber, client)
    return client
  }
}

/** 用原生 fetch 和 WebSocket 连接，线路由 `dispatcher` 决定，`lifetime` 中止时全部取消。 */
function connections(dispatcher: Dispatcher, lifetime: AbortSignal): NetworkConnections {
  return {
    fetch: (input, init) => {
      const own = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      const signal = AbortSignal.any(own ? [own, lifetime] : [lifetime])
      return globalThis.fetch(input, { ...init, signal, dispatcher } as RequestInit)
    },
    websocket(url: string | URL, { protocols, headers, signal: own }: WebSocketOptions = {}) {
      const signal = AbortSignal.any(own ? [own, lifetime] : [lifetime])
      signal.throwIfAborted()
      const socket = new WebSocket(url, { protocols, headers, dispatcher } as never)
      const close = () => socket.close()
      signal.addEventListener('abort', close, { once: true })
      socket.addEventListener('close', () => signal.removeEventListener('abort', close), { once: true })
      return socket
    },
  }
}
