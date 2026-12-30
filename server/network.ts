/**
 * 网络访问契约（docs/contracts/network.md）的公开接口，入口 `@auto-mas/plugin-sdk/server/network`。
 * 这里只有类型和取客户端的函数，实现在 `network-service.ts`，插件不必带上 undici。
 */
import type { Context } from 'cordis'

/** 不走统一线路的声明。两句话都展示给用户。 */
export type NetworkException = {
  /** 改了什么、影响什么。 */
  summary: string
  /** 为什么做不到契约要求。 */
  reason: string
  /** 涉及的主机。 */
  scope?: string[]
}

export type WebSocketOptions = { protocols?: string | string[]; headers?: Record<string, string>; signal?: AbortSignal }

export type NetworkConnections = {
  /** 与原生 `fetch` 相同，可以传给任何接受 fetch 参数的函数。 */
  fetch: typeof globalThis.fetch
  /** 返回标准 `WebSocket`。`signal` 中止或作用域销毁时关闭连接。 */
  websocket(url: string | URL, options?: WebSocketOptions): WebSocket
}

export type NetworkClient = NetworkConnections & {
  /** 访问该地址用的代理，直连时为 undefined。只交给只认参数的子进程；可能带账号密码，不得写进日志。 */
  proxyFor(url: string | URL): string | undefined
  /** 会联网的子进程用的环境变量：当前进程环境，加上或去掉代理变量。 */
  env(): NodeJS.ProcessEnv
  npm: {
    /** 当前使用的 npm 源和它的来历。 */
    registry(): { registry: string; source: string }
    /** npm 子进程用的环境变量。 */
    env(): NodeJS.ProcessEnv
  }
  /** 声明 `network.direct` 例外，返回总是直连的客户端。自己实现连接的插件只声明，不用返回值。 */
  direct(exception: NetworkException): NetworkConnections
}

export interface NetworkService {
  client(ctx: Context): NetworkClient
}

/** 绑定 `ctx` 作用域的网络客户端。插件要在 `inject` 里写 `mas.network`。 */
export function network(ctx: Context): NetworkClient {
  const service = ctx.get('mas.network') as NetworkService | undefined
  if (!service) throw new Error('插件没有声明对 mas.network 的依赖')
  return service.client(ctx)
}
