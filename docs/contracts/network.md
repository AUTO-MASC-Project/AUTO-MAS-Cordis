# C12 网络访问契约

> 所属契约体系与例外原则见 [README.md](README.md)。
> 状态：已实现，随下一个 Runtime 和 SDK 版本发布。
> 实现：`server/network.ts`（接口）、`server/network-service.ts`、`server/builtin-plugins/network.ts`。

## 0. 一句话

**Runtime 内的插件访问互联网都经过 `mas.network`。用户只在一个地方填代理和 npm 源，插件不自己处理代理。**

## 1. 范围

| 情况 | 是否受约束 |
| --- | --- |
| 插件和中间件在服务端发起的 HTTP(S)、WebSocket 请求 | 是 |
| 插件启动的、会联网的子进程（npm、pip 等） | 是，代理由 `env()` 或 `proxyFor()` 提供 |
| 访问本机程序（OBS、ADB、脚本自带的本地接口） | 否。经 `mas.network` 访问时回环地址也总是直连 |
| 用户安装的脚本程序自己联网 | 否，由脚本自己的设置决定 |
| 浏览器端代码 | 否，由浏览器决定 |
| Desktop、首次安装、`--init-environment` | 否。这时 Runtime 还没有运行，插件服务不存在。命令行沿用启动环境变量 |

## 2. 契约

### 2.1 接口

```ts
import { network } from '@auto-mas/plugin-sdk/server/network'

export default definePlugin({
  inject: ['mas.network'],
  apply(ctx) {
    const net = network(ctx)
    // 与原生 fetch 相同，可以直接传给接受 fetch 参数的函数
    const load = () => net.fetch('https://example.com/data.json', { signal: AbortSignal.timeout(15_000) })
  },
})

type NetworkClient = {
  fetch: typeof globalThis.fetch
  websocket(url: string | URL, options?: { protocols?: string | string[]; headers?: Record<string, string>; signal?: AbortSignal }): WebSocket
  proxyFor(url: string | URL): string | undefined
  env(): NodeJS.ProcessEnv
  npm: { registry(): { registry: string; source: string }; env(): NodeJS.ProcessEnv }
  direct(exception: { summary: string; reason: string; scope?: string[] }): { fetch; websocket }
}
```

### 2.2 规则

1. 用 `inject: ['mas.network']` 声明依赖，用 `network(ctx)` 取客户端。`network` 是必需插件，不能停用，不用准备没有它时的退路。
2. 客户端绑定 `ctx` 的作用域。插件停用或热重载时，没完成的请求（包括正在读的响应正文）中止，WebSocket 关闭。
3. 每次请求按目标地址选路，重定向的每一跳重新选。插件不判断要不要走代理。
4. 超时由调用方用 `signal` 指定，服务不设总时长，因为下载可能很久。响应大小、重定向目标、校验值仍由调用方检查。
5. `proxyFor()` 只给只认参数的子进程用，例如 pip 的 `--proxy`。返回值可能带代理的账号和密码，不写进日志、通知和错误信息。
6. 查询或安装 npm 包时，源地址取 `npm.registry()`，子进程环境取 `npm.env()`。插件不另设 npm 源。
7. 插件不设自己的代理选项。
8. 契约中心把客户端交给插件时，插件用交来的那个：通知渠道用 `send` 上下文的 `network`，脚本程序更新模块用 `UpdateContext.network`，选项源用 `context.fetch`。

### 2.3 设置

设置 →「网络」，保存后立即生效，不重启任何插件；进行中的请求按原来的线路走完。

| 设置 | 说明 |
| --- | --- |
| 代理方式 | 自动（默认）：用启动环境变量 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`，没有就直连。手动：用填写的代理。直连：忽略环境变量 |
| 代理地址 | `http://`、`https://` 或 `socks5://`。账号和密码单独填写，密码加密保存 |
| 直连名单 | 域名（含子域名）、IP 或网段。回环地址总是直连 |
| 局域网直连 | 默认开。私有网段、链路本地地址、`.local` 和不带点的主机名直连 |
| npm 源 | 自动时用运行环境记录的源（包括 Desktop 安装时选的），没有就用公共源 |
| npm 源使用代理 | 默认开。用国内镜像时可以关掉，关掉后该源的查询和 npm 安装都直连 |

### 2.4 兜底

插件或它用的库直接调用 Node 自带的 `fetch`、`WebSocket` 时，同样按上面的设置选路。兜底是为了让没有适配的插件也能用上代理，不代表可以不遵守契约：

- 兜底的请求不绑定作用域，插件停用后不会中止。
- 走 `node:http`、`node:net` 的库（`axios`、`ws`、`nodemailer` 等）兜不住，仍然直连。
- Node 内置的 undici 主版本和本插件用的不一致时，兜底不启用，日志里有一条警告。升级 Node 主版本时要一起核对。

## 3. 可声明的例外

| kind | 含义 | 怎么声明 |
| --- | --- | --- |
| `network.direct` | 必须直连，或自己实现网络连接 | `network(ctx).direct({ summary, reason, scope })` |

- `summary` 写改了什么、影响什么，`reason` 写为什么做不到，两者都要让用户看得懂。`scope` 可选，列出涉及的主机。
- 返回的 `fetch` 和 `websocket` 总是直连。自己实现连接的插件只声明，不用返回值。
- 例外显示在「网络」设置页，插件停用后消失。普通插件没有 `AdapterSpec.exceptions`，所以专项和普通插件都在这里声明。

当前用例：`notification-smtp`（邮件端口通常不能经 HTTP 代理转发）。
