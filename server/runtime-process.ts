import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from './app.ts'
import { processDesktopHost } from './desktop-host.ts'
import { desktopStartup } from './desktop-startup.ts'
import { isLoopback, listenRuntime, listenerOrigin, loadListenerSettings } from './runtime-listener.ts'
import { pagesCatalog } from './market-catalog.ts'

// Previously published market packages also consult this override before their built-in fallback.
process.env.MASC_MARKET_PAGES_URL ??= pagesCatalog
const desktopHost = processDesktopHost()
const desktopToken = desktopHost ? process.env.MAS_TOKEN : undefined
const token = desktopHost ? process.env.MAS_API_TOKEN : process.env.MAS_TOKEN
delete process.env.MAS_TOKEN
delete process.env.MAS_API_TOKEN
delete process.env.ELECTRON_RUN_AS_NODE

const hmr = !process.versions.electron && process.argv.includes('--hmr')
const fromSource = import.meta.url.endsWith('.ts')
const pluginWorkspace = fromSource && process.argv.includes('--plugin-workspace')
if (pluginWorkspace && process.env.MAS_OFFICIAL_PLUGIN_WORKSPACES === undefined) {
  const mapping = new URL('../.mas-data/official-plugin-workspaces.json', import.meta.url)
  try { process.env.MAS_OFFICIAL_PLUGIN_WORKSPACES = await readFile(mapping, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}
const developmentOverride = fromSource && process.env.MAS_OFFICIAL_PLUGIN_WORKSPACES
  && process.env.MAS_DEV_USE_PLUGIN_RELEASES !== '1' && process.env.MAS_IGNORE_PLUGIN_RELEASES !== '1'
const dataDir = resolve(process.env.MAS_DATA_DIR || resolve(homedir(), developmentOverride ? '.cordis-mas-official-dev' : '.cordis-mas'))
const startupAbort = new AbortController()
let app: Awaited<ReturnType<typeof createApp>> | undefined
let startup: ReturnType<typeof desktopStartup> | undefined
let server: Server | undefined

function announceListening(listener: Server) {
  const address = listener.address()
  if (!address || typeof address === 'string') return
  process.send?.({ type: 'mas-listening', port: address.port, origin: listenerOrigin(address.address, address.port),
    ...(desktopHost && { protocol: 1 }) })
}

function closePending() {
  server?.close()
  server?.closeAllConnections()
}

for (const signal of ['SIGINT', 'SIGTERM', 'disconnect'] as const) process.once(signal, () => {
  startupAbort.abort()
  if (app) void app.close().catch(error => { console.error(error); process.exitCode = 1 })
  else closePending()
})

async function start() {
  const listenerSettings = await loadListenerSettings(dataDir, process.env)
  startupAbort.signal.throwIfAborted()
  const previousPort = Number(process.env.MAS_RESTART_PORT)
  if (listenerSettings.active.port === 0 && Number.isInteger(previousPort) && previousPort > 0 && previousPort <= 65535) listenerSettings.active.port = previousPort
  const remote = !isLoopback(listenerSettings.active.host)
  startup = desktopHost && !remote ? desktopStartup(desktopToken) : undefined
  const primaryServer = startup?.server ?? createServer((_request, response) => response.writeHead(503).end())
  server = primaryServer
  app = await createApp({
    dataDir,
    restartRuntime() {
      void app!.close().then(() => {
        if (!startupAbort.signal.aborted && process.connected) {
          process.send!({ type: 'mas-restart-ready' }, error => process.exit(error ? 1 : 0))
        }
      }).catch(startFailed)
    },
    webDir: process.env.MAS_WEB_DIR,
    token,
    desktopToken,
    desktopHost,
    primaryServer,
    startupSignal: startupAbort.signal,
    storageProgress: startup?.update,
    listenerSettings,
    listenerSource: listenerSettings.source,
    async onStorageLocked() {
      await listenRuntime(primaryServer, listenerSettings.active, startupAbort.signal)
      if (startupAbort.signal.aborted) closePending()
      else if (startup) announceListening(primaryServer)
    },
    workspaceRoot: pluginWorkspace
      ? fileURLToPath(new URL('../external/', import.meta.url)) : undefined,
    hmr,
    hmrCapable: !process.versions.electron && process.execArgv.includes('--expose-internals'),
    loaderLogs: !process.versions.electron,
    logWebAddress: true,
    headless: process.env.MAS_HEADLESS === '1',
    remote,
  })
  if (startupAbort.signal.aborted) await app.close()
  else {
    if (!startup) announceListening(primaryServer)
    process.send?.({ type: 'mas-runtime-ready' })
  }
}

function startFailed(error: unknown) {
  if (!startupAbort.signal.aborted) {
    const message = error instanceof Error ? error.message : 'Runtime 启动失败'
    // The launcher restores the last healthy npm project on failed activation.
    if (process.env.MAS_RUNTIME_CANDIDATE === '1' && process.connected) {
      console.error(message)
      process.exit(1)
    }
    if (startup && server?.listening) {
      console.error(message)
      startup.fail()
      if (process.connected) process.send?.({ type: 'mas-start-error', message })
    } else {
      closePending()
      if (desktopHost && process.connected) {
        console.error(message)
        process.exitCode = 1
        process.send?.({ type: 'mas-start-error', message })
      } else { console.error(message); process.exitCode = 1 }
    }
  }
}

await start().catch(startFailed)
