'use strict'

const { copyFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } = require('node:fs')
const { join } = require('node:path')

function existingEntry(path) {
  try { return lstatSync(path) }
  catch (error) { if (error.code === 'ENOENT') return; throw error }
}

function configureDesktopProfile(app, dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const root = realpathSync.native(dataDir)
  const profile = join(root, 'desktop-profile')
  if (!existingEntry(profile)) {
    const staging = mkdtempSync(join(root, '.desktop-profile-'))
    try {
      // The WebUI uses an in-memory partition. Its accounts and settings live in Runtime.
      // Only Electron's own preferences need to follow an existing installation.
      const previous = app.commandLine.getSwitchValue('user-data-dir') || join(app.getPath('appData'), app.getName())
      for (const name of ['Local State', 'Preferences']) {
        const source = join(previous, name)
        if (existingEntry(source)?.isFile()) copyFileSync(source, join(staging, name))
      }
      try { renameSync(staging, profile) }
      catch (error) { if (!existingEntry(profile)?.isDirectory()) throw error }
    } finally { rmSync(staging, { recursive: true, force: true }) }
  }
  if (!existingEntry(profile)?.isDirectory()) throw new Error('桌面配置目录必须是数据目录内的普通文件夹。')
  const crashDumps = join(profile, 'Crashpad')
  const logs = join(profile, 'logs')
  for (const directory of [crashDumps, logs]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (!lstatSync(directory).isDirectory()) throw new Error('桌面日志目录必须是普通文件夹。')
  }
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.setPath('crashDumps', crashDumps)
  app.setAppLogsPath(logs)
}

module.exports = { configureDesktopProfile }
