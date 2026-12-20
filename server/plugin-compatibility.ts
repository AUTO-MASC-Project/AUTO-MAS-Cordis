import { createRequire } from 'node:module'
import semver from 'semver'

const runtime = createRequire(import.meta.url)('../package.json') as { version: string }

export class PluginCompatibilityError extends Error {}

export const runtimeVersion = () => runtime.version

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
