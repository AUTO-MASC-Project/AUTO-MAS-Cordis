/** Reads what a form source describes (docs/contracts/ui.md §2.6). Used by DeclaredForm.vue and DeclaredList.vue. */
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { errorMessage, query, type Field } from './api'

export type DeclaredProps = {
  field: Field
  modelValue: string
  /** The saved value of the field. */
  stored?: unknown
  /** Values of the field's sourceBy / sourceInputs. */
  inputs?: Record<string, unknown>
  scriptId?: string
  accountId?: string
  readonly: boolean
  /** Changes when the page was refreshed. */
  refresh?: number
}

export function useFormSource<T>(props: DeclaredProps, loaded: (data: T, manual: boolean) => void = () => {}) {
  const data = shallowRef<T>()
  const loading = ref(false)
  const error = ref('')
  const values = computed<Record<string, unknown>>(() => ({ ...props.inputs, ...props.scriptId ? { scriptId: props.scriptId } : {},
    ...props.accountId ? { accountId: props.accountId } : {} }))
  /** The field this one depends on has no value yet, so there is nothing to read. */
  const waiting = computed(() => props.field.sourceBy !== undefined && values.value[props.field.sourceBy] === undefined)
  let controller: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  async function load(manual = false) {
    clearTimeout(timer)
    controller?.abort()
    controller = undefined
    error.value = ''
    loading.value = false
    if (waiting.value) { data.value = undefined; return }
    const request = new AbortController()
    controller = request
    loading.value = true
    try {
      const result = await query(props.field.form!, values.value, request.signal) as T
      if (request.signal.aborted) return
      data.value = result
      loaded(result, manual)
    } catch (cause) {
      if (request.signal.aborted) return
      data.value = undefined
      error.value = errorMessage(cause)
    } finally {
      if (controller === request) { controller = undefined; loading.value = false }
    }
  }

  // What was read for other inputs no longer applies; typing in an input waits for a pause.
  watch(() => JSON.stringify([props.field.form, values.value]), () => {
    controller?.abort()
    data.value = undefined
    error.value = ''
    loading.value = !waiting.value
    clearTimeout(timer)
    timer = setTimeout(() => void load(), 200)
  })
  watch(() => props.refresh, () => void load())
  void load()
  onBeforeUnmount(() => { clearTimeout(timer); controller?.abort() })
  return { data, loading, error, waiting, values, load }
}
