import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, win32 } from 'node:path'
import type { EmulatorDiscoveryRules, EmulatorInstance, EmulatorProfile } from './emulators.ts'
import type { EnvironmentHost } from './host.ts'

export type DiscoveredEmulator = {
  id: string
  name: string
  kind: string
  command?: string
  address?: string
  instanceIndex?: number
  source: string
  version?: string
  status: string
}

type Location = { path: string; source: string }
type DiscoveryDriver = { rules?: EmulatorDiscoveryRules; list(command: string, signal: AbortSignal): Promise<EmulatorInstance[]> }

export function emulatorIdentity(profile: Pick<EmulatorProfile, 'kind' | 'command' | 'address' | 'instanceIndex'>) {
  if (profile.kind === 'adb') return `adb:${profile.address?.toLowerCase()}`
  const command = profile.command ? win32.normalize(profile.command).toLowerCase() : ''
  return `${profile.kind}:${command}:${profile.instanceIndex ?? '*'}`
}

function candidate(profile: Omit<DiscoveredEmulator, 'id'>): DiscoveredEmulator {
  return { id: createHash('sha256').update(emulatorIdentity(profile)).digest('hex'), ...profile }
}

// Keywords and executable names arrive as JSON in environment variables, never inside the script text.
const collectLocations = [
  '$ErrorActionPreference = "SilentlyContinue"',
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '$keywords = @(ConvertFrom-Json $env:MAS_DISCOVERY_KEYWORDS)',
  '$commands = @(ConvertFrom-Json $env:MAS_DISCOVERY_COMMANDS)',
  'function Test-Keyword([string]$value) { foreach ($word in $keywords) { if ($value -and $value.IndexOf($word, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true } }; return $false }',
  '$rows = [Collections.Generic.List[object]]::new()',
  'foreach ($root in @("HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall", "HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall", "HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall")) {',
  '  foreach ($entry in (Get-ItemProperty "$root\\*")) {',
  '    if (-not (Test-Keyword $entry.DisplayName)) { continue }',
  '    if ($entry.InstallLocation) { $rows.Add(@{path=$entry.InstallLocation;source="Windows 安装记录"}) }',
  '    if ($entry.DisplayIcon -match "^\\x22?([^\\x22]+?\\.exe)(?:\\x22|,|$)") { $rows.Add(@{path=[IO.Path]::GetDirectoryName($Matches[1]);source="Windows 安装记录"}) }',
  '  }',
  '}',
  'foreach ($item in (Get-Process | Where-Object { Test-Keyword $_.ProcessName })) {',
  '  if ($item.Path) { $rows.Add(@{path=[IO.Path]::GetDirectoryName($item.Path);source="运行进程"}) }',
  '}',
  'if ($commands.Count) { foreach ($command in (Get-Command $commands -ErrorAction SilentlyContinue)) {',
  '  if ($command.Source) { $rows.Add(@{path=[IO.Path]::GetDirectoryName($command.Source);source="PATH"}) }',
  '} }',
  'ConvertTo-Json -InputObject @($rows.ToArray()) -Compress',
].join('\n')

async function file(path: string) {
  try { return (await stat(path)).isFile() ? await realpath(path) : undefined }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}

async function windowsLocations(host: EnvironmentHost, rules: EmulatorDiscoveryRules[], signal: AbortSignal): Promise<Location[]> {
  const keywords = [...new Set(rules.flatMap(rule => rule.keywords))]
  const commands = [...new Set(rules.flatMap(rule => rule.commands.map(command => win32.basename(command))))]
  const result = await host.command('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', collectLocations], signal, {
    env: { ...process.env, MAS_DISCOVERY_KEYWORDS: JSON.stringify(keywords), MAS_DISCOVERY_COMMANDS: JSON.stringify(commands) },
  })
  if (result.code) throw new Error('无法读取 Windows 模拟器安装记录')
  const found: unknown = JSON.parse(result.stdout.replace(/^\uFEFF/u, '') || '[]')
  if (!Array.isArray(found)) throw new Error('Windows 未返回有效安装记录')
  const locations = found.filter((item): item is Location => typeof item?.path === 'string' && typeof item?.source === 'string')
  const commonRoots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA, process.env.SystemDrive].filter(Boolean) as string[]
  for (const root of commonRoots) for (const name of new Set(rules.flatMap(rule => rule.roots))) {
    locations.push({ path: join(root.endsWith(':') ? `${root}\\` : root, name), source: '常用安装位置' })
  }
  return locations
}

