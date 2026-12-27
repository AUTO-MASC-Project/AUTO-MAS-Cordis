import { lookup } from 'node:dns/promises'
import { readFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { isIP, type AddressInfo } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import type { Context } from 'cordis'
import type { WebAuth } from './auth.ts'
import { writeStorageFile } from './storage-config.ts'
import type { SettingsService } from './settings.ts'
import type { Input, UiRegistry } from './ui.ts'

type ListenerBinding = { host: string; port: number; additionalPorts: number; ipv6Only: boolean; webOrigin?: string }
const defaults: ListenerBinding = { host: '127.0.0.1', port: 5141, additionalPorts: 9, ipv6Only: false }

function normalizeHost(value: string) {
  const host = value.trim().toLowerCase()
  if (host === 'localhost' || isIP(host) === 4) return host
  const literal = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (isIP(literal) === 6 && !literal.includes('%')) return new URL(`http://[${literal}]`).hostname.slice(1, -1)
}

export function isLoopback(host: string) {
  const address = normalizeHost(host)
  return address !== undefined && (address === 'localhost' || address === '::1' ||
    address.startsWith('127.') || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]+$/u.test(address))
}

export function listenerHostname(address: string) {
  const host = normalizeHost(address) ?? address
  if (host === '0.0.0.0') return '127.0.0.1'
  if (host === '::') return '[::1]'
  return isIP(host) === 6 ? `[${host}]` : host
}

export function listenerOrigin(address: string, port: number) {
  return new URL(`http://${listenerHostname(address)}:${port}`).origin
}

export function httpsOrigin(value: unknown) {
  const url = typeof value === 'string' && URL.parse(value)
  if (url && url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) return url
}

// Several reverse-proxy origins are stored in one string, one per line. Commas and spaces also separate them.
export function httpsOrigins(value: unknown) {
  if (typeof value !== 'string') return
  const origins: URL[] = []
  for (const item of value.split(/[\s,]+/u).filter(Boolean)) {
    const origin = httpsOrigin(item)
    if (!origin) return
    if (!origins.some(known => known.host === origin.host)) origins.push(origin)
  }
  return origins
}

function parse(input: Input): ListenerBinding {
  const { port, additionalPorts, ipv6Only = false, webOrigin } = input
  const host = typeof input.host === 'string' && normalizeHost(input.host)
  if (!host) throw new Error('监听地址须为 IPv4、IPv6 或 localhost')
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('起始端口须为 0 至 65535 的整数')
  if (typeof additionalPorts !== 'number' || !Number.isInteger(additionalPorts) || additionalPorts < 0 ||
    additionalPorts > (port === 0 ? 0 : 65535 - port)) throw new Error('备用端口范围无效。自动选端口时，后续尝试数量须为 0')
  if (typeof ipv6Only !== 'boolean') throw new Error('仅监听 IPv6 须为布尔值')
  const origins = webOrigin === undefined ? undefined : httpsOrigins(webOrigin)
  if (webOrigin !== undefined && !origins) throw new Error('HTTPS 反代地址须为 https:// 开头的源地址，每行一个，例如 https://mas.example.com')
  return { host, port, additionalPorts, ipv6Only, webOrigin: origins?.map(origin => origin.origin).join('\n') }
}

export async function loadListenerSettings(dataDir: string, env: NodeJS.ProcessEnv = {}) {
  const path = join(dataDir, 'listener.json')
  const source = await readFile(path, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  let saved = defaults
  if (source !== undefined) {
    try { saved = parse(JSON.parse(source)) }
    catch (error) { throw new Error('listener.json 无法读取，请检查全局监听配置', { cause: error }) }
  }
  const port = env.MAS_PORT ? Number(env.MAS_PORT) : saved.port
  const ipv6Only = env.MAS_IPV6_ONLY
  if (ipv6Only !== undefined && ipv6Only !== '0' && ipv6Only !== '1') throw new Error('MAS_IPV6_ONLY 须为 0 或 1')
  const overrides = !!(env.MAS_HOST || env.MAS_PORT || env.MAS_PORT_RANGE || ipv6Only !== undefined || env.MAS_WEB_ORIGIN !== undefined)
  const active = parse({ host: env.MAS_HOST || saved.host, port,
    additionalPorts: env.MAS_PORT_RANGE ? Number(env.MAS_PORT_RANGE) : env.MAS_PORT ? 0 : saved.additionalPorts,
    ipv6Only: ipv6Only === undefined ? saved.ipv6Only : ipv6Only === '1',
    webOrigin: env.MAS_WEB_ORIGIN ?? saved.webOrigin })
  let writes = Promise.resolve()
  return {
    active, overrides,
    source: overrides ? '启动环境变量' : source === undefined ? 'Runtime 默认值' : '全局设置',
    snapshot: () => saved,
    save(input: Input) {
      const next = parse(input)
      const pending = writes.then(async () => {
        await writeStorageFile(path, JSON.stringify(next, null, 2) + '\n')
        saved = next
      })
      writes = pending.catch(() => {})
      return pending
    },
  }
}

export type ListenerSettings = Awaited<ReturnType<typeof loadListenerSettings>>

export async function listenRuntime(server: Server, { host, port, additionalPorts, ipv6Only }: ListenerBinding, signal?: AbortSignal) {
  const bindHost = host === 'localhost'
    ? (await lookup(host, { all: true })).find(({ address }) => isLoopback(address))?.address ?? defaults.host
    : host
  for (let candidate = port; candidate <= port + additionalPorts; candidate++) {
    signal?.throwIfAborted()
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (error: Error) => { server.off('listening', ready); reject(error) }
        const ready = () => { server.off('error', fail); resolve() }
        server.once('error', fail)
        server.once('listening', ready)
        try { server.listen({ host: bindHost, port: candidate, exclusive: true, ipv6Only: bindHost === '::' && ipv6Only }) }
        catch (error) { server.off('error', fail); server.off('listening', ready); reject(error) }
      })
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    }
  }
  const range = additionalPorts ? `${port}–${port + additionalPorts}` : String(port)
  throw Object.assign(new Error(`监听地址 ${host} 的端口 ${range} 已被占用`), { code: 'EADDRINUSE' })
}

