import { readdir } from 'node:fs/promises'
import { extname } from 'node:path'
import type { Field, FieldOption } from './fields.ts'
import type { OptionContext, OptionSourceSpec } from './option-sources.ts'

/** A select field whose options come from `source`, queried by `scope`: the install path field, the script program or the script ID. */
export function profileOption(key: string, label: string, source: string, scope: 'command' | 'installationId' | 'scriptId', required = false): Field {
  return { key, label, kind: 'select', source, sourceBy: scope, required }
}

/**
 * A profile option source (docs/contracts/options.md §2.3): lists `profilesIn(directory)`, keyed and watched by that
 * folder. The field does not apply while `directory` returns null.
 */
export function profileSource(directory: (context: OptionContext) => Promise<string | null> | string | null,
  extensions?: string[], spec: Partial<OptionSourceSpec> = {}): OptionSourceSpec {
  return {
    ...spec,
    cache: spec.cache === false ? false : {
      key: async context => JSON.stringify([await directory(context), extensions ?? null]),
      watch: async context => {
        const folder = await directory(context)
        return folder ? [folder] : []
      },
      ...spec.cache,
    },
    async resolve(context) {
      const folder = await directory(context)
      return folder ? profilesIn(folder, extensions) : null
    },
  }
}

/** Unique, valid configuration file names in a directory, without their extension. */
export async function profilesIn(directory: string, extensions = ['.json']): Promise<FieldOption[]> {
  const profiles = new Map<string, number>()
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const entry of entries) {
    const ext = extname(entry.name)
    if (!entry.isFile() || !extensions.includes(ext)) continue
    const name = entry.name.slice(0, -ext.length)
    if (!name.trim() || name !== name.trim() || name.startsWith('-') || name.endsWith('.') || /[\u0000-\u001f/\\:*?"<>|]/u.test(name)) continue
    profiles.set(name, (profiles.get(name) ?? 0) + 1)
  }
  return [...profiles].filter(([, count]) => count === 1).sort(([a], [b]) => a.localeCompare(b))
    .map(([name]) => ({ value: name, label: name }))
}
