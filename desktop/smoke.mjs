import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from '@playwright/test'
import installedElectron from 'electron'

if (process.platform !== 'win32') throw new Error('The desktop smoke check currently targets Windows.')

const project = fileURLToPath(new URL('../', import.meta.url))
const webDir = join(project, 'dist', 'web')
const packagedExecutable = process.env.MAS_PACKAGED_EXE ? resolve(process.env.MAS_PACKAGED_EXE) : undefined
const withoutSource = process.argv.includes('--runs-without-source')
if (withoutSource && !packagedExecutable) throw new Error('Set MAS_PACKAGED_EXE for the packaged-only check.')
if (!withoutSource) await readFile(join(webDir, 'index.html')).catch(() => { throw new Error('Build the WebUI with npm run build before the desktop check.') })
const temporary = await realpath(tmpdir())
const scratch = await mkdtemp(join(temporary, 'mas-desktop-smoke-'))
const env = { ...process.env, MAS_HEADLESS: '0' }
delete env.MAS_WEB_DIR
const executablePath = packagedExecutable || installedElectron

async function launch(mode, overrides) {
  const desktop = await electron.launch({
    executablePath, cwd: packagedExecutable ? scratch : project,
    args: [`--user-data-dir=${join(scratch, `${mode}-profile`)}`, ...(packagedExecutable ? [] : ['desktop/main.cjs'])],
    env: { ...env, ...(packagedExecutable ? {} : { MAS_WEB_DIR: webDir }), ...overrides }, timeout: 20000,
  })
  return desktop
}

async function authenticate(desktop) {
  const page = await desktop.firstWindow()
  await page.waitForFunction(() => location.href.startsWith('http://127.0.0.1:') && typeof window.masDesktop === 'object')
  await page.waitForLoadState()
  const origin = new URL(page.url()).origin
  const content = await page.evaluate(async () => {
    const { pages, appearance } = await fetch('/api/ui/v1/pages').then(response => response.json())
    const avatar = appearance?.themes.find(theme => theme.id === 'suzuran')?.assets['brand.avatar']
    const image = avatar && await fetch(avatar)
    return {
      title: document.title,
      authenticated: (await fetch('/api/auth').then(response => response.json())).authenticated,
      pages: pages.length,
      themeImageBytes: image?.ok ? (await image.arrayBuffer()).byteLength : 0,
      nodeIntegration: typeof window.require,
      bridge: Object.keys(window.masDesktop).sort(),
    }
  })
  assert.match(content.title, /MASuzuran/)
  assert.equal(content.authenticated, true)
  assert(content.pages > 0)
  assert(content.themeImageBytes > 0, 'Suzuran theme image must be served from the running application')
  assert.equal(content.nodeIntegration, 'undefined')
  assert.deepEqual(content.bridge, ['hideToTray', 'notify', 'pickFile', 'saveFile'])
  assert.equal((await fetch(`${origin}/api/ui/v1/pages`)).status, 401)
  return { origin, page }
}

function browserOperation(page, kind, id, input = {}) {
  return page.evaluate(async ({ kind, id, input }) => {
    const response = await fetch(`/api/ui/v1/${kind}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, input }) })
    return { status: response.status, ...(await response.json()) }
  }, { kind, id, input })
}

async function quit(desktop) {
  const closed = desktop.waitForEvent('close')
  await desktop.evaluate(({ app }) => { setTimeout(() => app.quit(), 100) })
  await closed
}

async function verifyNativeWorker(desktop, page) {
  const projectPath = join(scratch, 'native-project')
  const pipeline = join(projectPath, 'base', 'pipeline')
  await mkdir(pipeline, { recursive: true })
  await writeFile(join(projectPath, 'interface.json'), JSON.stringify({
    interface_version: 2, name: 'Packaged native smoke', controller: [{ name: 'Win32', type: 'Win32' }],
    resource: [{ name: 'Base', path: ['base'] }], task: [{ name: 'Smoke', entry: 'Start', default_check: true }],
  }))
  await writeFile(join(pipeline, 'smoke.json'), JSON.stringify({ Start: { action: 'DoNothing' } }))
  const windowHandle = await desktop.evaluate(({ BrowserWindow }) => Number(BrowserWindow.getAllWindows()[0].getNativeWindowHandle().readBigUInt64LE()))
  const result = await page.evaluate(async ({ projectPath, windowHandle }) => {
    async function request(kind, id, input) {
      const response = await fetch(`/api/ui/v1/${kind}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, input }) })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error)
      return result.data
    }
    const script = await request('actions', 'scripts.create', { name: 'Native smoke', adapter: 'maafw', projectPath, windowHandle })
    const run = await request('actions', 'scripts.run', { id: script.id })
    for (let attempt = 0; attempt < 100; attempt++) {
      const { status, error } = (await request('query', 'history.list')).find(record => record.id === run.id)
      if (status !== 'running') return { status, error, logs: await request('query', 'runs.logs', { id: run.id }) }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error('Native smoke timed out')
  }, { projectPath, windowHandle })
  assert.equal(result.status, 'success', JSON.stringify(result))
}

