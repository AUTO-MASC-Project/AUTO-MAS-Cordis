import type { Page } from './api'

export function internalUrl(href: string) {
  try {
    const url = new URL(href, window.location.href)
    if (url.origin === window.location.origin && ['http:', 'https:'].includes(url.protocol)) return url
  } catch {
    return undefined
  }
}

export function internalHref(href: string) {
  const url = internalUrl(href)
  if (url) return `${url.pathname}${url.search}${url.hash}`
}

export function pageHref(page: Page) {
  return (page.path && internalHref(page.path)) || (page.id === 'dashboard' ? '/' : `/${encodeURIComponent(page.id)}`)
}

export function expandHref(href: string, values: Record<string, unknown>) {
  let missing = false
  const expanded = href.replace(/\{([\w-]+)\}/g, (_, key: string) => {
    const value = Object.hasOwn(values, key) ? values[key] : undefined
    if (typeof value === 'string' || typeof value === 'number') return encodeURIComponent(value)
    missing = true
    return ''
  })
  return missing ? undefined : internalHref(expanded)
}

// Pages with unsaved changes register a guard; the console asks it before leaving the page in any way it controls.
const leaveGuards = new Set<() => boolean>()

/** Registers a guard that returns false to stay on the page. Returns the function that removes it. */
export function registerLeaveGuard(guard: () => boolean) {
  leaveGuards.add(guard)
  return () => { leaveGuards.delete(guard) }
}

/** Whether every registered guard lets the user leave the current page. */
export function mayLeavePage() {
  for (const guard of leaveGuards) if (!guard()) return false
  return true
}
