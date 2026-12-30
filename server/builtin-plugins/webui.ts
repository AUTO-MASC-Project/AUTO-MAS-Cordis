import type { AddressInfo } from 'node:net'
import { webUiListeningFormat } from '../lifecycle-logs.ts'
import { registerOperationRecords } from '../operation-records.ts'
import { registerPaths } from '../paths.ts'
import type { NetworkService } from '../network.ts'
import type { ScriptManager } from '../script-manager.ts'
import { listenerHostname } from '../runtime-listener.ts'
import { UiRegistry } from '../ui.ts'
import { ThemeService } from '../theme.ts'
import { database, owned } from '../features.ts'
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
    component: { inject: ['mas.database'], provide: ['mas.ui', 'mas.theme'], want: ['mas.scripts', 'mas.network'], async apply(ctx) {
      ctx.provide('mas.ui', new UiRegistry(publish, { cacheDir: dataDir, scripts: () => ctx.get('mas.scripts') as ScriptManager | undefined,
        fetch: () => (ctx.get('mas.network') as NetworkService | undefined)?.client(ctx).fetch }))
      const themes = await owned(ctx, () => ThemeService.create(database(ctx), publish), opened => opened.dispose())
      ctx.provide('mas.theme', themes)
      ctx.inject(['mas.ui'], nested => registerPaths(nested, dataDir))
      ctx.inject(['mas.ui'], nested => registerOperationRecords(nested, database(ctx)))
      ctx.on('mas/web-listening', ({ address, port }) => {
        ctx.logger('webui').info(webUiListeningFormat, listenerHostname(address), port)
      })
    } },
  }
}
