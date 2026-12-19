import type { AdapterCatalog } from '../adapters.ts'
import { makeBackup, restoreBackup } from '../backup.ts'
import type { ScriptManager } from '../script-manager.ts'
import { field, text, ui } from '../features.ts'
import type { Feature, FeatureRuntime } from '../features.ts'

export default function createFeature({ dataDir, database }: FeatureRuntime): Feature {
  return { id: 'data-management', name: '数据管理', description: '主机信息、旧数据导入及备份', component: { inject: ['mas.ui', 'mas.database'], apply(ctx) {
    const migrationFields = [
      field('root', '后端主机上的 MAS 安装目录', { required: true, kind: 'hostpath', directory: true }),
      field('includeHistory', '同时导入旧运行历史', { kind: 'boolean', default: false }),
    ]
    ui(ctx).panel(ctx, 'data-management', [
      { type: 'metrics', title: '执行主机', query: 'settings.host' },
      { type: 'text', title: '数据备份', text: '导出托管、账号、计划、队列、模拟器、游戏配置和历史记录。', download: '/api/ui/v1/download/backup' },
      { type: 'form', title: '恢复 AUTO-MASC 备份', action: 'backup.restore', result: true, fields: [field('file', '备份文件', { required: true, kind: 'file' }), field('confirmed', '确认导入', { kind: 'boolean' })] },
      { type: 'form', title: '预览旧 MAS 数据', action: 'migration.preview', result: true, fields: migrationFields },
      { type: 'form', title: '导入旧 MAS 数据', action: 'migration.import', result: true, fields: [...migrationFields, field('confirmed', '确认导入', { kind: 'boolean' })] },
    ], {
      'settings.host': () => [{ label: '平台', value: `${process.platform} ${process.arch}` }, { label: 'Node.js', value: process.version }, { label: '数据目录', value: dataDir }],
    }, {
      'backup.restore': input => {
        if (input.confirmed !== true) throw new Error('请确认恢复')
        return restoreBackup(database, text(input, 'file', '备份文件'))
      },
      'migration.preview': async input => {
        const { previewMigration } = await import('../migration/index.ts')
        const preview = await previewMigration(text(input, 'root', '安装目录'), { includeHistory: input.includeHistory !== false, dataDir })
        return {
          scripts: preview.scripts.length, accounts: preview.accounts.length, queues: preview.queues.length, plans: preview.plans.length,
          emulators: preview.emulators.length, games: preview.games.length, history: preview.history.length, warnings: preview.warnings,
        }
      },
      'migration.import': async input => {
        if (input.confirmed !== true) throw new Error('请确认导入')
        const { previewMigration, migrationBackup } = await import('../migration/index.ts')
        const { applyLegacyDrafts, convertLegacyConfigs } = await import('../migration/convert.ts')
        const options = { includeHistory: input.includeHistory !== false, dataDir }
        const preview = await previewMigration(text(input, 'root', '安装目录'), options)
        // Execution plugins may be absent, for example before the components step has loaded them.
        const adapters = ctx.get('mas.adapters') as AdapterCatalog | undefined
        const scripts = ctx.get('mas.scripts') as ScriptManager | undefined
        convertLegacyConfigs(preview, adapters)
        const fresh = async (name: 'scripts' | 'accounts', rows: typeof preview.scripts) =>
          (await Promise.all(rows.map(async row => await database.get(name, String(row.id)) ? undefined : row))).filter(row => row !== undefined)
        const inserted = { ...preview, scripts: await fresh('scripts', preview.scripts), accounts: await fresh('accounts', preview.accounts) }
        const restored = await restoreBackup(database, JSON.stringify(migrationBackup(preview, options)))
        const converted = scripts ? await applyLegacyDrafts(inserted, scripts) : 0
        return { ...restored, converted, warnings: preview.warnings }
      },
    })
    ui(ctx).download(ctx, 'backup', () => makeBackup(database))
  } } }
}
