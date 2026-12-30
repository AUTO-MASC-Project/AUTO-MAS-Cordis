import { computed, onScopeDispose, ref, shallowRef } from 'vue'
import { ApiError, errorMessage, query } from '../api'

export const runtimeName = '@auto-mas/runtime'
/** One package of the environment, as the plugin market reports it. */
export type VersionRow = {
  id: string; name: string; title: string; version?: string; status: string; description: string
  source: boolean; managed: boolean; pinned: boolean; canPin: boolean; canUninstall: boolean
  latest?: string; update?: string; updateError?: string
}
export type Changes = Record<string, string | null>
type Environment = { managed: boolean; version: string; pending?: boolean; previous?: boolean; failed?: string }
type Inventory = { environment: Environment; plugins: VersionRow[] }

/** Versions and updates come from the plugin market. Without it the page still manages the installed plugins. */
export function useVersions() {
  const rows = shallowRef<VersionRow[]>([])
  const environment = shallowRef<Environment>()
  const available = ref(true)
  const checking = ref(false)
  const error = ref('')
  let request: AbortController | undefined

  async function load(force = false) {
    request?.abort()
    const active = request = new AbortController()
    const read = async (input: object) => {
      const result = await query('market.dependencies', input, active.signal) as Inventory
      if (active.signal.aborted) return
      environment.value = result.environment
      // Known updates stay visible while the registry is asked again.
      const known = new Map(rows.value.map(row => [row.name, row]))
      rows.value = 'localOnly' in input ? result.plugins.map(row => {
        const prior = known.get(row.name)
        return prior?.version === row.version ? { ...row, latest: prior?.latest, update: row.pinned ? undefined : prior?.update } : row
      }) : result.plugins
    }
    checking.value = true
    error.value = ''
    try {
      // The installed versions must not wait for the registry.
      await read({ localOnly: true })
      available.value = true
      if (environment.value?.managed && !environment.value.pending) await read({ refresh: force })
    } catch (cause) {
      if (active.signal.aborted) return
      if (cause instanceof ApiError && [403, 404].includes(cause.status)) available.value = false
      else error.value = errorMessage(cause)
    } finally {
      if (request === active) checking.value = false
    }
  }
  onScopeDispose(() => request?.abort())

  return {
    rows, environment, available, checking, error, load,
    runtime: computed(() => rows.value.find(row => row.name === runtimeName)),
    byPlugin: computed(() => new Map(rows.value.map(row => [row.id, row]))),
    updates: computed(() => rows.value.filter(row => row.managed && !row.pinned && row.update)),
    unresolved: computed(() => rows.value.filter(row => row.updateError).length),
    /** Whether versions can be changed right now. */
    editable: computed(() => available.value && !!environment.value?.managed && !environment.value.pending),
  }
}
