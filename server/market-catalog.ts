import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const pagesCatalog = 'https://auto-mas-project.github.io/AUTO-MAS-Corids-Plugin-Center/index.json'
export const catalogByteLimit = 16 * 1024 * 1024

function officialUrl(value?: string) {
  const url = value && URL.parse(value)
  if (!url || url.username || url.password || url.hash) return
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol === 'https:' || local) return url
}

/** The data center exposes a stable file URL; temporary content URLs are resolved on each refresh. */
export function marketCatalogSources(endpoint: string) {
  if (endpoint !== 'auto') return /(?:\.json|\/download(?:\/content)?)\/?$/u.test(new URL(endpoint).pathname) ? [endpoint] : []
  const pages = officialUrl(process.env.MASC_MARKET_PAGES_URL)?.href ?? pagesCatalog
  const center = officialUrl(process.env.MASC_MARKET_DATA_CENTER_URL)
  if (!center) return [pages]
  const path = center.pathname.replace(/\/+$/u, '')
  center.pathname = path.endsWith('/download') ? path : path + '/download'
  return [...new Set([center.href, pages])]
}

export function createCatalogCache<T>(sources: string[], directory: string, timeout: number, signal: AbortSignal,
  fetchBytes: (url: URL, timeout: number, lastCatalog: () => Promise<T | undefined>) => Promise<Buffer>, parse: (bytes: Buffer) => T) {
  type Snapshot = { catalog: T; endpoint: string; time: number }
  let previous: Snapshot | undefined
  let refreshAt = 0
  let pending: Promise<Snapshot> | undefined
  const snapshotPath = (source: string) => join(directory, createHash('sha256').update(source).digest('hex') + '.json')

  async function save(endpoint: string, bytes: Buffer) {
    const path = snapshotPath(endpoint)
    const temporary = path + '.' + randomUUID()
    await mkdir(directory, { recursive: true })
    try {
      await writeFile(temporary, bytes)
      await rename(temporary, path)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  async function restore(endpoint: string): Promise<Snapshot | undefined> {
    const path = snapshotPath(endpoint)
    try {
      const file = await stat(path)
      if (file.size <= catalogByteLimit) return { catalog: parse(await readFile(path)), endpoint, time: file.mtimeMs }
    } catch { /* Discard missing, obsolete or incomplete snapshots. */ }
  }

  async function refresh() {
    const deadline = Date.now() + timeout
    let failure: unknown
    for (const [index, endpoint] of sources.entries()) {
      signal.throwIfAborted()
      // Reserve time for Pages and avoid making a broken preferred source delay every fallback.
      const remaining = Math.max(1, deadline - Date.now())
      const budget = index + 1 < sources.length ? Math.min(4000, Math.ceil(remaining / 2)) : remaining
      try {
        const lastCatalog = async () => previous?.endpoint === endpoint ? previous.catalog : (await restore(endpoint))?.catalog
        const bytes = await fetchBytes(new URL(endpoint), budget, lastCatalog)
        signal.throwIfAborted()
        const catalog = parse(bytes)
        await save(endpoint, bytes).catch(() => undefined)
        return { catalog, endpoint, time: Date.now() }
      } catch (error) { failure = error }
    }
    signal.throwIfAborted()
    const snapshots = [previous, ...await Promise.all(sources.map(restore))]
      .filter((item): item is Snapshot => !!item).sort((a, b) => b.time - a.time)
    if (snapshots[0]) return snapshots[0]
    throw failure
  }

  return {
    get endpoint() { return previous?.endpoint ?? sources[0] },
    async read() {
      if (previous && Date.now() < refreshAt) return previous.catalog
      pending ??= refresh().then(snapshot => {
        previous = snapshot
        refreshAt = Date.now() + 60_000
        return snapshot
      }).finally(() => { pending = undefined })
      return (await pending).catalog
    },
  }
}
