import { fork, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { checkRuntime, installedManifest, installEnvironment, legacyPackages, registryUrl,
  runNpm, runtimeName, writeProject } from './environment-install.ts'
import { readState, releaseRoot, settleCandidate } from './runtime-releases.ts'

const dataDir = resolve(process.env.MAS_DATA_DIR || resolve(homedir(), '.cordis-mas'))
const released = import.meta.url.endsWith('.js')
const stateFile = join(dataDir, 'environment', 'state.json')
const managed = released && (process.env.MAS_ENVIRONMENT_ROOT || existsSync(stateFile))

// CLI hosts can opt into the same isolated project layout as Desktop.
if (process.argv.includes('--init-environment')) {
  if (!released || managed) throw new Error('请在新的数据目录中使用已发行的 Runtime 建立环境')
  const registry = registryUrl(process.env.npm_config_registry || 'https://registry.npmjs.org/')
  const parent = join(dataDir, 'environment', 'releases')
  await mkdir(parent, { recursive: true })
  const root = await mkdtemp(join(parent, 'npm-'))
  const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
  await writeProject(root, {})
  await runNpm(root, registry, 'install', { [runtimeName]: version })
  const legacy = await legacyPackages(dataDir)
  if (legacy.length) console.info('检测到旧插件，请在市场核对安装：' + legacy.join('、'))
  const packages = Object.fromEntries(process.argv.slice(process.argv.indexOf('--init-environment') + 1).map(name => [name, 'latest']))
  await installEnvironment(root, { registry, dataDir, packages, onProgress: message => console.info(message) })
  await writeFile(stateFile, JSON.stringify({ format: 1, current: basename(root), registry }), { flag: 'wx' })
  console.info('已创建运行环境 ' + root + '，请重新运行 auto-masc')
  process.exit(0)
}

// Keep IPC stable across restarts. Only promote the complete candidate after the
// application and its enabled plugins have confirmed startup in the child.
let child: ChildProcess
let stopping = false
let port: number | undefined
function launch() {
  const state = managed ? readState(dataDir) : undefined
  const candidate = state?.pending
  const root = state && releaseRoot(dataDir, candidate || state.current)
  let entry = new URL('./runtime-process.ts', import.meta.url)
  if (root) {
    try {
      checkRuntime(installedManifest(root, runtimeName))
      entry = pathToFileURL(join(root, 'node_modules', runtimeName, 'dist/server/runtime-process.js'))
    } catch (error) {
      if (!candidate) throw error
      console.error(error)
      settleCandidate(dataDir, state!.current, candidate, false)
      return launch()
    }
  }
  let restart = false
  let ready = false
  child = fork(entry, process.argv.slice(2), {
    env: { ...process.env, MAS_RESTART_PORT: port ? String(port) : '', MAS_ENVIRONMENT_ROOT: root || '',
      MAS_RUNTIME_CANDIDATE: candidate ? '1' : '' },
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  })
  const timeout = candidate && setTimeout(() => { if (!ready) child.kill() }, 120_000)
  child.on('message', (message: { type?: string; port?: number }) => {
    if (message?.type === 'mas-restart-ready') { restart = true; return }
    if (message?.type === 'mas-runtime-ready') {
      if (!ready && candidate) settleCandidate(dataDir, state!.current, candidate, true)
      ready = true
      if (timeout) clearTimeout(timeout)
      return
    }
    if (candidate && !ready && message?.type === 'mas-start-error') return
    if (message?.type === 'mas-listening') port = message.port
    if (process.connected) process.send?.(message, () => {})
  })
  child.once('error', error => { console.error(error); process.exitCode = 1 })
  child.once('exit', code => {
    if (timeout) clearTimeout(timeout)
    if (!stopping && candidate && !ready) {
      console.error('候选环境启动失败，正在恢复上一套程序。数据迁移不会自动撤销。')
      settleCandidate(dataDir, state!.current, candidate, false)
      return launch()
    }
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
