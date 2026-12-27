import { text, ui } from '../features.ts'
import type { PluginLoadKind } from '../plugin-workspace.ts'
import type { Row } from '../database.ts'
import type { Feature } from '../features.ts'
import type { AccessLevel } from '../access-policy.ts'

type PluginManager = {
  list(): Row[]; toggle(id: string, enabled?: boolean): Promise<unknown>;
  /** Plugins that decide who owns the host, such as the login. */
  ownerOnly(id: string): boolean;
  /** The lowest level that sees anything of a plugin's settings. */
  configLevel(id: string): AccessLevel;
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
  return { id: 'plugins', name: '插件中心', description: '控制当前发行版的 Cordis 组件', required: true, component: { inject: ['mas.ui', 'mas.plugins'], apply(ctx) {
    const manager = ctx.get('mas.plugins') as PluginManager
    ui(ctx).secretSource(ctx, 'plugins.secret', { reveal(input, actor) {
      const { path } = input
      if (!Array.isArray(path) || path.length > 40 || path.some(key => typeof key !== 'string' && !Number.isInteger(key))) throw new Error('配置项无效')
      return manager.reveal(text(input, 'id', '插件 ID'), path, actor.level)
    } })
    ui(ctx).scope(ctx, { id: 'plugins', title: '插件配置', icon: 'plugins', description: '按分组管理插件、运行状态与配置', components: [
      { type: 'plugin-manager', title: '插件配置' },
    ] }, {
      'plugins.list': () => manager.list(),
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
    })
  } } }
}
