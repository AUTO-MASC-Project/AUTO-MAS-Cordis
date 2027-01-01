import { fork, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const host = '127.0.0.1'
const args = process.argv.slice(2)
const workspaceFlag = '--plugin-workspace'
// 后端的参数不能交给 Vite。
const levelAt = args.findIndex(arg => arg === '--log-level' || arg.startsWith('--log-level='))
const levelArgs = levelAt < 0 ? [] : args.splice(levelAt, args[levelAt].includes('=') ? 1 : 2)
const viteCli = fileURLToPath(new URL('./bin/vite.js', import.meta.resolve('vite/package.json')))
const backend = fork(fileURLToPath(new URL('../server/main.ts', import.meta.url)), ['--hmr', ...levelArgs, ...args.filter(arg => arg === workspaceFlag)], {
  env: { ...process.env, MAS_HEADLESS: '0' },
  execArgv: ['--expose-internals', '--experimental-transform-types', '--disable-warning=ExperimentalWarning'],
  stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
})
let frontend
let closing = false

function stop(code) {
  if (closing) return
  closing = true
  process.exitCode = code
  if (backend.connected) backend.disconnect()
  frontend?.kill()
}

function failed(error) {
  console.error(error)
  stop(1)
}

backend.once('error', failed)
backend.once('exit', code => stop(code ?? 1))
backend.on('message', message => {
  if (closing || frontend || message?.type !== 'mas-listening') return
  frontend = spawn(process.execPath, [viteCli, '--host', host, '--clearScreen', 'false', ...args.filter(arg => arg !== workspaceFlag)], {
    env: { ...process.env, CORDIS_MAS_WEB_BACKEND: message.origin ?? `http://${host}:${message.port}` },
    stdio: 'inherit',
  })
  frontend.once('error', failed)
  frontend.once('exit', code => stop(code ?? 1))
})

process.once('SIGINT', () => stop(130))
process.once('SIGTERM', () => stop(143))
