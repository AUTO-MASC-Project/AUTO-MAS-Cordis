'use strict'

const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { writeFile } = require('node:fs/promises')
const { homedir } = require('node:os')
const { join, posix, resolve, win32 } = require('node:path')
const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, session, Tray } = require('electron')
const { createDesktopCapabilities } = require('./capabilities.cjs')
const { configureDesktopProfile } = require('./profile.cjs')

const projectRoot = join(__dirname, '..')
const iconPath = join(__dirname, 'app-icon.png')
const apiToken = process.env.MAS_TOKEN
let token = apiToken
let backend
let origin
let window
let tray
let quitting = false
let stoppingBackend = false
const appName = 'AUTO-MASC'
let dataDir
const setupResultFlag = '--show-setup-result'
let firstWindowPath = process.argv.includes(setupResultFlag) ? '/setup' : '/'
const loginOptions = process.platform === 'win32' ? { path: process.execPath, args: [] } : {}
const capabilities = createDesktopCapabilities({
  platform: process.platform, packaged: app.isPackaged,
  setTray,
  reveal: () => { if (window && !window.isDestroyed() && !window.isVisible()) showWindow() },
  closing: () => quitting,
  readLogin() {
    const settings = app.getLoginItemSettings(loginOptions)
    const requiresApproval = settings.status === 'requires-approval'
    return {
      registered: settings.openAtLogin || requiresApproval,
      enabled: settings.openAtLogin && (process.platform !== 'win32' || settings.executableWillLaunchAtLogin),
      requiresApproval,
    }
  },
  writeLogin: openAtLogin => app.setLoginItemSettings({ ...loginOptions, openAtLogin }),
})

function startBackend() {
  return new Promise((resolve, reject) => {
    const cwd = app.isPackaged ? process.resourcesPath : projectRoot
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', MAS_TOKEN: token, MAS_API_TOKEN: apiToken || '',
      MAS_HEADLESS: '0', MAS_MANAGED_DESKTOP: '1', MAS_DATA_DIR: dataDir }
    if (app.isPackaged) delete env.MAS_WEB_DIR
    const entry = app.isPackaged ? join(projectRoot, 'dist', 'release', 'server', 'main.js') : join(projectRoot, 'server', 'main.ts')
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', entry], {
      cwd, env, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    })
    backend = child
    const timeout = setTimeout(() => reject(new Error('The web server took too long to start.')), 20000)
    child.on('message', message => {
      if (message?.type === 'mas-desktop-request' && message.action === 'notify' && Number.isSafeInteger(message.id) && message.id > 0) {
        void notifyWindows(message.content).then(shown => {
          if (child.connected) child.send({ type: 'mas-desktop-response', id: message.id, shown }, () => {})
        })
        return
      }
      const reply = capabilities.receive(message)
      if (reply && child.connected) {
        child.send(reply, () => {})
        return
      }
      if (message?.type === 'mas-start-error' && typeof message.message === 'string') {
        clearTimeout(timeout)
        reject(new Error(message.message))
        return
      }
      if (message?.type !== 'mas-listening' || !Number.isInteger(message.port) || message.port < 1 || message.port > 65535) return
      clearTimeout(timeout)
      const address = URL.parse(message.origin ?? `http://127.0.0.1:${message.port}`)
      if (!address || address.protocol !== 'http:' || Number(address.port || 80) !== message.port || address.origin !== (message.origin ?? address.origin)) {
        reject(new Error('The AUTO-MASC Runtime reported an invalid origin.'))
        return
      }
      resolve(address.origin)
    })
    child.once('error', error => { clearTimeout(timeout); reject(error) })
    child.once('exit', code => {
      clearTimeout(timeout)
      const error = new Error(`The web server exited${code === null ? '.' : ` with code ${code}.`}`)
      if (origin && !quitting) {
        dialog.showErrorBox(appName, error.message)
        app.quit()
      }
      reject(error)
    })
  })
}

function notifyWindows(content) {
  if (quitting || process.platform !== 'win32' || !Notification.isSupported()
    || typeof content?.title !== 'string' || !content.title.trim() || typeof content.body !== 'string') return Promise.resolve(false)
  return new Promise(resolve => {
    let toast
    const timeout = setTimeout(() => finish(false), 3000)
    function finish(shown) {
      clearTimeout(timeout)
      toast?.removeAllListeners('show')
      toast?.removeAllListeners('failed')
      resolve(shown)
    }
    try {
      toast = new Notification({ title: content.title.slice(0, 160), body: content.body.slice(0, 1000), icon: iconPath })
      toast.once('show', () => finish(true))
      toast.once('failed', () => finish(false))
      toast.show()
    } catch { finish(false) }
  })
}

