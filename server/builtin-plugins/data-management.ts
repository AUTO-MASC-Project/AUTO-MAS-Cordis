import type { AdapterCatalog } from '../adapters.ts'
import { makeBackup, restoreBackup } from '../backup.ts'
import type { ManagedFilesService } from '../managed-files.ts'
import type { ScriptManager } from '../script-manager.ts'
import { field, text, ui } from '../features.ts'
import type { Feature, FeatureRuntime } from '../features.ts'
import { textParams } from '../operations.ts'

export default function createFeature({ dataDir, database }: FeatureRuntime): Feature {
  return { id: 'data-management', name: '数据管理', description: '主机信息、旧数据导入及备份', component: { inject: ['mas.ui', 'mas.database'], want: ['mas.adapters', 'mas.scripts', 'mas.managed-files'], apply(ctx) {
    const migrationFields = [
      field('root', '后端主机上的 AUTO-MAS 安装目录', { required: true, kind: 'hostpath', directory: true }),
      field('includeHistory', '同时导入旧运行历史', { kind: 'boolean', default: false }),
    ]
    const managed = () => ctx.get('mas.managed-files') as ManagedFilesService
    ui(ctx).panel(ctx, 'data-management', [
      { type: 'text', title: '执行主机', query: 'settings.host' },
      { type: 'text', title: '数据备份', text: '导出托管、账号、计划、队列、模拟器、游戏配置和历史记录。', download: '/api/ui/v1/download/backup' },
      { type: 'form', dialog: true, title: '恢复 MASuzuran 备份', action: 'backup.restore', result: true, submitLabel: '恢复', fields: [field('file', '备份文件', { required: true, kind: 'file' }), field('confirmed', '确认导入', { kind: 'boolean' })] },
      { type: 'form', dialog: true, title: '预览旧 AUTO-MAS 数据', action: 'migration.preview', result: true, submitLabel: '预览', fields: migrationFields },
      { type: 'form', dialog: true, title: '导入旧 AUTO-MAS 数据', action: 'migration.import', result: true, submitLabel: '导入', fields: [...migrationFields, field('confirmed', '确认导入', { kind: 'boolean' })] },
      { type: 'table', title: '未还原的脚本配置', query: 'managed-files.pending',
        columns: [{ key: 'adapter', label: '专项' }, { key: 'started', label: '运行时间' }, { key: 'files', label: '涉及的文件' }],
        rowActions: [{ id: 'managed-files.discard', label: '放弃还原',
          confirm: '这些配置会在下次启动或运行前自动还原，一般不需要放弃。放弃后，脚本保留当前的配置，MASuzuran 保存的原配置会删除，不能恢复。请先确认脚本中的配置正确，且没有留下不需要的账号信息。' }] },
    ], {
      'managed-files.pending': async () => (await managed().pending()).map(item => ({ id: `${item.adapter}/${item.id}`,
        adapter: (ctx.get('mas.adapters') as AdapterCatalog | undefined)?.get(item.adapter)?.title ?? `${item.adapter}（专项未启用）`,
        started: item.started ?? '记录无法读取', files: item.files.join('\n') })),
      'settings.host': () => `平台 ${process.platform} ${process.arch} · Node.js ${process.version}\n数据目录 ${dataDir}`,
    }, {
      'managed-files.discard': async input => {
        const [adapter = '', id = ''] = text(input, 'id', '记录').split('/')
        await managed().discard(adapter, id)
        return { message: '已放弃还原，专项可以重新运行' }
      },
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
    }, { operations: {
      'settings.host': { name: '查看执行主机' },
      'managed-files.pending': { name: '列出未还原的脚本配置' },
      'managed-files.discard': { name: '放弃还原脚本配置', description: '脚本保留当前的配置，保存的原配置会删除，不能恢复。', params: textParams({ id: '记录 ID' }), effect: 'destructive' },
      'backup.restore': { name: '恢复备份', description: '只新增备份里有而现在没有的条目，不覆盖已有内容。' },
      'migration.preview': { name: '预览旧 AUTO-MAS 数据', effect: 'read' },
      'migration.import': { name: '导入旧 AUTO-MAS 数据', description: '只新增条目，导入的托管需要手动启用。' },
    } })
    ui(ctx).download(ctx, 'backup', () => makeBackup(database), undefined, { name: '下载数据备份', description: '导出托管、账号、计划、队列和历史记录。文件包含账号信息，妥善保管。', output: 'JSON 文件' })
  } } }
}
