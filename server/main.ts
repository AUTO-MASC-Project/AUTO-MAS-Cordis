import { fork, type ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chooseRuntime, launcherProtocol, markRuntimeFailed } from './runtime-releases.ts'

// Keep the launcher's PID and IPC channel stable while replacing the Runtime,
// including native modules and any state outside Cordis scopes.
const entry = new URL('./runtime-process.ts', import.meta.url)
// Built launchers start a newer Runtime installed from npm into the data directory.
// Source runs always use the checkout.
const released = import.meta.url.endsWith('.js') && process.env.MAS_IGNORE_RUNTIME_RELEASES !== '1'
const bundled = released ? JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string : ''
const bundledRoot = fileURLToPath(new URL('../../', import.meta.url))
const dataDir = resolve(process.env.MAS_DATA_DIR || resolve(homedir(), '.cordis-mas'))
let child: ChildProcess
let stopping = false
let port: number | undefined
function launch() {
  let restart = false
  const candidate = released ? chooseRuntime(dataDir, bundled) : undefined
  // A candidate counts as working once it reports that the app started.
  let ready = !candidate
  child = fork(candidate ? pathToFileURL(candidate.entry) : entry, process.argv.slice(2), {
    env: { ...process.env, MAS_RESTART_PORT: port ? String(port) : '', MAS_RUNTIME_LAUNCHER: String(launcherProtocol),
      MAS_RUNTIME_BUNDLED: bundled, MAS_RUNTIME_ROOT: candidate?.root ?? bundledRoot, MAS_RUNTIME_CANDIDATE: candidate ? '1' : '' },
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  })
  child.on('message', (message: { type?: string; port?: number }) => {
    if (message?.type === 'mas-restart-ready') { restart = true; return }
    if (message?.type === 'mas-runtime-ready') { ready = true; return }
    // The bundled Runtime takes over instead of reporting a failed candidate.
    if (!ready && message?.type === 'mas-start-error') return
    if (message?.type === 'mas-listening') port = message.port
    if (process.connected) process.send?.(message, () => {})
  })
  child.once('error', error => { console.error(error); process.exitCode = 1 })
  child.once('exit', code => {
    if (!stopping && restart && code === 0) return launch()
    if (!stopping && candidate && !ready) {
      console.error(`Runtime ${candidate.version} 启动失败，已改用随附的 Runtime ${bundled}`)
      markRuntimeFailed(dataDir, candidate.version)
      return launch()
    }
    process.exitCode = code ?? 1
    if (process.connected) process.disconnect?.()
  })
}
process.on('message', message => { if (child.connected && message && typeof message === 'object') child.send(message, () => {}) })
for (const signal of ['SIGTERM', 'SIGINT', 'disconnect'] as const) process.once(signal, () => {
  stopping = true
  if (child.connected) child.disconnect()
})
launch()