async function desktopOrigin() {
  if (!process.env.MAS_DESKTOP_URL) {
    token = apiToken || randomBytes(32).toString('base64url')
    return startBackend()
  }
  const address = URL.parse(process.env.MAS_DESKTOP_URL)
  if (!address || address.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname)
    || address.username || address.password || address.pathname !== '/' || address.search || address.hash) {
    throw new Error('MAS_DESKTOP_URL must be a loopback HTTP origin, such as http://127.0.0.1:5141.')
  }
  try {
    const health = await fetch(new URL('/health', address), { redirect: 'error', signal: AbortSignal.timeout(3000) })
    const auth = await fetch(new URL('/api/auth', address), { redirect: 'error', signal: AbortSignal.timeout(3000) })
    if (!health.ok || (await health.json())?.ok !== true || !auth.ok || typeof (await auth.json())?.required !== 'boolean') {
      throw new Error('Unexpected backend status')
    }
  } catch {
    throw new Error('The AUTO-MASC WebUI is unavailable at MAS_DESKTOP_URL.')
  }
  return address.origin
}

function sameOrigin(value, websocket = false) {
  try {
    const url = new URL(value)
    if (websocket && url.protocol === 'ws:') url.protocol = 'http:'
    return url.origin === origin
  } catch {
    return false
  }
}

function showWindow() {
  if (!origin || quitting) return
  if (window && !window.isDestroyed()) {
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    return
  }
  const desktopSession = session.fromPartition('cordis-mas-desktop')
  desktopSession.setPermissionCheckHandler(() => false)
  desktopSession.setPermissionRequestHandler((_contents, _permission, grant) => grant(false))
  desktopSession.webRequest.onBeforeSendHeaders((details, done) => {
    if (!token) return done({})
    const owner = sameOrigin(details.url, true)
    const authorization = `Bearer ${token}`
    const requestHeaders = Object.fromEntries(Object.entries(details.requestHeaders).filter(([name, value]) =>
      name.toLowerCase() !== 'authorization' || (!owner && value !== authorization)))
    if (owner) {
      requestHeaders.Authorization = authorization
      requestHeaders['X-MAS-Desktop'] = '1'
    }
    done({ requestHeaders })
  })

  const mainWindow = new BrowserWindow({
    title: appName, icon: iconPath, width: 1280, height: 820, minWidth: 680, minHeight: 480,
    show: false, autoHideMenuBar: !!tray,
    webPreferences: {
      session: desktopSession, preload: join(__dirname, 'preload.cjs'),
      nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false,
    },
  })
  window = mainWindow
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-attach-webview', event => event.preventDefault())
  for (const eventName of ['will-frame-navigate', 'will-redirect']) {
    mainWindow.webContents.on(eventName, event => {
      if (!sameOrigin(event.url) || (!event.isMainFrame && !['/kuro-verification.html', '/jiaojiaojiao-verification.html', '/miyoushe-verification.html'].includes(new URL(event.url).pathname))) event.preventDefault()
    })
  }
  // A page with unsaved changes cancels unloading; Electron shows no prompt of its own, so ask here. When the app is
  // quitting the backend is already stopping, so the window closes without asking.
  mainWindow.webContents.on('will-prevent-unload', event => {
    const leave = quitting || dialog.showMessageBoxSync(mainWindow, {
      type: 'warning', title: appName, message: '当前页面有未保存的修改，确定离开？',
      buttons: ['离开', '留下'], defaultId: 1, cancelId: 1, noLink: true,
    }) === 0
    // preventDefault() here ignores the page's beforeunload and leaves.
    if (leave) event.preventDefault()
  })
  mainWindow.on('close', event => {
    if (quitting || !capabilities.shouldHideOnClose() || !tray || tray.isDestroyed()) return
    event.preventDefault()
    mainWindow.hide()
  })
  mainWindow.on('closed', () => { if (window === mainWindow) window = undefined })
  const initialPage = new URL(firstWindowPath, origin).href
  firstWindowPath = '/'
  mainWindow.loadURL(initialPage).then(() => {
    if (!quitting && !mainWindow.isDestroyed()) mainWindow.show()
  }).catch(() => {
    if (quitting || mainWindow.isDestroyed()) return
    dialog.showErrorBox(appName, 'The desktop window could not load the web interface.')
    app.quit()
  })
}

function installTray() {
  const image = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
  tray = new Tray(image)
  tray.setToolTip(appName)
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 AUTO-MASC', click: showWindow },
    { label: '退出', click: () => app.quit() },
  ]))
  tray.on('double-click', showWindow)
}

