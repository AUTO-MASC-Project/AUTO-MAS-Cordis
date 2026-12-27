import { createHash } from 'node:crypto'
import { posix, win32 } from 'node:path'
import { launchUrl } from '../environment/host.ts'
import { record, text, type LegacyRecord } from './source.ts'

export interface LegacyEntry {
  id: string
  type: string
  data: LegacyRecord
}

export function hostPath(value: unknown, base = ''): string {
  const path = text(value).trim().replace(/^"(.*)"$/, '$1')
  if (!path || /^[\-[\]]/.test(path) || /[\u0000\r\n"<>|]/.test(path) || /:\/\//.test(path)) return ''
  if (posix.isAbsolute(path) || win32.isAbsolute(path)) return path
  if (!base || /^\w:/.test(path)) return ''
  return posix.isAbsolute(base) ? posix.resolve(base, path) : win32.resolve(base, path)
}

export function executable(path: string) { return /\.exe$/i.test(path) }

function parent(path: string) { return posix.isAbsolute(path) ? posix.dirname(path) : win32.dirname(path) }

export function pathMetadata(paths: Record<string, string>) {
  return Object.fromEntries(Object.entries(paths).filter(([, value]) => value))
}

function adbAddress(data: LegacyRecord) {
  const value = text(data.AdbAddress ?? data.ADBAddress ?? data.Address ?? data.DeviceAddress ?? data.Serial).trim()
  return /^(?![-])([\w.:\[\]-]{1,256})$/.test(value) && !/^unknown$/i.test(value) ? value : ''
}

function seconds(value: unknown) {
  const count = Number(value)
  return Number.isSafeInteger(count) && count >= 1 ? Math.min(count, 300) : 90
}

function list(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (typeof value !== 'string') return []
  try {
    const decoded: unknown = JSON.parse(value)
    return Array.isArray(decoded) ? decoded : []
  } catch { return [] }
}

export function emulatorProfile({ id, type, data }: LegacyEntry): LegacyRecord {
  const info = { ...record(data.Data), ...record(data.Info) }
  const product = text(info.Type)
  const manager = hostPath(info.Path ?? info.EmulatorPath)
  const adbExecutable = hostPath(info.AdbPath ?? info.ADBPath)
  const address = adbAddress(info)
  const installs = list(info.Paths).map(item => hostPath(record(item).installPath)).filter(Boolean)
  const paths = pathMetadata({ emulatorExecutable: manager, adbExecutable })
  const managerName = win32.basename(manager).toLowerCase()
  const kind = managerName === 'mumumanager.exe' ? 'mumu' : ['ldconsole.exe', 'dnconsole.exe'].includes(managerName) ? 'ldplayer'
    : managerName === 'modavd.exe' && win32.basename(win32.dirname(manager)).toLowerCase() === 'tools' ? 'modavd' : 'adb'
  return {
    id, name: text(info.Name, id), address, timeoutSeconds: seconds(info.MaxWaitTime), enabled: false,
    ...(adbExecutable ? { adbPath: adbExecutable } : {}), kind, ...(kind !== 'adb' ? { command: manager } : {}),
    // Older records may only have the application or installation folder. Keep these paths for discovery and review.
    legacy: { type, product, paths, ...(installs.length ? { installations: installs } : {}), slotCount: list(info.Slots).length },
  }
}

/**
 * A managed emulator profile names one instance, so a legacy manager becomes one profile for each instance the
 * imported scripts use. A manager no script points at an instance of stays whole and needs an instance chosen on review.
 */
export function emulatorInstances(legacy: LegacyRecord[]) {
  const byId = new Map(legacy.map(row => [row.id, row]))
  const split = new Map<unknown, Map<string, LegacyRecord>>()
  return {
    resolve(device: ReturnType<typeof deviceReference>) {
      const base = device && byId.get(device.emulatorId)
      const index = base && base.kind !== 'adb' && device.index !== undefined && /^\d{1,10}$/u.test(device.index) ? String(Number(device.index)) : undefined
      if (!base || index === undefined) return base
      const instances = split.get(base.id) ?? new Map<string, LegacyRecord>()
      split.set(base.id, instances)
      let row = instances.get(index)
      if (!row) {
        row = { ...base, id: `${text(base.id)}-${index}`, name: `${text(base.name)}（实例 ${index}）`, instanceIndex: Number(index) }
        // The legacy address belonged to the manager entry; the driver finds each instance's own address.
        delete row.address
        instances.set(index, row)
      }
      return row
    },
    profiles: () => legacy.flatMap(row => {
      const instances = split.get(row.id)
      return instances ? [...instances.values()] : [row]
    }),
  }
}

export function deviceReference(data: LegacyRecord) {
  const emulator = record(data.Emulator)
  const game = record(data.Game)
  const id = text(emulator.Id).trim()
  const gameId = text(game.EmulatorId).trim()
  const emulatorId = id && id !== '-' ? id : gameId && gameId !== '-' ? gameId : ''
  const index = emulator.Index ?? game.EmulatorIndex
  const selected = typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 ? String(index) : text(index).trim()
  return emulatorId ? { emulatorId, ...(/^[\w.-]{1,64}$/.test(selected) && selected !== '-' ? { index: selected } : {}) } : undefined
}

/** A launch link the game profile accepts; others are left for the user to fill in. */
function legacyUrl(value: unknown) {
  try { return launchUrl(value).url } catch { return '' }
}

export function gameProfile({ id, data }: LegacyEntry, scriptName: string): LegacyRecord | undefined {
  const config = record(data.Game)
  const launch = text(config.Type)
  const path = hostPath(config.Path ?? config.GamePath, hostPath(record(data.Info).RootPath))
  const packageName = text(config.PackageName ?? config.Package).trim()
  const packageId = /^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+$/.test(packageName) ? packageName : ''
  const url = launch === 'URL' ? legacyUrl(config.URL) : ''
  if (!path && !packageId && !url && config.Enabled !== true) return undefined
  const command = !url && executable(path) ? path : ''
  const idSuffix = createHash('sha256').update(id).digest('hex').slice(0, 24)
  const name = text(config.Name) || scriptName
  const pc = !!command || launch === 'Client' || launch === 'URL'
  const processName = text(config.ProcessName).trim().replace(/^[^\\/.]+$/u, bare => `${bare}.exe`)
  const windowExecutable = processName && !/[\u0000-\u001f"<>|*?]/u.test(processName) && (posix.isAbsolute(processName) || win32.isAbsolute(processName) || !/[\\/]/u.test(processName))
    ? processName : ''
  const waited = Number(config.WaitTime)
  const settleSeconds = Number.isSafeInteger(waited) && waited > 0 ? Math.min(waited, 300) : 0
  return {
    id: `legacy-game-${idSuffix}`, name, platform: pc ? 'pc' : 'android', ...(pc ? { launcher: launch === 'URL' ? 'url' : 'exe' } : {}), ...(url ? { url } : {}), enabled: false,
    timeoutSeconds: 90, ...(settleSeconds ? { settleSeconds } : {}), ...(command ? { command, cwd: parent(command), args: [] } : {}),
    ...(pc && windowExecutable ? { windowExecutable } : {}),
    ...(packageId ? { packageName: packageId } : {}),
    legacy: { type: launch, sourceScriptId: id, paths: pathMetadata({ gameExecutable: path }), omittedArguments: !!text(config.Arguments) },
  }
}
