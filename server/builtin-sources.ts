const adapters = 'AUTO-MAS-Cordis-Adapters'
const devices = 'AUTO-MAS-Cordis-Devices'
const notifications = 'AUTO-MAS-Cordis-Notifications'
const consolePlugins = 'AUTO-MAS-Cordis-Console'
const storageDrivers = 'AUTO-MAS-Cordis-Storage'
const workflows = 'AUTO-MAS-Cordis-Workflows'
const community = 'AUTO-MAS-Cordis-Community'
const mcp = 'AUTO-MAS-Cordis-MCP'
const host = 'AUTO-MAS-Cordis'

// Keep startup order stable across source checkouts, slim releases and compatibility bundles.
const pluginRepositories: Record<string, string> = {
  storage: host, 'storage-mysql': storageDrivers, 'storage-postgres': storageDrivers, 'storage-mongodb': storageDrivers,
  network: host, webui: host, logger: consolePlugins, hosting: host,
  environment: host, mirrorchyan: host, 'emulator-mumu': devices, 'emulator-ldplayer': devices, 'emulator-modavd': devices,
  execution: host, general: host, maafw: adapters,
  maa: adapters, baah: adapters, bettergi: adapters, zenless: adapters,
  okww: adapters, oknte: adapters, whimbox: adapters, m9a: adapters,
  mss: adapters, hsr: adapters, maaend: adapters, src: adapters,
  'node-module': workflows, 'maafw-projects': adapters, devices,
  settings: consolePlugins, appearance: consolePlugins, 'theme-suzuran': consolePlugins, notifications,
  'notification-center': host, 'notification-windows': notifications, 'notification-smtp': notifications, 'notification-satori': notifications,
  'notification-qqbot': notifications, 'notification-serverchan': notifications, 'notification-cmcc': notifications, 'obs-replay': devices,
  'virtual-display': devices, mcp, home: consolePlugins, scripts: host,
  plans: host, desktop: host, 'desktop-session': devices, scheduler: host,
  workflow: host, history: host, plugins: host, market: consolePlugins,
  community, updates: host, 'data-management': host, auth: host,
  hmr: host,
}

export const officialPluginIds = Object.keys(pluginRepositories)
export const externalPluginRepositories: Record<string, string> = Object.fromEntries(
  Object.entries(pluginRepositories).filter(([, repository]) => repository !== host),
)

export const builtinSources: Record<string, string> = {
  storage: './builtin-plugins/storage.ts',
  network: './builtin-plugins/network.ts',
  webui: './builtin-plugins/webui.ts',
  hosting: './builtin-plugins/hosting.ts',
  environment: './builtin-plugins/environment.ts',
  mirrorchyan: './builtin-plugins/mirrorchyan.ts',
  execution: './builtin-plugins/execution.ts',
  general: './builtin-plugins/runtime-adapters.ts',
  'notification-center': './builtin-plugins/notification-center.ts',
  scripts: './builtin-plugins/scripts.ts',
  plans: './builtin-plugins/plans.ts',
  desktop: './builtin-plugins/desktop.ts',
  scheduler: './builtin-plugins/scheduler.ts',
  workflow: './builtin-plugins/workflow.ts',
  history: './builtin-plugins/history.ts',
  plugins: './builtin-plugins/plugins.ts',
  updates: './builtin-plugins/updates.ts',
  'data-management': './builtin-plugins/data-management.ts',
  auth: './builtin-plugins/auth.ts',
}

const specialtyAdapters = new Set(['maa', 'baah', 'bettergi', 'zenless', 'okww', 'oknte', 'whimbox', 'm9a', 'mss', 'hsr', 'maaend', 'src'])
const generalAdapters = new Set(['general', 'maafw', 'node-module'])
const corePlugins = new Set(['storage', 'network', 'webui', 'logger', 'execution', 'plugins', 'settings', 'appearance', 'auth', 'hosting', 'environment', 'mirrorchyan'])
const workspacePlugins = new Set(['home', 'scripts', 'plans', 'scheduler', 'workflow', 'history'])

export function builtinPluginGroup(id: string) {
  if (id === 'notifications' || id.startsWith('notification-')) return 'notification'
  if (id.startsWith('storage-')) return 'storage'
  if (specialtyAdapters.has(id)) return 'adapter'
  if (corePlugins.has(id)) return 'core'
  if (workspacePlugins.has(id)) return 'workspace'
  if (id.startsWith('theme-')) return 'theme'
}

export const defaultPluginIds = new Set([
  'storage', 'network', 'webui', 'logger', 'hosting', 'environment', 'mirrorchyan', 'execution', 'general', 'devices',
  'settings', 'appearance', 'home', 'scripts', 'plans', 'scheduler', 'workflow', 'history', 'plugins', 'market',
  'data-management', 'auth', 'notification-center', 'hmr', 'updates',
])

const officialScope = '@auto-mas/'
const legacyScope = '@auto-masc/'
export const pluginPackagePrefix = 'auto-mas-plugin-'

function builtinPackageSlug(id: string) {
  if (id === 'notifications') return 'notification-webhook'
  return specialtyAdapters.has(id) || generalAdapters.has(id) ? `adapter-${id}` : id
}

export function builtinPackageName(id: string) {
  return officialScope + pluginPackagePrefix + builtinPackageSlug(id)
}

export function builtinPackageNames(id: string) {
  const slug = builtinPackageSlug(id)
  const names = [builtinPackageName(id), officialScope + slug, legacyScope + slug]
  if (id === 'notifications') names.push(`${legacyScope}notifications`)
  return names
}

const builtinIdsByPackageName = new Map(officialPluginIds.flatMap(id =>
  builtinPackageNames(id).map(name => [name, id] as const)))

export function canonicalBuiltinPackageName(name: string) {
  const id = builtinPluginId(name)
  return id ? builtinPackageName(id) : name
}

export function shortBuiltinPackageName(name: string) {
  const id = builtinPluginId(name)
  return id ? builtinPackageSlug(id) : name.startsWith(officialScope) ? name.slice(officialScope.length) : name
}

export function builtinPluginId(name: string) {
  return builtinIdsByPackageName.get(name)
}