async function verifyOwned() {
  const desktop = await launch('owned', { MAS_DESKTOP_URL: '', MAS_TOKEN: '', MAS_DATA_DIR: join(scratch, 'owned-data') })
  try {
    const { origin, page } = await authenticate(desktop)
    const initialDesktop = await browserOperation(page, 'query', 'desktop.status')
    assert.equal(initialDesktop.status, 200, JSON.stringify(initialDesktop))
    assert.equal(initialDesktop.data.find(row => row.label === '关闭窗口')?.value, '隐藏到托盘')
    const chosen = join(scratch, 'chosen.txt')
    await desktop.evaluate(({ dialog }, target) => {
      dialog.showOpenDialog = async (_owner, options) => ({
        canceled: !options.properties.includes('openDirectory'), filePaths: [target],
      })
      dialog.showSaveDialog = async (_owner, options) => ({
        canceled: options.defaultPath !== 'example.txt', filePath: target,
      })
    }, chosen)
    assert.equal(await page.evaluate(() => window.masDesktop.pickFile({ directory: true })), chosen)
    assert.equal(await page.evaluate(() => window.masDesktop.saveFile({ suggestedName: 'example.txt', contents: 'saved via desktop' })), chosen)
    assert.equal(await readFile(chosen, 'utf8'), 'saved via desktop')
    assert.equal(await page.evaluate(() => window.masDesktop.notify({})), false)
    await verifyNativeWorker(desktop, page)
    await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    const hidden = await desktop.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      return !!window && !window.isVisible()
    })
    assert.equal(hidden, true)
    assert.equal((await fetch(`${origin}/health`)).status, 200)
    const removed = await browserOperation(page, 'actions', 'plugins.toggle', { id: 'desktop', enabled: false })
    assert.equal(removed.status, 200, JSON.stringify(removed))
    assert.equal((await browserOperation(page, 'query', 'desktop.status')).status, 404)
    assert(await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), 'releasing the tray should reveal the hidden window')
    const restored = await browserOperation(page, 'actions', 'plugins.toggle', { id: 'desktop', enabled: true })
    assert.equal(restored.status, 200, JSON.stringify(restored))
    assert.equal(await page.evaluate(() => window.masDesktop.hideToTray()), true)
    await quit(desktop)
    await assert.rejects(fetch(`${origin}/health`))
    console.log('Owned Electron backend, authentication, native bridge, MaaFramework Win32 worker, tray, and quit passed.')
  } finally {
    await desktop.close().catch(() => {})
  }
}

async function verifyAttached() {
  const token = 'desktop-attach-smoke'
  const child = spawn(process.execPath, ['server/main.ts'], {
    cwd: project, env: { ...env, MAS_WEB_DIR: webDir, MAS_TOKEN: token, MAS_HOST: '127.0.0.1', MAS_PORT: '0', MAS_DATA_DIR: join(scratch, 'standalone-data') },
    windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const exited = once(child, 'exit')
  let desktop
  try {
    const [{ port }] = await once(child, 'message', { signal: AbortSignal.timeout(10000) })
    const address = `http://127.0.0.1:${port}`
    desktop = await launch('attached', { MAS_DESKTOP_URL: address, MAS_TOKEN: token })
    const { origin, page } = await authenticate(desktop)
    assert.equal(origin, address)
    assert.equal((await browserOperation(page, 'query', 'desktop.status')).status, 404)
    await quit(desktop)
    assert.equal((await fetch(`${address}/health`)).status, 200)
    console.log('Attached Electron backend stayed available after desktop quit.')
  } finally {
    await desktop?.close().catch(() => {})
    if (child.connected) child.disconnect()
    await exited
  }
}

try {
  await verifyOwned()
  if (!withoutSource) await verifyAttached()
} finally {
  const path = await realpath(scratch)
  assert.equal(dirname(path), temporary)
  assert.match(basename(path), /^mas-desktop-smoke-/u)
  await rm(path, { recursive: true, force: true })
}
