import { parseDocument } from 'yaml'
import { builtinPackageName, builtinPluginId, officialPluginIds } from './builtin-sources.ts'
import { exactVersion, normalizeNpmRegistry, publicNpmRegistry, validTarballIntegrity, type describeMarketPackage } from './market.ts'

export type SetupLockEntry = { id: string; name: string; version: string; integrity?: string; presentation?: ReturnType<typeof describeMarketPackage> }
export type SetupProfileEntry = SetupLockEntry & { enabled?: boolean; config?: unknown; explicitVersion?: boolean }
export type SetupProfile = { registry: string; entries: SetupProfileEntry[] }

const profiles = new Set(officialPluginIds.filter(id => id !== 'setup'))
const rootOptions = new Set(['format', 'registry', 'plugins'])
const entryOptions = new Set(['id', 'name', 'version', 'integrity', 'disabled', 'config'])

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function isPlainConfig(value: unknown, depth = 0): boolean {
  if (depth > 32) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(item => isPlainConfig(item, depth + 1))
  const object = record(value)
  return !!object && Object.entries(object).every(([key, item]) => !['__proto__', 'constructor', 'prototype'].includes(key) && isPlainConfig(item, depth + 1))
}

export function parseSetupProfile(content: string, lock: readonly SetupLockEntry[], sourceOverride?: string): SetupProfile {
  if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > 256 * 1024) {
    throw new Error('请选择不超过 256 KiB 的 YAML 初始化清单')
  }
  let document: unknown
  try {
    const yaml = parseDocument(content, { schema: 'core', prettyErrors: false, uniqueKeys: true, logLevel: 'silent' })
    if (yaml.errors.length || yaml.warnings.length) throw new Error('invalid YAML')
    document = yaml.toJS({ maxAliasCount: 0 })
  } catch {
    throw new Error('初始化清单的 YAML 无效。请检查语法、重复字段和 YAML 别名。')
  }
  const root: Record<string, unknown> | undefined = Array.isArray(document) ? { plugins: document } : record(document)
  if (!root || Object.keys(root).some(key => !rootOptions.has(key)) ||
      (root.format !== undefined && root.format !== 1) || !Array.isArray(root.plugins) || !root.plugins.length || root.plugins.length > profiles.size) {
    throw new Error('初始化清单需要一个平铺的 plugins 列表，支持格式版本 1')
  }
  if (root.registry !== undefined && typeof root.registry !== 'string') throw new Error('npm 注册表必须是 HTTPS 地址')
  const registry = normalizeNpmRegistry(sourceOverride ?? (root.registry as string | undefined) ?? publicNpmRegistry)
  const pins = new Map(lock.map(entry => [entry.name, entry]))
  const seen = new Set<string>()
  const entries = root.plugins.map((item: unknown, index: number): SetupProfileEntry => {
    const data = record(item)
    const at = `插件清单第 ${index + 1} 项`
    if (!data || Object.keys(data).some(key => !entryOptions.has(key))) throw new Error(`${at}包含初始化不支持的 Cordis 字段`)
    const requested = typeof data.name === 'string' ? data.name.trim() : ''
    const isId = profiles.has(requested)
    const id = isId ? requested : builtinPluginId(requested)
    if (!id || !profiles.has(id)) throw new Error(`${at}必须指定已登记的官方插件`)
    // A versionless historical alias can follow today's canonical release lock.
    // An explicit version or digest still identifies that alias's original bytes.
    const name = isId || (!pins.has(requested) && data.version === undefined && data.integrity === undefined)
      ? builtinPackageName(id) : requested
    if (seen.has(id)) throw new Error(`${at}重复指定插件 ${builtinPackageName(id)}`)
    seen.add(id)
    if (data.id !== undefined && (typeof data.id !== 'string' || !data.id.trim() || data.id.length > 128)) {
      throw new Error(`${at}的 Cordis 条目标识无效`)
    }
    const pin = pins.get(name)
    const version = data.version ?? pin?.version
    if (!exactVersion(version)) throw new Error(`${at}需要完整的 npm 版本号`)
    if (data.integrity !== undefined && !validTarballIntegrity(data.integrity)) throw new Error(`${at}的 SHA-512 摘要无效`)
    const pinnedIntegrity = pin?.id === id && pin.version === version ? pin.integrity : undefined
    if (pinnedIntegrity && !validTarballIntegrity(pinnedIntegrity)) throw new Error(`${at}的发行版本锁无效`)
    if (pinnedIntegrity && data.integrity && pinnedIntegrity !== data.integrity) {
      throw new Error(`${at}的 SHA-512 摘要与当前发行版本锁不符`)
    }
    const integrity = pinnedIntegrity ?? (data.integrity as string | undefined)
    if (registry !== publicNpmRegistry && !integrity) throw new Error(`${at}使用镜像时需要随版本提供 SHA-512 摘要`)
    if (data.disabled !== undefined && typeof data.disabled !== 'boolean') throw new Error(`${at}的 disabled 必须是布尔值`)
    if (data.config !== undefined && !isPlainConfig(data.config)) throw new Error(`${at}的 config 含不支持的值或层级`)
    return { id, name, version, integrity, ...(data.version !== undefined && { explicitVersion: true }), presentation: pin?.presentation, enabled: data.disabled === undefined ? undefined : !data.disabled, config: data.config }
  })
  return { registry, entries }
}