/** Finds installed emulator managers through their drivers and plain ADB devices through `adb devices`. */
export async function discoverEmulators(host: EnvironmentHost, drivers: ReadonlyMap<string, DiscoveryDriver>, signal: AbortSignal) {
  const rows = new Map<string, DiscoveredEmulator>()
  const warnings: string[] = []
  const installed = new Map<string, { kind: string; command: string; source: string }>()
  const searchable = [...drivers].filter((entry): entry is [string, DiscoveryDriver & { rules: EmulatorDiscoveryRules }] => !!entry[1].rules)
  if (host.platform === 'win32' && searchable.length) {
    try {
      for (const location of await windowsLocations(host, searchable.map(([, driver]) => driver.rules), signal)) {
        const path = location.path.trim().replace(/^"|"$/gu, '')
        if (!isAbsolute(path)) continue
        for (const [kind, driver] of searchable) {
          // A directory reached through PATH or a process can already be the folder holding the manager.
          const children = [...driver.rules.commands, ...driver.rules.commands.map(command => win32.basename(command))]
          for (const child of new Set(children)) {
            const command = await file(join(path, child))
            if (!command) continue
            installed.set(emulatorIdentity({ kind, command }), { kind, command, source: location.source })
            break
          }
        }
      }
    } catch (error) {
      signal.throwIfAborted()
      warnings.push(error instanceof Error ? error.message : String(error))
    }
  }
  await Promise.all([...installed.values()].slice(0, 40).map(async ({ kind, command, source }) => {
    try {
      const instances = await drivers.get(kind)!.list(command, signal)
      for (const instance of instances) {
        const row = candidate({ kind, command, source, instanceIndex: Number(instance.index), name: instance.name, address: instance.address,
          status: instance.running ? '在线' : '已关机', version: instance.version })
        rows.set(row.id, row)
      }
      if (!instances.length) {
        const row = candidate({ kind, command, source, name: dirname(command), status: '已安装，无实例' })
        rows.set(row.id, row)
      }
    } catch (error) {
      signal.throwIfAborted()
      warnings.push(`${command}：${error instanceof Error ? error.message : String(error)}`)
    }
  }))
  try {
    const result = await host.command('adb', ['devices', '-l'], signal)
    if (result.code) throw new Error('ADB 设备列表读取失败')
    const managedAddresses = new Set([...rows.values()].map(row => row.address?.toLowerCase()))
    for (const line of result.stdout.split(/\r?\n/u)) {
      const match = /^([\w.:\[\]-]{1,256})\s+(device|offline|unauthorized)(?:\s|$)/u.exec(line)
      if (!match || match[1].startsWith('-') || managedAddresses.has(match[1].toLowerCase())) continue
      const row = candidate({ kind: 'adb', source: '本机 ADB', name: match[1], address: match[1],
        status: { device: '在线', offline: '离线', unauthorized: '未授权' }[match[2]]! })
      rows.set(row.id, row)
    }
  } catch (error) {
    signal.throwIfAborted()
    warnings.push(error instanceof Error ? error.message : 'ADB 设备列表读取失败')
  }
  return { rows: [...rows.values()].sort((left, right) => left.kind.localeCompare(right.kind) || left.name.localeCompare(right.name)), warnings }
}
