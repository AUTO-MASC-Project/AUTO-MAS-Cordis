import { reactive } from 'vue'

const previewKey = 'masc.preview'

function savedPreview() {
  const url = new URL(window.location.href)
  const requested = url.searchParams.get('preview')
  try {
    if (requested) {
      window.sessionStorage.setItem(previewKey, requested)
      url.searchParams.delete('preview')
      window.history.replaceState(window.history.state, '', url.href)
      return requested
    }
    return window.sessionStorage.getItem(previewKey) ?? undefined
  } catch {
    // Browsers can disable storage for a session; the preview then ends with the next page load.
    return requested ?? undefined
  }
}

/** Who the console is shown to (docs/contracts/access.md): the signed-in account, or the account being previewed. */
export const session = reactive<{ level: number; preview?: string }>({
  /** Hosts without accounts have a single operator who may do everything. */
  level: 5,
  /** ID of the previewed account, sent with every request of this tab. */
  preview: savedPreview(),
})

export function endPreview() {
  session.preview = undefined
  try {
    window.sessionStorage.removeItem(previewKey)
  } catch { /* Nothing was saved. */ }
}
