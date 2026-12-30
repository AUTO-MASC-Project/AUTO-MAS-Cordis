import type { Context } from 'cordis'
import { registryUrl } from '../environment-install.ts'
import { definePlugin, ui, type Feature } from '../features.ts'
import { automaticRegistry, bypassEntry, NetworkManager, proxyAddress, type NetworkSettings } from '../network-service.ts'
import { problem, Schema } from '../schema.ts'
import type { SettingsService } from '../settings.ts'
import type { Component } from '../ui.ts'

const mode = Schema.union([
  Schema.const('auto').description('自动：使用启动环境变量里的代理，没有就直连'),
  Schema.const('manual').description('手动：使用下面填写的代理'),
  Schema.const('direct').description('直连：不使用代理，也忽略环境变量'),
]).default('auto').description('代理方式。插件访问互联网、下载更新和安装 npm 包时使用。')

const checked = (check: (value: string) => string) => (value: string) => {
  try { return check(value) } catch (error) { throw problem((error as Error).message) }
}

const registry = checked(value => {
  const text = value?.trim()
  if (!text || text === automaticRegistry) return automaticRegistry
  if (!URL.canParse(text)) throw new Error('npm 源地址无效，例如 https://registry.npmmirror.com/')
  return registryUrl(text)
})

export const Config = Schema.intersect([
  Schema.object({ mode }),
  Schema.union([
    Schema.object({
      mode: Schema.const('manual').required(),
      proxy: Schema.transform(Schema.string().role('link').required(), value => proxyAddress(value), true).required()
        .description('代理地址，支持 http://、https:// 和 socks5://，例如 http://127.0.0.1:7890。账号和密码填在下面，不要写进地址'),
      username: Schema.string().default('').description('代理账号，不需要认证时留空'),
      password: Schema.string().role('secret').default('').description('代理密码'),
    }),
    Schema.object({ mode: Schema.const('direct').required() }),
    Schema.object({ mode: Schema.const('auto') }),
  ]),
  Schema.object({
    bypass: Schema.array(Schema.transform(Schema.string().required(), checked(bypassEntry), true)).default([])
      .description('直连名单。填域名（包含子域名）、IP 或网段，例如 example.com、10.0.0.0/8。本机地址总是直连。'),
    lan: Schema.boolean().default(true).description('局域网地址直连'),
    npm: Schema.object({
      registry: Schema.transform(Schema.string().role('link').default(automaticRegistry), registry, true).default(automaticRegistry)
        .description('npm 源，安装和更新 Runtime、插件时使用，可以填镜像地址，例如 https://registry.npmmirror.com/。auto 使用运行环境记录的源，没有就用公共源。软件源提供将要运行的程序，请只使用可信地址。'),
      proxy: Schema.boolean().default(true).description('访问 npm 源时使用代理。使用国内镜像时可以关闭。'),
    }).description('npm'),
  }),
])

type PluginManager = { environment(): { registry?: string } }

const reason = (error: unknown) => {
  const { cause, message } = error as Error & { cause?: { message?: string; code?: string } }
  return cause?.code ?? cause?.message ?? message
}

export default function createFeature(): Feature {
  return { id: 'network', name: '网络', description: '统一管理代理和 npm 源，插件都经过它访问互联网', required: true, component: definePlugin({
    Config, provide: ['mas.network'], want: {
      'mas.plugins': true,
      'mas.ui': (scope: Context, service: NetworkManager) => pages(scope, service),
    },
    apply(ctx: Context, config: ReturnType<typeof Config>) {
      const service = new NetworkManager(config as NetworkSettings, {
        environmentRegistry: () => (ctx.get('mas.plugins') as PluginManager | undefined)?.environment().registry,
        warn: message => ctx.logger('network').warn(message),
      })
      ctx.effect(() => service.installFallback())
      // 原地换设置。重启本插件会让所有依赖它的插件跟着重启，打断运行中的任务。
      ctx.on('internal/update', (next: ReturnType<typeof Config>) => { service.update(next as NetworkSettings) })
      ctx.provide('mas.network', service)
      return service
    },
  }) }
}

function pages(ctx: Context, service: NetworkManager) {
  const components: Component[] = [
    { type: 'metrics', title: '当前状态', query: 'network.status' },
    { type: 'form', title: '测试连接', action: 'network.test', result: true, submitLabel: '测试', fields: [] },
    { type: 'table', title: '不经过这里的连接', query: 'network.exceptions', columns: [
      { key: 'plugin', label: '插件' }, { key: 'summary', label: '影响' }, { key: 'reason', label: '原因' }, { key: 'scope', label: '地址' },
    ] },
  ]
  ui(ctx).panel(ctx, 'network', components, {
    'network.status': () => {
      const { proxy, source, registry, registrySource } = service.status()
      return [{ label: '代理', value: proxy ?? '直连', detail: `来自${source}` }, { label: 'npm 源', value: registry, detail: `来自${registrySource}` }]
    },
    'network.exceptions': () => service.exceptions().map(({ scope, ...item }) => ({ ...item, scope: scope?.join('、') ?? '' })),
  }, {
    'network.test': async () => {
      const { fetch } = service.client(ctx)
      const { registry } = service.registry()
      const targets = { 'npm 源': new URL('-/ping', registry).href, GitHub: 'https://github.com/robots.txt' }
      return Object.fromEntries(await Promise.all(Object.entries(targets).map(async ([name, url]) => {
        const started = performance.now()
        const result = await fetch(url, { signal: AbortSignal.timeout(10_000) }).then(async response => {
          await response.body?.cancel()
          return `HTTP ${response.status}，${Math.round(performance.now() - started)} 毫秒`
        }, error => `连接失败：${reason(error)}`)
        return [name, `${service.describe(url)}，${result}`]
      })))
    },
  }, { level: 4, operations: {
    'network.status': { name: '查看网络状态' }, 'network.exceptions': { name: '查看直连的插件' },
    'network.test': { name: '测试网络连接', description: '访问 npm 源和 GitHub，显示线路和耗时。', effect: 'read' },
  } })
  ctx.inject(['mas.settings'], scope => {
    const settings = scope.get('mas.settings') as SettingsService
    settings.section(scope, 'network', { title: '网络', description: '代理和 npm 源，对所有插件生效', order: 5, pluginId: 'network',
      components: [{ type: 'plugin-config', title: '代理与 npm 源', fixed: { id: 'network' } }, ...components] })
  })
}
