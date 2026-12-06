import { fork, type ChildProcess } from 'node:child_process'

// Keep the launcher's PID and IPC channel stable while replacing the Runtime,
// including native modules and any state outside Cordis scopes.
const entry = new URL('./runtime-process.ts', import.meta.url)
let child: ChildProcess
let stopping = false
let port: number | undefined
function launch() {
  let restart = false
  child = fork(entry, process.argv.slice(2), {
    env: { ...process.env, MAS_RESTART_PORT: port ? String(port) : '' },
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  })
  child.on('message', (message: { type?: string; port?: number }) => {
    if (message?.type === 'mas-restart-ready') { restart = true; return }
    if (message?.type === 'mas-listening') port = message.port
    if (process.connected) process.send?.(message, () => {})
  })
  child.once('error', error => { console.error(error); process.exitCode = 1 })
  child.once('exit', code => {
    if (!stopping && restart && code === 0) return launch()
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
