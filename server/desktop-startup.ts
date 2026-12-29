import { createServer, type RequestListener } from 'node:http'
import type { StorageStatus } from './storage-bootstrap.ts'

const statusPath = '/api/ui/v1/desktop-startup'
const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>MASuzuran</title>
<style>
  :root { color-scheme: light dark }
  body { font: 16px system-ui,sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center }
  main { width: min(28rem, 85vw); line-height: 1.5 }
  progress { width: 100% }
  code { overflow-wrap: anywhere }
</style></head><body><main>
<h1>MASuzuran</h1><p id="status" role="status">正在初始化数据库</p>
<progress aria-label="启动进度"></progress><p><code id="confirmation"></code></p>
</main><script>
  const status = document.getElementById('status');
  const confirmation = document.getElementById('confirmation');
  async function poll() {
    try {
      const response = await fetch('${statusPath}', { cache: 'no-store' });
      if (response.status !== 503) return location.reload();
      const progress = await response.json();
      status.textContent = progress.message;
      confirmation.textContent = progress.confirmation ? 'confirmOverwrite: ' + progress.confirmation : '';
      if (progress.failed) {
        document.querySelector('progress').hidden = true;
        return;
      }
    } catch {}
    setTimeout(poll, 600);
  }
  poll();
</script></body></html>`

export function desktopStartup(token?: string) {
  let progress: StorageStatus | undefined
  let failed = false
  const pending: RequestListener = (request, response) => {
    response.setHeader('cache-control', 'no-store')
    response.setHeader('x-content-type-options', 'nosniff')
    if (request.method !== 'GET') {
      response.writeHead(503).end()
    } else if (request.url === statusPath) {
      const authorized = request.headers.authorization === `Bearer ${token}` && !!token
      response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({
        failed,
        message: failed ? '数据库或 Runtime 启动失败，请查看启动日志。' : progress?.message ?? '正在初始化数据库',
        confirmation: authorized ? progress?.confirmOverwrite : undefined,
      }))
    } else if (request.url?.startsWith('/api/')) {
      response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({ error: 'Runtime 正在启动', failed }))
    } else {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      }).end(page)
    }
  }
  const server = createServer(pending)
  return {
    server,
    update(status: StorageStatus) { progress = status },
    fail() {
      failed = true
      server.removeAllListeners('request')
      server.removeAllListeners('upgrade')
      server.on('request', pending)
    },
  }
}
