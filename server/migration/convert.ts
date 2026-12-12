import type { AdapterSpec } from '../adapters.ts'
import type { Input } from '../ui.ts'
import type { MigrationPreview } from './index.ts'
import { record, type LegacyRecord } from './source.ts'

type Catalog = { list(): AdapterSpec[]; get(id: string): AdapterSpec | undefined }
type Saver = { save(input: Input): Promise<unknown>; saveAccount(input: Input): unknown }
export type LegacyDraft = { adapter?: string; values: Input }

function converted(spec: AdapterSpec, legacy: LegacyRecord, scope: 'script' | 'account'): Input | undefined {
  if (!spec.fromLegacy || typeof legacy.type !== 'string' || !legacy.config || typeof legacy.config !== 'object') return undefined
  try {
    const values = spec.fromLegacy({ type: legacy.type, config: legacy.config as Input }, scope)
    return values && typeof values === 'object' && Object.keys(values).length ? values : undefined
  } catch { return undefined }
}

/**
 * Converts each imported AUTO-MAS script and account once, while the raw configuration is still in memory.
 * The result is stored as `legacy.draft`. The raw configuration is dropped before the rows are written.
 */
export function convertLegacyConfigs(preview: MigrationPreview, adapters: Catalog | undefined) {
  if (!adapters) return
  const scriptAdapters = new Map<unknown, string>()
  for (const script of preview.scripts) {
    const legacy = record(script.legacy)
    const own = script.adapter !== 'legacy' ? adapters.get(String(script.adapter)) : undefined
    const spec = own ?? adapters.list().find(candidate => converted(candidate, legacy, 'script'))
    if (!spec) continue
    scriptAdapters.set(script.id, spec.id)
    const values = converted(spec, legacy, 'script')
    if (values) script.legacy = { ...legacy, draft: { adapter: spec.id, values } satisfies LegacyDraft }
  }
  for (const account of preview.accounts) {
    const spec = adapters.get(scriptAdapters.get(account.scriptId) ?? '')
    const legacy = record(account.legacy)
    const values = spec && converted(spec, legacy, 'account')
    if (values) account.legacy = { ...legacy, draft: { values } satisfies LegacyDraft }
  }
}

export function legacyDraft(row: unknown): LegacyDraft | undefined {
  const draft = record(record(record(row).legacy).draft)
  const values = draft.values
  if (!values || typeof values !== 'object' || Array.isArray(values)) return undefined
  return { ...(typeof draft.adapter === 'string' ? { adapter: draft.adapter } : {}), values: values as Input }
}

/**
 * Saves converted drafts through the normal editors so each adapter validates them. A row that fails validation,
 * for example because its program is missing on this host, keeps its draft as the starting values of its editor.
 */
export async function applyLegacyDrafts(preview: MigrationPreview, scripts: Saver) {
  const ready = new Set<unknown>()
  let converted = 0
  for (const script of preview.scripts) {
    const draft = legacyDraft(script)
    if (!draft?.adapter) continue
    try {
      await scripts.save({ ...draft.values, id: script.id, name: script.name, adapter: draft.adapter, enabled: false })
      ready.add(script.id)
      converted++
    } catch { /* The editor offers the draft. */ }
  }
  for (const account of preview.accounts) {
    const draft = legacyDraft(account)
    if (!draft || !ready.has(account.scriptId)) continue
    try {
      await scripts.saveAccount({ ...draft.values, id: account.id, scriptId: account.scriptId, name: account.name, enabled: false })
      converted++
    } catch { /* The editor offers the draft. */ }
  }
  return converted
}
