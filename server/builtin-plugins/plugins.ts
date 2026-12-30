import { definePlugin, text, ui } from '../features.ts'
import type { PluginLoadKind } from '../plugin-workspace.ts'
import type { Row } from '../database.ts'
import type { Feature } from '../features.ts'
import type { AccessLevel } from '../access-policy.ts'
import { textParams } from '../operations.ts'
import { Schema } from '../schema.ts'
import type { PluginSettings, SettingsService } from '../settings.ts'

type PluginManager = {
  list(): Row[]; toggle(id: string, enabled?: boolean): Promise<unknown>;
  /** Plugins that decide who owns the host, such as the login. */
  ownerOnly(id: string): boolean;
  /** The lowest level that sees anything of a plugin's settings. */
  configLevel(id: string): AccessLevel;
  /** What the settings page shows of the plugins that are switched on. */
  settings(): PluginSettings[];
  /** Where the settings page shows a plugin, by plugin ID. */
  settingsLocations(): Map<string, string>;
  detail(id: string, level?: AccessLevel): Promise<unknown>; save(id: string, config: unknown, profileId?: string, level?: AccessLevel): Promise<unknown>;
  /** One secret of a plugin's saved settings. `path` leads to it; numbers are list positions. */
  reveal(id: string, path: readonly (string | number)[], level: AccessLevel): Promise<string | undefined>;
  inspect(id: string): Promise<unknown>;
  groups(): string[]; createGroup(name: string): Promise<void>; moveGroup(id: string, group?: string | null): Promise<void>;
  rename(id: string, name: string): Promise<void>; reload(id: string): Promise<void>;
  cloneProfile(id: string, name: string): Promise<unknown>; renameProfile(id: string, profileId: string, name: string): Promise<void>;
  removeProfile(id: string, profileId: string): Promise<void>; switchProfile(id: string, profileId: string): Promise<void>;
  install(name: string, source: string): Promise<unknown>; uninstall(id: string): Promise<void>;
  workspaceOptions?: () => Promise<{ value: string; label: string }[]>;
  installWorkspace?: (folder: string) => Promise<unknown>;
  loadOptions?: () => Promise<unknown>;
  load?: (kind: PluginLoadKind, id: string) => Promise<unknown>;
}

