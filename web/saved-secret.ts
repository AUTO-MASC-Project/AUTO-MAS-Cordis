import { ElMessage } from 'element-plus'
import { computed, onBeforeUnmount, ref, watch, type InjectionKey } from 'vue'
import { errorMessage, reveal } from './api'
import { session } from './session'

/** Where a saved secret can be read again: a secret source and the input that names the secret. */
export type SecretLocation = { source: string; input?: Record<string, unknown> }

/** Keys and list positions leading to a setting. */
export type SecretPath = readonly (string | number)[]
/** Provided by an editor of saved plugin settings: where the secret at a path can be read again. */
export const schemaSecrets: InjectionKey<(path: SecretPath) => SecretLocation | undefined> = Symbol('schema-secrets')

/**
 * Shows one saved secret on request (docs/contracts/credentials.md §2.5). The value stays in this component only and goes away
 * when hidden, when `location` changes and when the component is removed. It never becomes a form value.
 */
export function useSavedSecret(location: () => SecretLocation | undefined) {
  const shown = ref<string>()
  const loading = ref(false)
  const available = computed(() => session.level >= 4 && !session.preview && !!location())
  let request: AbortController | undefined

  function hide() {
    request?.abort()
    request = undefined
    loading.value = false
    shown.value = undefined
  }
  async function toggle() {
    const target = location()
    if (shown.value !== undefined || loading.value) return hide()
    if (!target) return
    const controller = request = new AbortController()
    loading.value = true
    try {
      const value = await reveal(target.source, target.input, controller.signal)
      if (!controller.signal.aborted) shown.value = value
    } catch (cause) {
      if (!controller.signal.aborted) ElMessage.error(errorMessage(cause))
    } finally {
      if (request === controller) loading.value = false
    }
  }

  watch([() => JSON.stringify(location()), () => session.preview], hide)
  onBeforeUnmount(hide)
  return { available, shown, loading, toggle, hide }
}