type AddressRow = { id: string; scope: string; url: string; note?: string }

/** Addresses other devices can open, derived from the socket the Runtime actually bound. */
export function reachableAddresses(config: ListenerSettings, bound: AddressInfo | undefined, inheritedOrigin?: string): AddressRow[] {
  if (!bound) return []
  const { host, port: startPort, ipv6Only } = config.active
  const url = (address: string) => listenerOrigin(address, bound.port)
  const moved = startPort !== 0 && bound.port !== startPort ? `起始端口 ${startPort} 被占用，本次使用 ${bound.port}` : undefined
  const rows: AddressRow[] = []
  const add = (scope: string, address: string, note?: string) => {
    if (!rows.some(row => row.url === address)) rows.push({ id: address, scope, url: address, note })
  }
  const any = host === '0.0.0.0' || host === '::'
  if (any || isLoopback(host)) add('本机', url(host), moved)
  if (any) {
    for (const addresses of Object.values(networkInterfaces())) for (const item of addresses ?? []) {
      if (item.internal) continue
      if (item.family === 'IPv4' ? host === '::' && ipv6Only : host === '0.0.0.0' || /^fe80:/iu.test(item.address)) continue
      add('局域网', url(item.address), moved)
    }
  } else if (!isLoopback(host)) add('局域网', url(host), moved)
  for (const origin of httpsOrigins(config.active.webOrigin ?? inheritedOrigin) ?? []) {
    add('域名', origin.origin, `反向代理的上游指向本机端口 ${bound.port}`)
  }
  return rows
}

export function registerListenerSettings(ctx: Context, config: ListenerSettings, auth: WebAuth, inheritedOrigin?: string,
  bound: () => AddressInfo | undefined = () => undefined) {
  const settings = ctx.get('mas.settings') as SettingsService
  const ui = ctx.get('mas.ui') as UiRegistry
  const initial = { ...config.snapshot(), webOrigin: config.snapshot().webOrigin ?? inheritedOrigin ?? '' }
  settings.section(ctx, 'access', { title: '服务与访问', components: [
    { type: 'table', title: '当前访问地址', query: 'settings.listener.addresses', columns: [
      { key: 'scope', label: '范围' }, { key: 'url', label: '地址' }, { key: 'note', label: '说明' },
    ] },
    { type: 'form', title: 'Runtime 监听配置', action: 'settings.listener.save', initial, submitLabel: '保存监听配置', fields: [
      { key: 'host', label: '监听地址', required: true,
        hint: '127.0.0.1 和 ::1 仅本机可访问。0.0.0.0 监听所有 IPv4 网卡，:: 监听所有 IPv6 网卡。' },
      { key: 'ipv6Only', label: '仅监听 IPv6', kind: 'boolean',
        hint: '仅在监听地址为 :: 时生效。关闭后可在支持双栈的系统上同时接受 IPv4 和 IPv6 连接。' },
      { key: 'port', label: '起始端口', kind: 'number', min: 0, max: 65535, step: 1, required: true, hint: '填 0 由系统分配空闲端口。' },
      { key: 'additionalPorts', label: '后续尝试端口数', kind: 'number', min: 0, max: 65535, step: 1, required: true, hint: '例如 3 表示起始端口被占用时，依次尝试后面 3 个端口。' },
      { key: 'webOrigin', label: 'HTTPS 反代地址', kind: 'textarea',
        hint: '经 Caddy、Nginx 等反向代理访问时使用的地址，每行一个，例如 https://mas.example.com。留空关闭。HTTPS 证书由反向代理负责，并请将后续尝试端口数设为 0 以固定上游端口。' },
    ] },
  ] })
  ui.scope(ctx, undefined, {
    'settings.listener.addresses': () => reachableAddresses(config, bound(), inheritedOrigin),
  }, {
    'settings.listener.save': async input => {
      const next = parse({ ...input, webOrigin: input.webOrigin ?? '' })
      if (!isLoopback(next.host) && !auth.isEnabled() && !auth.hasApiToken()) throw new Error('监听非回环地址前，请启用控制台认证或配置 MAS_TOKEN')
      if (next.webOrigin && !auth.isEnabled()) throw new Error('配置 HTTPS 反代前，请启用控制台认证')
      await config.save(next)
      Object.assign(initial, next)
      return { message: config.overrides ? '已保存。重启 Runtime 后生效，启动环境变量仍优先。' : '已保存，重启 Runtime 后生效。' }
    },
  }, { operations: {
    'settings.listener.addresses': { name: '查看控制台地址' },
    'settings.listener.save': { name: '保存监听设置', description: '修改监听地址、端口和反代地址，重启后生效。填错会让其他设备无法访问控制台。', effect: 'host' },
  } })
}