export default function createFeature(): Feature {
  return { id: 'plugins', name: '插件中心', description: '控制当前发行版的 Cordis 组件', required: true, component: definePlugin({ inject: ['mas.ui', 'mas.plugins'], want: {
    // The settings plugin is updated on its own. One without plugin pages leaves the settings in the plugin's details.
    'mas.settings': scope => (scope.get('mas.settings') as Partial<SettingsService>).plugins?.(scope, () => (scope.get('mas.plugins') as PluginManager).settings()),
  }, apply(ctx) {
    const manager = ctx.get('mas.plugins') as PluginManager
    ui(ctx).secretSource(ctx, 'plugins.secret', { reveal(input, actor) {
      const { path } = input
      if (!Array.isArray(path) || path.length > 40 || path.some(key => typeof key !== 'string' && !Number.isInteger(key))) throw new Error('配置项无效')
      return manager.reveal(text(input, 'id', '插件 ID'), path, actor.level)
    } })
    ui(ctx).scope(ctx, { id: 'plugins', title: '插件管理', icon: 'plugins', description: '启停插件，查看权限与依赖，更新 Runtime 和插件', components: [
      { type: 'plugin-manager', title: '插件管理' },
    ] }, {
      'plugins.list': () => {
        const locations = manager.settingsLocations()
        return manager.list().map(plugin => ({ ...plugin, settingsHref: locations.get(plugin.id as string) }))
      },
      'plugins.detail': (input, actor) => manager.detail(text(input, 'id', '插件 ID'), actor?.level),
      ...(manager.loadOptions && { 'plugins.load-options': () => manager.loadOptions!() }),
      ...(manager.workspaceOptions && { 'plugins.workspace-options': manager.workspaceOptions }),
      'plugins.groups': () => manager.groups(),
      'plugins.externalOptions': () => manager.list().filter(plugin => plugin.canUninstall === true)
        .map(plugin => ({ value: plugin.id, label: `${plugin.packageName} · ${plugin.label ?? plugin.name}` })),
    }, {
      'plugins.toggle': input => manager.toggle(text(input, 'id', '插件 ID'), typeof input.enabled === 'boolean' ? input.enabled : undefined),
      'plugins.save': (input, actor) => manager.save(text(input, 'id', '插件 ID'), input.config,
        input.profileId === undefined ? undefined : text(input, 'profileId', '配置 ID'), actor?.level),
      'plugins.inspect': input => manager.inspect(text(input, 'id', '插件 ID')),
      'plugins.load': input => {
        const kind = input.kind
        if (kind !== 'installed' && kind !== 'workspace' && kind !== 'development') throw new Error('插件来源无效')
        if (kind !== 'installed' && input.trusted !== true) throw new Error('请确认信任此插件')
        if (!manager.load) throw new Error('当前宿主未提供插件加载操作')
        return manager.load(kind, text(input, 'id', '插件 ID'))
      },
      'plugins.group-create': input => manager.createGroup(text(input, 'name', '分组名称')),
      'plugins.group-move': input => manager.moveGroup(text(input, 'id', '插件 ID'),
        input.group == null ? input.group : text(input, 'group', '分组名称')),
      'plugins.rename': input => manager.rename(text(input, 'id', '插件 ID'), text(input, 'name', '显示名称', false)),
      'plugins.reload': input => manager.reload(text(input, 'id', '插件 ID')),
      'plugins.profile-clone': input => manager.cloneProfile(text(input, 'id', '插件 ID'), text(input, 'name', '配置名称')),
      'plugins.profile-rename': input => manager.renameProfile(text(input, 'id', '插件 ID'), text(input, 'profileId', '配置 ID'), text(input, 'name', '配置名称')),
      'plugins.profile-remove': input => manager.removeProfile(text(input, 'id', '插件 ID'), text(input, 'profileId', '配置 ID')),
      'plugins.profile-switch': input => manager.switchProfile(text(input, 'id', '插件 ID'), text(input, 'profileId', '配置 ID')),
      'plugins.install': input => {
        if (input.trusted !== true) throw new Error('请确认信任此插件')
        return manager.install(text(input, 'name', '名称'), text(input, 'source', '模块路径'))
      },
      'plugins.workspace-register': input => {
        if (input.trusted !== true) throw new Error('请确认信任此插件')
        if (!manager.installWorkspace) throw new Error('当前宿主未启用插件工作区')
        return manager.installWorkspace(text(input, 'folder', '插件目录'))
      },
      'plugins.uninstall': input => manager.uninstall(text(input, 'id', '插件 ID')),
    }, {
      // Other pages embed the settings of their plugin.
      shared: ['plugins.detail', 'plugins.save'],
      // Pages of a plugin can show its settings to level 3 when it opened some of them (Schema.level).
      queries: { 'plugins.detail': input => typeof input.id === 'string' ? Math.min(manager.configLevel(input.id), 4) as AccessLevel : undefined },
      actions: {
        'plugins.save': input => typeof input.id !== 'string' ? undefined
          : manager.ownerOnly(input.id) ? { level: 5, interactive: true } : manager.configLevel(input.id),
        'plugins.toggle': input => typeof input.id !== 'string' ? undefined
          : manager.ownerOnly(input.id) ? { level: 5, interactive: true } : 4,
      },
      operations: {
        'plugins.list': { name: '列出插件', description: '插件的 ID、版本和运行状态。' },
        'plugins.detail': { name: '读取插件详情', description: '插件的配置、配置说明和状态。密码字段不返回。', params: textParams({ id: '插件 ID' }), listedFrom: 3 },
        'plugins.toggle': { name: '启停插件', description: '停用后它提供的页面和操作立即消失。停用 MCP 插件会断开自己。', params: Schema.object({ id: Schema.string().required().description('插件 ID'), enabled: Schema.boolean().description('启用') }) },
        'plugins.save': { name: '保存插件配置', description: '整份覆盖插件配置并重新加载它。先用「读取插件详情」取得 config，修改后整份交回。', listedFrom: 3,
          params: Schema.object({ id: Schema.string().required().description('插件 ID'), config: Schema.any().required().description('插件配置'), profileId: Schema.string().description('配置方案 ID') }) },
        'plugins.reload': { name: '重新加载插件', params: textParams({ id: '插件 ID' }), effect: 'host' },
        'plugins.load-options': { name: '列出可加载的插件' },
        'plugins.load': { name: '加载插件', description: '在宿主进程里运行插件代码。代码不受隔离，能访问这个 Windows 账号的全部文件。只加载来源可信的插件。', effect: 'host',
          params: Schema.object({ kind: Schema.union(['installed', 'workspace', 'development']).required().description('来源'), id: Schema.string().required().description('插件 ID'), trusted: Schema.boolean().description('确认信任此插件') }) },
        'plugins.inspect': { name: '检查插件', params: textParams({ id: '插件 ID' }), effect: 'read' },
        'plugins.install': { name: '安装本地插件', description: '从主机上的模块路径安装插件并运行它的代码。只安装来源可信的插件。', effect: 'host',
          params: Schema.object({ name: Schema.string().required().description('名称'), source: Schema.string().required().description('模块路径'), trusted: Schema.boolean().required().description('确认信任此插件') }) },
        'plugins.workspace-register': { name: '登记插件工作区', description: '登记主机上的插件源码目录并运行它的代码。', effect: 'host',
          params: Schema.object({ folder: Schema.string().required().description('插件目录'), trusted: Schema.boolean().required().description('确认信任此插件') }) },
        'plugins.uninstall': { name: '卸载插件', description: '移除插件和它的程序文件。', params: textParams({ id: '插件 ID' }), effect: 'destructive' },
        'plugins.rename': { name: '修改插件显示名称', params: textParams({ id: '插件 ID' }, { name: '显示名称，留空恢复默认' }) },
        'plugins.group-create': { name: '新建插件分组', params: textParams({ name: '分组名称' }) },
        'plugins.group-move': { name: '移动插件到分组', params: textParams({ id: '插件 ID' }, { group: '分组名称' }) },
        'plugins.profile-clone': { name: '复制配置方案', params: textParams({ id: '插件 ID', name: '方案名称' }) },
        'plugins.profile-rename': { name: '重命名配置方案', params: textParams({ id: '插件 ID', profileId: '方案 ID', name: '方案名称' }) },
        'plugins.profile-switch': { name: '切换配置方案', description: '按选定的方案重新加载插件。', params: textParams({ id: '插件 ID', profileId: '方案 ID' }) },
        'plugins.profile-remove': { name: '删除配置方案', params: textParams({ id: '插件 ID', profileId: '方案 ID' }), effect: 'destructive' },
      },
    })
  } }) }
}
