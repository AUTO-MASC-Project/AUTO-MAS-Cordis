'use strict'

const { contextBridge, ipcRenderer } = require('electron')

// A clicked notification may arrive before the console listens; the latest address waits for it.
let navigate
let waiting
ipcRenderer.on('mas-desktop:navigate', (_event, path) => {
  if (navigate) navigate(path)
  else waiting = path
})

contextBridge.exposeInMainWorld('masDesktop', Object.freeze({
  pickFile: options => ipcRenderer.invoke('mas-desktop:pick-file', options),
  saveFile: options => ipcRenderer.invoke('mas-desktop:save-file', options),
  notify: options => ipcRenderer.invoke('mas-desktop:notify', options),
  hideToTray: () => ipcRenderer.invoke('mas-desktop:hide-to-tray'),
  onNavigate: handler => {
    navigate = handler
    const path = waiting
    waiting = undefined
    if (path !== undefined) handler(path)
    return () => { if (navigate === handler) navigate = undefined }
  },
}))
