import type { EncryptedCredential } from './community/vault.ts'
import type { DatabaseMirror, DatabaseTransaction, MasDatabase } from './database.ts'
import type { SchemaNode } from './schema.ts'

const pluginDisplay = 'plugin-display'
const pluginGroups = 'plugin-groups'
const pluginProfiles = 'plugin-config-profiles'

type Display = { id: string; label?: string; group?: string | null }
export type StoredPluginProfile = { id: string; name: string; secret?: EncryptedCredential }
export type StoredPluginProfiles = { id: string; active: string; items: StoredPluginProfile[] }
export type ExternalPluginVersion = { name: string; source: string }
/** A plugin registered from a local module, the workspace or the market. */
export type ExternalPlugin = ExternalPluginVersion & { id: string; enabled: boolean; pending?: ExternalPluginVersion; previous?: ExternalPluginVersion }

declare module './database.ts' {
  interface MasTables {
    /** Saved enabled state by plugin id (`hmr:dev` and `hmr:start` for the reloader). */
    plugins: { id: string; enabled?: boolean }
    /** The active configuration of a plugin, encrypted with the local key. */
    'plugin-config': { id: string; secret?: EncryptedCredential }
    /** Configuration schema of an external plugin, kept for the console while the plugin is not loaded. */
    'plugin-schema': { id: string; schema: SchemaNode }
    'plugin-services': { id: string; provides: string[]; dependsOn: string[] }
    'external-plugins': ExternalPlugin
    'plugin-display': Display
    'plugin-groups': { id: string }
    'plugin-config-profiles': StoredPluginProfiles
  }
}

/** Display preferences of the plugin list, kept in memory for synchronous reads. */
export type PluginDisplayMirrors = { display: DatabaseMirror<'plugin-display'>; groups: DatabaseMirror<'plugin-groups'> }

export async function mirrorPluginDisplay(database: MasDatabase): Promise<PluginDisplayMirrors & { dispose(): void }> {
  const display = await database.mirror(pluginDisplay)
  try {
    const groups = await database.mirror(pluginGroups)
    return { display, groups, dispose() { display.dispose(); groups.dispose() } }
  } catch (error) {
    display.dispose()
    throw error
  }
}

export function displayPreferences(mirrors: PluginDisplayMirrors, id: string, defaultGroup?: string) {
  const display = mirrors.display.get(id)
  return {
    label: display?.label,
    defaultGroup,
    group: display?.group === null ? undefined : display?.group ?? defaultGroup,
    groupOverridden: display?.group !== undefined,
  }
}

export async function saveDisplayPreferences(tx: DatabaseTransaction, id: string, updates: Partial<Pick<Display, 'label' | 'group'>>) {
  const display = { id, ...await tx.get(pluginDisplay, id), ...updates }
  if (display.label === undefined && display.group === undefined) await tx.remove(pluginDisplay, id)
  else await tx.put(pluginDisplay, display)
}

export function customPluginGroups(mirrors: PluginDisplayMirrors) {
  return mirrors.groups.list().map(group => group.id)
}

export async function addPluginGroup(tx: DatabaseTransaction, name: string) {
  await tx.put(pluginGroups, { id: name })
}

export async function readPluginProfiles(tx: Pick<DatabaseTransaction, 'get'>, id: string): Promise<StoredPluginProfiles> {
  return await tx.get(pluginProfiles, id) ?? { id, active: 'default', items: [{ id: 'default', name: '默认配置' }] }
}

export async function savePluginProfiles(tx: DatabaseTransaction, profiles: StoredPluginProfiles) {
  await tx.put(pluginProfiles, profiles)
}

export function publicPluginProfiles({ active, items }: StoredPluginProfiles) {
  return { active, items: items.map(({ id, name }) => ({ id, name })) }
}

export async function clearPluginPreferences(tx: DatabaseTransaction, id: string) {
  await tx.remove(pluginDisplay, id)
  await tx.remove(pluginProfiles, id)
}
