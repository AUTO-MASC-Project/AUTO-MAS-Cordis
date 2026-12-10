import type { AddressInfo } from 'node:net'
import type { AdapterCatalog } from '../adapters.ts'
import { webUiListeningFormat } from '../lifecycle-logs.ts'
import { registerPaths } from '../paths.ts'
import { listenerHostname } from '../runtime-listener.ts'
import { UiRegistry } from '../ui.ts'
import { ThemeService } from '../theme.ts'
import { store } from '../features.ts'
import type { Feature, FeatureRuntime } from '../features.ts'

declare module 'cordis' {
  interface Events {
    'mas/web-listening'(address: Readonly<AddressInfo>): void
  }
  interface Context {
    'mas.theme': ThemeService
  }
}

export default function createFeature({ dataDir, publish }: FeatureRuntime): Feature {
  return { id: 'webui', name: 'Web 控制台', description: '同源 API、声明式配置、插件页面和主题插槽', required: true,
    component: { inject: ['mas.storage-core'], provide: ['mas.ui', 'mas.theme'], apply(ctx) {
      ctx.provide('mas.ui', new UiRegistry(publish, id => {
        const catalog = ctx.get('mas.adapters') as AdapterCatalog | undefined
        const adapter = catalog?.get(id.split('.')[0])
        return !!adapter && [...adapter.scriptFields, ...adapter.accountFields ?? []].some(field => field.source === id)
      }))
      ctx.provide('mas.theme', new ThemeService(store(ctx), publish))
      ctx.inject(['mas.ui'], nested => registerPaths(nested, dataDir))
      ctx.on('mas/web-listening', ({ address, port }) => {
        ctx.logger('webui').info(webUiListeningFormat, listenerHostname(address), port)
      })
    } },
  }
}