function setTray(enabled) {
  if (enabled) {
    try {
      if (!tray || tray.isDestroyed()) installTray()
    } catch {
      tray?.destroy()
      tray = undefined
    }
  } else {
    tray?.destroy()
    tray = undefined
  }
  const available = !!tray && !tray.isDestroyed()
  if (!available) Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: appName, submenu: [{ role: 'quit' }] }]))
  if (window && !window.isDestroyed()) window.setAutoHideMenuBar(available)
  return available
}

function nativeAction(name, handler) {
  ipcMain.handle(`mas-desktop:${name}`, (event, options) => {
    const frame = event.senderFrame
    if (!window || event.sender !== window.webContents || !frame || frame.parent || !sameOrigin(frame.url)) {
      throw new Error('Native action is unavailable from this page.')
    }
    return handler(window, options)
  })
}

function optionalTitle(title) {
  return typeof title === 'string' ? title.slice(0, 160) : undefined
}

function registerNativeActions() {
  nativeAction('pick-file', async (owner, options) => {
    const result = await dialog.showOpenDialog(owner, {
      title: optionalTitle(options?.title), properties: [options?.directory === true ? 'openDirectory' : 'openFile'],
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })
  nativeAction('save-file', async (owner, options) => {
    if (typeof options?.contents !== 'string' || Buffer.byteLength(options.contents) > 16 * 1024 * 1024) {
      throw new Error('Save content must be text up to 16 MiB.')
    }
    const name = typeof options.suggestedName === 'string' ? win32.basename(posix.basename(options.suggestedName)) : ''
    const defaultPath = name && name !== '.' && name !== '..' && !name.includes('\0') ? name : 'cordis-mas.txt'
    const result = await dialog.showSaveDialog(owner, { title: optionalTitle(options.title), defaultPath })
    if (result.canceled || !result.filePath) return null
    await writeFile(result.filePath, options.contents, 'utf8')
    return result.filePath
  })
  nativeAction('notify', (_owner, options) => {
    if (!Notification.isSupported() || typeof options?.title !== 'string' || typeof options.body !== 'string') return false
    new Notification({ title: options.title.slice(0, 160), body: options.body.slice(0, 1000), icon: iconPath }).show()
    return true
  })
  nativeAction('hide-to-tray', owner => {
    if (!tray || tray.isDestroyed()) return false
    owner.hide()
    return true
  })
  nativeAction('restart', async owner => {
    if (!backend?.connected || !origin || !token || quitting) return false
    try {
      const [sessionCookie] = await owner.webContents.session.cookies.get({ url: origin, name: 'mas_session' })
      const response = await fetch(new URL('/api/ui/v1/actions', origin), {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-MAS-Desktop': '1', 'content-type': 'application/json',
          ...(sessionCookie && { Cookie: `${sessionCookie.name}=${sessionCookie.value}` }) },
        body: JSON.stringify({ id: 'setup.restart' }), redirect: 'error', signal: AbortSignal.timeout(4000),
      })
      if (!response.ok || (await response.json()).data !== true || quitting) return false
      app.relaunch({ args: [...process.argv.slice(1).filter(arg => arg !== setupResultFlag), setupResultFlag] })
      setImmediate(() => app.quit())
      return true
    } catch { return false }
  })
}

app.setName(appName)
if (process.platform === 'win32') app.setAppUserModelId('org.cordismas.desktop')

try {
  const development = !app.isPackaged && process.env.MAS_OFFICIAL_PLUGIN_WORKSPACES &&
    process.env.MAS_DEV_USE_PLUGIN_RELEASES !== '1' && process.env.MAS_IGNORE_PLUGIN_RELEASES !== '1'
  const directory = resolve(process.env.MAS_DATA_DIR || join(homedir(), development ? '.cordis-mas-official-dev' : '.cordis-mas'))
  configureDesktopProfile(app, directory)
  dataDir = directory
} catch (error) {
  dialog.showErrorBox(appName, error.message)
  app.exit(1)
}

if (!dataDir || !app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', showWindow)
  app.on('activate', showWindow)
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
  app.on('before-quit', event => {
    quitting = true
    if (!backend || backend.exitCode !== null || backend.signalCode !== null || !backend.pid) return
    event.preventDefault()
    if (stoppingBackend) return
    stoppingBackend = true
    const child = backend
    const timeout = setTimeout(() => { child.kill(); app.exit() }, 15000)
    child.once('exit', () => { clearTimeout(timeout); app.quit() })
    if (child.connected) child.disconnect()
    else child.kill()
  })
  app.whenReady().then(async () => {
    registerNativeActions()
    origin = await desktopOrigin()
    if (!backend) capabilities.enableAttachedTray()
    showWindow()
  }).catch(error => {
    if (quitting) return
    dialog.showErrorBox(appName, error.message)
    app.quit()
  })
}
