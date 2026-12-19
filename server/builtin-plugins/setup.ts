import type { Context } from 'cordis'
import { database, text, ui, type Feature } from '../features.ts'
import { Schema } from '../schema.ts'
import { SetupFlow, type SetupHost } from '../setup-flow.ts'
import type { Input } from '../ui.ts'

declare module 'cordis' {
  interface Context {
    'mas.setup-host': SetupHost
  }
}

const Config = Schema.object({ initialized: Schema.boolean().default(false).description('已初始化（关闭并保存，重启后重新进入向导）') })

export default function createFeature(): Feature {
  return { id: 'setup', name: '初始化', description: '首次启动时配置组件、界面和旧数据导入', component: {
    Config, inject: ['mas.setup-host', 'mas.database', 'mas.theme', 'mas.ui'], async apply(ctx: Context, config: ReturnType<typeof Config>) {
      if (config.initialized) return
      const host = ctx.get('mas.setup-host')!
      const installation = host.installation
      const registry = ui(ctx)
      const theme = ctx.get('mas.theme')!
      function migration(action: string, input: Input) {
        const handle = registry.actions.get(action)
        if (!handle) throw new Error('数据管理插件未启用，可在初始化完成后再导入旧 MAS 配置')
        return handle(input)
      }
      const flow = await SetupFlow.load({ database: database(ctx), agreement: host.agreement, installation, finish: () => host.finish(),
        setAppearance: async input => { await theme.select(input) }, migrationPreview: input => migration('migration.preview', input),
        migrationImport: input => migration('migration.import', input) })
      registry.scope(ctx, { id: 'setup', title: '初始化', path: '/setup', nav: false, view: 'builtin:setup', components: [] }, {
        'setup.flow': () => flow.status(),
        'setup.status': () => {
          flow.requireStep('components')
          return { ...installation.status(), canRestart: host.canRestart() }
        },
        'setup.default': () => {
          flow.requireStep('components')
          return { yaml: installation.defaultYaml }
        },
      }, {
        'setup.preview': ({ yaml, registry }) => {
          flow.requireStep('components')
          if (yaml !== undefined && typeof yaml !== 'string' || registry !== undefined && typeof registry !== 'string') {
            throw new Error('请输入有效的 YAML 文本和 npm 注册表')
          }
          return installation.preview(yaml, registry)
        },
        'setup.start': input => {
          flow.requireStep('components')
          host.beforeStart()
          return installation.apply(text(input, 'previewId', '安装清单'), input.selectedIds)
        },
        'setup.cancel': () => {
          flow.requireStep('components')
          return installation.cancel()
        },
        'setup.restart': () => {
          flow.requireStep('components')
          return host.restart()
        },
        'setup.migration-preview': input => flow.previewMigration(input),
        'setup.advance': input => flow.advance(input),
      })
    },
  } }
}
