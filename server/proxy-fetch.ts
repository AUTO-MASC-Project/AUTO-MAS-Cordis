import http from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'

/** A `fetch` subset that routes requests through an HTTP(S) proxy with Node's built-in proxy agent. */
export function proxyFetch(proxy: string) {
  const proxyEnv = { HTTP_PROXY: proxy, HTTPS_PROXY: proxy }
  const agents = { 'http:': new http.Agent({ keepAlive: true, proxyEnv }), 'https:': new https.Agent({ keepAlive: true, proxyEnv }) }
  const request = ((input: string | URL | Request, init: RequestInit = {}) => new Promise<Response>((done, fail) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return fail(new TypeError('不支持的协议'))
    const headers = Object.fromEntries(new Headers(init.headers).entries())
    const client = url.protocol === 'https:' ? https : http
    const outgoing = client.request(url, { agent: agents[url.protocol], headers, method: 'GET', signal: init.signal ?? undefined }, response => {
      const status = response.statusCode ?? 502
      if (status >= 300 && status < 400 && init.redirect === 'error') {
        response.resume()
        return fail(new TypeError('不允许重定向'))
      }
      const responseHeaders = new Headers()
      for (const [key, value] of Object.entries(response.headers)) {
        if (value !== undefined) responseHeaders.set(key, Array.isArray(value) ? value.join(', ') : value)
      }
      const empty = [204, 205, 304].includes(status)
      if (empty) response.resume()
      done(new Response(empty ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>, { status: Math.max(200, status), headers: responseHeaders }))
    })
    outgoing.once('error', fail)
    outgoing.end()
  })) as typeof fetch
  return { request, close() { for (const agent of Object.values(agents)) agent.destroy() } }
}
