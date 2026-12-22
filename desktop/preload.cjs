'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('masDesktop', Object.freeze({
  pickFile: options => ipcRenderer.invoke('mas-desktop:pick-file', options),
  saveFile: options => ipcRenderer.invoke('mas-desktop:save-file', options),
  notify: options => ipcRenderer.invoke('mas-desktop:notify', options),
  hideToTray: () => ipcRenderer.invoke('mas-desktop:hide-to-tray'),
}))
