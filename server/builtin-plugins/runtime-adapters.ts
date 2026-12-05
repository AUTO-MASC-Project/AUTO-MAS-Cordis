import { createHash } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { adapterFeature, runtimeAdapters } from '../adapters.ts'
import type { Feature, FeatureRuntime } from '../features.ts'

export default function createFeature(runtime: FeatureRuntime, id: string): Feature {
  const adapter = runtimeAdapters.find(adapter => adapter.id === id)
  if (!adapter) throw new Error(`Unknown runtime adapter: ${id}`)
  return adapterFeature({ ...adapter, async run(script, options) {
    if (script.cwd) return adapter.run(script, options)
    const files = runtime.files.forPlugin(id)
    const cwd = script.accountId ? await files.account(script.id, script.accountId)
      : await files.data('scripts', createHash('sha256').update(script.id).digest('hex'))
    // Existing relative executable paths were resolved from the Runtime launch directory.
    const command = script.command && !isAbsolute(script.command) && /[/\\]/u.test(script.command)
      ? resolve(script.command) : script.command
    return adapter.run({ ...script, cwd, command }, options)
  } })
}
