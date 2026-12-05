import { migrateLegacyMaaSettings } from '../game-plugins/maa-managed-tasks.ts'
import { migrateOkwwOptions } from '../game-plugins/okww-settings.ts'
import { realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { parse } from 'yaml'
import type { QueueTriggers } from '../queue-config.ts'
import { previewHistory } from './history.ts'
import { readSource, record, scrub, text, type LegacyRecord } from './source.ts'
import { deviceReference, emulatorProfile, executable, gameProfile, hostPath, pathMetadata, type LegacyEntry } from './targets.ts'

export interface MigrationPreview {
  scripts: LegacyRecord[]
  accounts: LegacyRecord[]
  queues: LegacyRecord[]
  plans: LegacyRecord[]
  emulators: LegacyRecord[]
  games: LegacyRecord[]
  history: LegacyRecord[]
  warnings: string[]
}

function unpack(value: unknown, warnings?: string[], label = ''): LegacyEntry[] {
  if (value == null) return []
  const data = record(value)
  const order = data.order ?? data.instances
  if (!Array.isArray(order)) throw new Error('Invalid collection index')
  const byId = data.order === undefined ? data : record(data.data)
  const entries: LegacyEntry[] = []
  const seen = new Set<string>()
  for (const index of order) {
    const { uid, type } = record(index)
    const entry = typeof uid === 'string' && Object.hasOwn(byId, uid) ? byId[uid] : undefined
    if (typeof uid !== 'string' || !uid.trim() || seen.has(uid) || !entry || entry !== record(entry)) {
      warnings?.push(`Skipped an invalid or duplicate entry in ${label}.`)
      continue
    }
    seen.add(uid)
    entries.push({ id: uid, type: typeof type === 'string' ? type : '', data: entry as LegacyRecord })
  }
  return entries
}

async function configuration(root: string, yaml: string, json: string, warnings: string[]): Promise<LegacyEntry[]> {
  const candidates = [`config/${yaml}`, `config/${json}`, `config/legacy-json/${json}`, `config/legacy-json/pre-upgrade/${json}`]
  for (const candidate of candidates) {
    try {
      const input = await readSource(root, join(root, candidate))
      if (input === undefined) continue
      const clean = input.replace(/^\uFEFF/, '').trim()
      const value: unknown = clean ? (candidate.endsWith('.yaml') ? parse(clean, { maxAliasCount: 25, logLevel: 'silent' }) : JSON.parse(clean)) : null
      return unpack(value, warnings, candidate)
    } catch {
      warnings.push(`Could not read ${candidate}.`)
    }
  }
  return []
}

function nested(data: LegacyRecord, name: string, warnings: string[]): LegacyEntry[] {
  try {
    return unpack(data[name] ?? record(data.SubConfigsInfo)[name], warnings, name)
  } catch {
    warnings.push(`Could not read a nested ${name} collection.`)
    return []
  }
}

function script({ id, type, data }: LegacyEntry, emulators: Map<unknown, LegacyRecord>, game?: LegacyRecord): LegacyRecord {
  const info = record(data.Info)
  const config = record(data.Script)
  const gameConfig = record(data.Game)
  const cwd = hostPath(info.RootPath) || hostPath(info.Path)
  const scriptPath = hostPath(config.ScriptPath ?? info.ScriptPath, cwd)
  const runnableGeneral = type === 'GeneralConfig' && executable(scriptPath) && !text(config.Arguments)
  const maaProject = ['MaaFWConfig', 'M9AConfig', 'MSSConfig'].includes(type) ? hostPath(info.Path) : ''
  const maaAdapter = type === 'M9AConfig' ? 'm9a' : type === 'MSSConfig' ? 'mss' : 'maafw'
  const device = deviceReference(data)
  const emulator = device && emulators.get(device.emulatorId)
  const paths = {
    ...pathMetadata({ scriptDirectory: cwd, scriptExecutable: scriptPath }),
    ...record(record(emulator?.legacy).paths), ...record(record(game?.legacy).paths),
  }
  const scriptFields = { ...config }
  const gameFields = { ...gameConfig }
  delete scriptFields.Arguments
  delete gameFields.Arguments
  delete gameFields.URL
  const raw = { ...data, ...(data.Script ? { Script: scriptFields } : {}), ...(data.Game ? { Game: gameFields } : {}) }
  return {
    id,
    name: text(info.Name, id),
    adapter: runnableGeneral ? 'general' : maaProject ? maaAdapter : 'legacy',
    command: executable(scriptPath) ? scriptPath : '',
    args: [],
    cwd,
    ...(maaProject ? { projectPath: maaProject } : {}),
    enabled: false,
    ...(emulator ? { emulatorId: emulator.id } : {}),
    ...(game ? { gameId: game.id } : {}),
    legacy: { type, paths, ...(device ? { device } : {}),
      ...(text(config.Arguments) || text(gameConfig.Arguments) ? { omittedArguments: true } : {}), config: scrub(raw) },
  }
}

function maaLoginAccount(info: LegacyRecord): string {
  const login = text(info.Id).trim()
  if (login.includes('[redacted]')) return ''
  return text(info.Server, 'Official') === 'Official' && /^\d{11}$/.test(login)
    ? `${login.slice(0, 3)}****${login.slice(-4)}` : login
}

function accountOptions(type: string, data: LegacyRecord): LegacyRecord {
  if (type === 'MaaUserConfig') {
    const taskSettings = migrateLegacyMaaSettings(data)
    return taskSettings ? { taskSettings } : {}
  }
  if (type === 'OkwwUserConfig') return migrateOkwwOptions(data)
  if (type === 'OkNteUserConfig') {
    const task = record(data.Task)
    const index = String(task.TaskIndex ?? '')
    return {
      ...(/^([1-9]|1[0-9])$/u.test(index) ? { taskIndex: index } : {}),
      ...(typeof task.ExitOnFinish === 'boolean' ? { exitOnFinish: task.ExitOnFinish } : {}),
    }
  }
  return {}
}

function accounts(scripts: LegacyEntry[], plans: LegacyEntry[], warnings: string[]): LegacyRecord[] {
  const planIds = new Set<unknown>(plans.map(plan => plan.id))
  const seen = new Set<string>()
  const result: LegacyRecord[] = []
  for (const script of scripts) {
    for (const { id, type, data } of nested(script.data, 'UserData', warnings)) {
      if (seen.has(id)) {
        warnings.push('Skipped a duplicate legacy account ID.')
        continue
      }
      seen.add(id)
      const info = record(data.Info)
      const loginAccount = type === 'MaaUserConfig' ? maaLoginAccount(info) : ''
      const accountConfig = accountOptions(type, data)
      const planId = [info.PlanMode, info.SanityMode, info.StageMode, record(data.Stage).StageMode]
        .find(value => planIds.has(value))
      result.push({
        id, scriptId: script.id, name: text(info.Name, id), args: [], enabled: false,
        ...(loginAccount ? { loginAccount } : {}),
        ...(planId ? { planId } : {}), ...(Object.keys(accountConfig).length ? { accountConfig } : {}), legacy: { type, config: scrub(data) },
      })
    }
  }
  return result
}

function localTime(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const hourMinute = /^(\d{1,2}):([0-5]\d)(?::[0-5]\d)?$/.exec(value)
  if (hourMinute && Number(hourMinute[1]) < 24) return `${hourMinute[1].padStart(2, '0')}:${hourMinute[2]}`
  const wallTime = /^\d{4}-\d{2}-\d{2}[T ]([01]\d|2[0-3]):([0-5]\d)/.exec(value)
  if (wallTime) return `${wallTime[1]}:${wallTime[2]}`
  const instant = new Date(value)
  if (Number.isNaN(instant.getTime())) return undefined
  return `${String(instant.getHours()).padStart(2, '0')}:${String(instant.getMinutes()).padStart(2, '0')}`
}

const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function scheduleDays(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined
  const days = value.map(day => typeof day === 'string' ? weekdays.indexOf(day) : day)
  return days.every(day => typeof day === 'number' && Number.isInteger(day) && day >= 0 && day <= 6)
    ? [...new Set(days as number[])] : undefined
}

function interval(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 10080 ? value : undefined
}

function queue({ id, type, data }: LegacyEntry, warnings: string[]): LegacyRecord {
  const info = record(data.Info)
  const name = text(info.Name, id)
  const items = nested(data, 'QueueItem', warnings)
  const timers = nested(data, 'TimeSet', warnings).map(item => {
    const schedule = record(item.data.Info)
    return { id: item.id, enabled: schedule.Enabled !== false, time: localTime(schedule.Time), weekdays: scheduleDays(schedule.Days),
      validDays: schedule.Days === undefined || !!scheduleDays(schedule.Days) }
  })
  const enabledTimes = timers.filter(timer => timer.enabled)
  const schedule = enabledTimes.find(timer => timer.time && timer.validDays)
  const time = info.TimeEnabled === true ? schedule?.time : undefined
  const intervalSchedules = info.CycleEnabled === true
    ? items.map(item => record(item.data.Schedule)).filter(item => item.Enabled !== false)
    : []
  const itemInterval = interval(intervalSchedules[0]?.IntervalMinutes)
  const fallbackInterval = itemInterval !== undefined && intervalSchedules.every(item => item.Mode === 'interval' && item.IntervalMinutes === itemInterval)
    ? itemInterval : undefined
  const intervalMinutes = info.CycleEnabled === true ? interval(record(data.Cycle).IntervalMinutes) ?? fallbackInterval : undefined
  const startup = info.StartUpEnabled === true || ['Always', 'DailyFirst'].includes(String(info.StartUpMode))
  const order = items.flatMap(item => {
    const scriptId = record(item.data.Info).ScriptId
    const days = record(item.data.Schedule).Days
    const weekdays = days === undefined ? undefined : scheduleDays(days) ?? []
    return typeof scriptId === 'string' && scriptId && scriptId !== '-' ? [{ id: item.id, scriptId, weekdays }] : []
  })
  const triggers: QueueTriggers = {
    startup: info.StartUpMode === 'DailyFirst' ? 'daily-first' : startup ? 'always' : 'never',
    daily: { enabled: info.TimeEnabled === true, slots: timers.flatMap(timer => timer.time && timer.validDays
      ? [{ id: timer.id, time: timer.time, weekdays: timer.weekdays, enabled: timer.enabled }] : []) },
    interval: { enabled: intervalMinutes !== undefined, minutes: intervalMinutes ?? 60, anchor: 'start' },
  }
  if ((info.TimeEnabled === true && !time) || timers.some(timer => !timer.time || !timer.validDays) ||
    (info.CycleEnabled === true && intervalMinutes === undefined) ||
    items.some(item => {
      const days = record(item.data.Schedule).Days
      return days !== undefined && scheduleDays(days) === undefined
    })) warnings.push(`Review invalid or incomplete schedule rules for ${name}.`)
  if (info.IfScriptBeforeTask === true || info.IfScriptAfterTask === true ||
    (info.AfterAccomplish && info.AfterAccomplish !== 'NoAction')) {
    warnings.push(`Queue hooks or power actions require review for ${name}.`)
  }
  return {
    id, name, items: order, triggers,
    ...(info.ExecutionSession === 'desktop' ? { executionTarget: 'desktop-session' } : {}),
    scriptIds: order.map(item => item.scriptId),
    mode: intervalMinutes !== undefined ? 'interval' : time ? 'daily' : startup ? 'startup' : 'manual',
    ...(intervalMinutes !== undefined ? { intervalMinutes } : {}),
    ...(time ? { time, ...(schedule?.weekdays ? { weekdays: schedule.weekdays } : {}) } : {}),
    enabled: false,
    legacy: { type, schedule: { timers, timed: info.TimeEnabled === true, startOnLaunch: startup, intervalMinutes, items: order }, config: scrub(data) },
  }
}

function plan({ id, type, data }: LegacyEntry): LegacyRecord {
  const info = record(data.Info)
  return { id, name: text(info.Name, id), description: text(info.Description), legacy: { type, config: scrub(data) } }
}

export async function previewMigration(path: string, options: { includeHistory?: boolean; dataDir?: string } = {}): Promise<MigrationPreview> {
  const warnings: string[] = []
  let root: string
  try {
    root = await realpath(path)
    if (!(await stat(root)).isDirectory()) throw new Error('Expected a folder')
  } catch {
    return { scripts: [], accounts: [], queues: [], plans: [], emulators: [], games: [], history: [], warnings: ['Choose an existing AUTO-MAS installation folder.'] }
  }
  const [legacyScripts, legacyQueues, legacyPlans, legacyEmulators] = await Promise.all([
    configuration(root, 'scripts.yaml', 'ScriptConfig.json', warnings),
    configuration(root, 'queues.yaml', 'QueueConfig.json', warnings),
    configuration(root, 'plans.yaml', 'PlanConfig.json', warnings),
    configuration(root, 'emulators.yaml', 'EmulatorConfig.json', warnings),
  ])
  const emulators = legacyEmulators.map(emulatorProfile)
  const emulatorById = new Map(emulators.map(row => [row.id, row]))
  const games: LegacyRecord[] = []
  const scripts = legacyScripts.map(entry => {
    const game = gameProfile(entry, text(record(entry.data.Info).Name, entry.id))
    if (game) games.push(game)
    return script(entry, emulatorById, game)
  })
  const queues = legacyQueues.map(entry => queue(entry, warnings))
  const plans = legacyPlans.map(plan)
  const importedAccounts = accounts(legacyScripts, legacyPlans, warnings)
  const history = options.includeHistory === false ? [] : await previewHistory(root, scripts, warnings, importedAccounts, options.dataDir)
  if (scripts.length || queues.length) warnings.push('Imported scripts, accounts and schedules are disabled until reviewed.')
  if (emulators.length || games.length) warnings.push('Imported emulator and game profiles are disabled until reviewed.')
  const missingAddresses = emulators.filter(emulator => !emulator.address && !emulator.command).length
  if (missingAddresses) warnings.push(`${missingAddresses} emulator records need an ADB address. Their legacy paths were retained for review.`)
  if (!scripts.length && !queues.length && !plans.length && !emulators.length && !games.length && !history.length && !warnings.length) {
    warnings.push('No migration records were found in this folder.')
  }
  return { scripts, accounts: importedAccounts, queues, plans, emulators, games, history, warnings }
}

export function migrationBackup(preview: MigrationPreview, options: { includeHistory?: boolean } = {}) {
  const metadataOnly = (rows: LegacyRecord[]) => rows.map(row => {
    const legacy = { ...record(row.legacy) }
    delete legacy.config
    return { ...row, legacy }
  })
  return {
    format: 'cordis-mas-backup', version: 1, created: new Date().toISOString(), data: {
      scripts: metadataOnly(preview.scripts), accounts: metadataOnly(preview.accounts), queues: metadataOnly(preview.queues),
      plans: metadataOnly(preview.plans), emulators: metadataOnly(preview.emulators), games: metadataOnly(preview.games),
      runs: options.includeHistory ? metadataOnly(preview.history) : [],
    },
  }
}
