import { execFile, spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { readdir, readlink } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { stopProcess } from '../execution.ts'

export type Cleanup = () => Promise<void>
export type HostProcess = { pid: number; exited(): boolean; close: Cleanup }
export type DesktopProcess = { pid: number; windowHandle?: number }
export type CommandResult = { code: number; stdout: string; stderr?: string }

/** Operating system access used while preparing a run. Tests and drivers receive the same surface. */
export type EnvironmentHost = {
  platform: NodeJS.Platform
  command(executable: string, args: string[], signal: AbortSignal, options?: { timeout?: number; env?: NodeJS.ProcessEnv }): Promise<CommandResult>
  start(executable: string, args: string[], cwd: string | undefined, signal: AbortSignal): Promise<HostProcess>
  /** Running processes of an executable: an absolute path, or a bare file name matched by image name. */
  desktop(executable: string, signal: AbortSignal): Promise<DesktopProcess[]>
  /** Ends a process and its children. Needed to close games the host did not start as a child. */
  terminate?(pid: number, signal: AbortSignal): Promise<void>
  /** Opens a link with the program registered for its protocol, see `launchUrl`. */
  openUrl?(url: string, signal: AbortSignal): Promise<void>
  /** Opens a program with a user interface as Explorer does, so Windows may ask for administrator rights. Resolves when it closes. */
  openProgram?(executable: string, signal: AbortSignal): Promise<void>
  /** Process listening on a loopback TCP port, when exactly one owns it. Windows only. */
  tcpOwner?(address: string, signal: AbortSignal): Promise<number | undefined>
  pause(ms: number, signal: AbortSignal): Promise<void>
}

export function executablePath(path: string) {
  let canonical: string
  try { canonical = realpathSync.native(path) } catch { canonical = resolve(path) }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

/** Whether a desktop executable is given only by file name, to be matched by image name. */
export function bareName(executable: string) {
  return !isAbsolute(executable) && !/[\\/]/u.test(executable)
}

/** Resource key part of a desktop executable. */
export function desktopKey(executable: string) {
  return bareName(executable) ? executable.toLowerCase() : executablePath(executable)
}

/**
 * A link that starts a game. Only protocols of installed programs: web pages, files and Windows' own `ms-` and shell links are no games.
 */
export function launchUrl(value: unknown) {
  const text = typeof value === 'string' ? value.trim() : ''
  const scheme = /^([a-z][a-z0-9+.-]{1,63}):/iu.exec(text)?.[1].toLowerCase()
  if (!scheme || text.length > 2000 || /[\s"<>\u0000-\u001f]/u.test(text)) throw new Error('请填写有效的启动链接，例如 steam://rungameid/123')
  if (/^(?:https?|ftp|file|javascript|vbscript|data|about|shell|search|search-ms|ms-.*)$/u.test(scheme)) throw new Error(`启动链接不支持 ${scheme}: 协议，请填写游戏平台的启动链接`)
  return { url: text, scheme }
}

function exec(executable: string, args: string[], signal: AbortSignal, env = process.env, timeout = 8000): Promise<CommandResult> {
  signal.throwIfAborted()
  const decode = (value: Buffer) => {
    const utf8 = value.toString('utf8')
    return process.platform === 'win32' && utf8.includes('\uFFFD') ? new TextDecoder('gb18030').decode(value) : utf8
  }
  return new Promise((resolve, reject) => {
    execFile(executable, args, { signal, windowsHide: true, shell: false, timeout, maxBuffer: 1024 * 1024, env, encoding: 'buffer' }, (error, stdout, stderr) => {
      if (signal.aborted) return reject(signal.reason)
      if (error && typeof error.code !== 'number') return reject(new Error('无法运行目标探测程序，或程序未在限定时间内退出'))
      resolve({ code: Number(error?.code ?? 0), stdout: decode(stdout), stderr: decode(stderr) })
    })
  })
}

export const host: EnvironmentHost = {
  platform: process.platform,
  command: (executable, args, signal, options) => exec(executable, args, signal, options?.env, options?.timeout),
  pause: (ms, signal) => sleep(ms, undefined, { signal }),
  async openUrl(value, signal) {
    const { url, scheme } = launchUrl(value)
    const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', [
      '$ErrorActionPreference = "Stop"',
      '$protocol = Get-Item -LiteralPath "Registry::HKEY_CLASSES_ROOT\\$env:MAS_TARGET_SCHEME" -ErrorAction SilentlyContinue',
      '$command = Get-Item -LiteralPath "Registry::HKEY_CLASSES_ROOT\\$env:MAS_TARGET_SCHEME\\shell\\open\\command" -ErrorAction SilentlyContinue',
      'if ($null -eq $protocol -or $protocol.GetValueNames() -notcontains "URL Protocol" -or $null -eq $command -or [string]::IsNullOrWhiteSpace($command.GetValue(""))) { exit 2 }',
      '$start = [System.Diagnostics.ProcessStartInfo]::new()',
      '$start.FileName = $env:MAS_TARGET_URL',
      '$start.UseShellExecute = $true',
      '$process = [System.Diagnostics.Process]::Start($start)',
      'if ($null -ne $process) { $process.Dispose() }',
    ].join('\n')], signal, { ...process.env, MAS_TARGET_URL: url, MAS_TARGET_SCHEME: scheme })
    if (result.code === 2) throw new Error(`当前 Windows 用户没有注册 ${scheme}: 协议，请确认对应的程序已安装，并在它的设置中启用链接启动`)
    if (result.code) throw new Error(`Windows 无法打开 ${scheme}: 链接，请检查对应程序的安装和协议注册`)
  },
  async openProgram(executable, signal) {
    if (process.platform !== 'win32') throw new Error('图形安装程序只能在 Windows 上打开')
    const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      '$ErrorActionPreference = "Stop"',
      '$start = [System.Diagnostics.ProcessStartInfo]::new()',
      '$start.FileName = $env:MAS_PROGRAM',
      '$start.WorkingDirectory = [System.IO.Path]::GetDirectoryName($env:MAS_PROGRAM)',
      '$start.UseShellExecute = $true',
      // 1223: the user declined the request for administrator rights.
      'try { $process = [System.Diagnostics.Process]::Start($start) } catch { if ($_.Exception.GetBaseException().NativeErrorCode -eq 1223) { exit 3 }; exit 2 }',
      'if ($null -ne $process) { $process.WaitForExit() }',
    ].join('\n')], signal, { ...process.env, MAS_PROGRAM: executable }, 0)
    if (result.code === 3) throw new Error('没有打开安装程序：未允许管理员权限')
    if (result.code) throw new Error('Windows 无法打开安装程序')
  },
  async tcpOwner(address, signal) {
    const endpoint = /^127\.0\.0\.1:(\d{1,5})$/u.exec(address)
    if (process.platform !== 'win32' || !endpoint) return undefined
    const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$p=@(Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort ([int]$env:MAS_TARGET_VM_PORT) -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique); if ($p.Count -eq 1) { $p[0] }'],
    signal, { ...process.env, MAS_TARGET_VM_PORT: endpoint[1] })
    const pid = Number(result.stdout.trim())
    return result.code === 0 && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
  },
  async start(executable, args, cwd, signal) {
    signal.throwIfAborted()
    // Games and emulators are foreground programs; windowsHide would also hide their main window.
    const child = spawn(executable, args, { cwd, shell: false, windowsHide: false, detached: process.platform !== 'win32', stdio: 'ignore' })
    const finished = new Promise<void>(resolve => child.once('close', () => resolve()))
    const acquired = await new Promise<boolean>(resolve => {
      child.once('spawn', () => resolve(true))
      child.once('error', () => resolve(false))
    })
    if (!acquired || !child.pid) throw new Error('无法启动目标进程，请检查前台可执行文件和工作目录')
    const close = async () => {
      stopProcess(child)
      const deadline = new AbortController()
      try {
        await Promise.race([finished, sleep(6500, undefined, { signal: deadline.signal }).then(() => { throw new Error('已请求停止目标进程，但未确认退出') })])
      } finally { deadline.abort() }
    }
    if (signal.aborted) {
      try { await close() } finally { signal.throwIfAborted() }
    }
    return { pid: child.pid, exited: () => child.exitCode !== null || child.signalCode !== null, close }
  },
  async terminate(pid, signal) {
    if (process.platform === 'win32') {
      const result = await exec('taskkill.exe', ['/PID', String(pid), '/T', '/F'], signal)
      // 128: the process has already exited.
      if (result.code && result.code !== 128) throw new Error(`无法结束进程 ${pid}。程序以管理员身份运行时，MASuzuran 也需要以管理员身份运行`)
      return
    }
    try { process.kill(pid, 'SIGTERM') } catch { /* already exited */ }
  },
  async desktop(executable, signal) {
    const byName = bareName(executable)
    const matches = (image: string) => byName ? basename(image).toLowerCase() === executable.toLowerCase() : executablePath(image) === executablePath(executable)
    if (process.platform === 'win32') {
      const expected = byName ? executable : executablePath(executable)
      const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
        '$ErrorActionPreference = "Stop"',
        '$wanted = $env:MAS_TARGET_IMAGE_NAME',
        // Programs in the Windows desktop session belong to runs there; their windows cannot be reached from here.
        '$session = [Diagnostics.Process]::GetCurrentProcess().SessionId',
        '$rows = @(Get-Process | Where-Object { $_.SessionId -eq $session } | ForEach-Object { try { $image = $_.Path; if (!$image) { if ($_.ProcessName -ieq [IO.Path]::GetFileNameWithoutExtension($wanted)) { [pscustomobject]@{ pid = $_.Id; image = ""; windowHandle = [int64]$_.MainWindowHandle } } } else { $leaf = [IO.Path]::GetFileName($image); if ($leaf -ieq $wanted -or $leaf -match "~[0-9]+") { [pscustomobject]@{ pid = $_.Id; image = $image; windowHandle = [int64]$_.MainWindowHandle } } } } catch {} })',
        'ConvertTo-Json -InputObject $rows -Compress',
      ].join('\n')], signal, { ...process.env, MAS_TARGET_IMAGE_NAME: basename(expected) })
      if (result.code !== 0) throw new Error('无法检查 Windows 游戏进程')
      const rows = JSON.parse(result.stdout.replace(/^\uFEFF/, '')) as (DesktopProcess & { image: string })[]
      // Windows hides the path of a program running as administrator from one that does not; its name is all there is to go by.
      return rows.filter(item => Number.isSafeInteger(item.pid) && typeof item.image === 'string' && (!item.image || matches(item.image)))
        .map(({ pid, windowHandle }) => ({ pid, windowHandle }))
    }
    if (process.platform !== 'linux') throw new Error('当前主机不支持桌面进程探测')
    const found: DesktopProcess[] = []
    const expected = executablePath(executable)
    for (const pid of await readdir('/proc')) {
      signal.throwIfAborted()
      if (!/^\d+$/.test(pid)) continue
      const path = await readlink(`/proc/${pid}/exe`).catch(() => undefined)
      if (path && (byName ? matches(path) : path === expected)) found.push({ pid: Number(pid) })
    }
    return found
  },
}

export function timed(signal: AbortSignal, seconds: number) {
  return AbortSignal.any([signal, AbortSignal.timeout((Number.isInteger(seconds) && seconds > 0 ? Math.min(seconds, 300) : 90) * 1000)])
}
