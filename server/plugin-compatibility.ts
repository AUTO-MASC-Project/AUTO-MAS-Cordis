import { createRequire } from 'node:module'
import semver from 'semver'

const runtime = createRequire(import.meta.url)('../package.json') as { version: string }

export class PluginCompatibilityError extends Error {}

/** What a plugin version needs from the host and this host does not provide. */
export type PluginRequirement =
  | { kind: 'runtime'; required: string; current: string }
  | { kind: 'host-dependency'; name: string; required: string; current?: string }
  | { kind: 'abi'; required: string }

export const runtimeVersion = () => runtime.version

// SDK patch releases only add exports, so an exact SDK version accepts later patches.
export function hostDependencyRange(name: string, version: unknown) {
  return name === '@auto-mas/plugin-sdk' && typeof version === 'string' && semver.valid(version) ? `~${version}` : version
}

export function checkRuntimePeer(manifest: Record<string, unknown>) {
  const peers = manifest.peerDependencies
  if (!peers || typeof peers !== 'object' || !('@auto-mas/runtime' in peers)) return
  const range = peers['@auto-mas/runtime']
  if (typeof range !== 'string' || !range.trim() || !semver.validRange(range)) {
    throw new PluginCompatibilityError(`插件 ${manifest.name} 的 @auto-mas/runtime 版本范围无效：${String(range)}（当前 Runtime ${runtime.version}）`)
  }
  if (!semver.satisfies(runtime.version, range)) {
    throw new PluginCompatibilityError(`插件 ${manifest.name} 需要 Runtime ${range}，当前 Runtime 为 ${runtime.version}`)
  }
}

/**
 * Checks a package manifest against this Runtime before downloading it, with the
 * same rules the host applies when the version loads.
 */
export function unmetRequirements(manifest: Record<string, any>, installed: (name: string) => string | undefined): PluginRequirement[] {
  const unmet: PluginRequirement[] = []
  const range = manifest.peerDependencies?.['@auto-mas/runtime']
  if (typeof range === 'string' && semver.validRange(range) && !semver.satisfies(runtime.version, range)) {
    unmet.push({ kind: 'runtime', required: range, current: runtime.version })
  }
  const plugin = manifest.autoMas ?? manifest.autoMasc
  if (plugin && plugin.abi !== undefined && plugin.abi !== 1) unmet.push({ kind: 'abi', required: String(plugin.abi) })
  const optional: unknown[] = Array.isArray(plugin?.optionalHostDependencies) ? plugin.optionalHostDependencies : []
  for (const [name, version] of Object.entries(plugin?.hostDependencies ?? {})) {
    const current = installed(name)
    if (current === undefined && optional.includes(name)) continue
    const wanted = hostDependencyRange(name, version)
    if (typeof wanted !== 'string' || !semver.validRange(wanted) || !current || !semver.satisfies(current, wanted)) {
      unmet.push({ kind: 'host-dependency', name, required: String(version), ...(current && { current }) })
    }
  }
  return unmet
}
