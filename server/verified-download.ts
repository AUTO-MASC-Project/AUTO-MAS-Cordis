import { createHash } from 'node:crypto'
import { open, rm } from 'node:fs/promises'
import { join } from 'node:path'

export type VerifiedDownload = {
  url: string
  directory: string
  name: string
  /** Expected SHA-256 in hex. Downloads without one rely on HTTPS only. */
  sha256?: string
  /** Exact size when known. */
  size?: number
  maxBytes: number
  load?: typeof fetch
  signal: AbortSignal
  /** Host names every hop must belong to. Any HTTPS host when omitted. */
  hosts?: ReadonlySet<string>
  headers?: Record<string, string>
  onBytes?(current: number, total?: number): void
}

/** Accepts only HTTPS addresses without credentials, optionally on the listed hosts. */
export function secureHttps(raw: string, hosts?: ReadonlySet<string>) {
  let url: URL
  try { url = new URL(raw) } catch { throw new Error('下载地址无效') }
  if (url.protocol !== 'https:' || url.username || url.password || hosts && !hosts.has(url.hostname)) throw new Error('下载地址不在认可范围内')
  return url
}

/**
 * Streams a download over one connection with manual redirects into `directory/name`, enforcing the size and SHA-256.
 * A failed download leaves no file.
 */
export async function downloadVerified(options: VerifiedDownload) {
  if (!/^[\w][\w.-]{0,100}$/u.test(options.name)) throw new Error('下载文件名无效')
  const load = options.load ?? fetch
  const target = join(options.directory, options.name)
  const limit = options.size ?? options.maxBytes
  try {
    let url = secureHttps(options.url, options.hosts)
    let response: Response | undefined
    for (let hop = 0; hop <= 5; hop++) {
      response = await load(url, { redirect: 'manual', signal: options.signal, headers: options.headers })
      const location = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get('location') : null
      if (!location) break
      await response.body?.cancel()
      url = secureHttps(new URL(location, url).href, options.hosts)
      response = undefined
    }
    if (!response) throw new Error('下载地址重定向次数过多')
    if (!response.ok || !response.body) throw new Error(`下载失败（HTTP ${response.status}）`)
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > limit) throw new Error('更新包大小超出限制或与声明不一致')
    const file = await open(target, 'wx')
    const hash = createHash('sha256')
    const reader = response.body.getReader()
    let received = 0
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        received += chunk.value.byteLength
        if (received > limit) throw new Error('更新包大小超出限制或与声明不一致')
        hash.update(chunk.value)
        await file.write(chunk.value)
        options.onBytes?.(received, options.size ?? (Number.isFinite(declared) && declared > 0 ? declared : undefined))
      }
    } finally {
      await reader.cancel().catch(() => {})
      await file.close()
    }
    if (options.size !== undefined && received !== options.size) throw new Error('更新包大小与声明不一致')
    if (options.sha256 && hash.digest('hex') !== options.sha256.toLowerCase()) throw new Error('更新包 SHA-256 校验失败')
    return target
  } catch (error) {
    await rm(target, { force: true }).catch(() => {})
    throw error
  }
}
