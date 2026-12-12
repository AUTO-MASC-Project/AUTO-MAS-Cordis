import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { extname } from 'node:path'
import { createInterface } from 'node:readline'
import { stopProcess } from './execution.ts'

export type UserScriptCommand = { command: string; args: string[] }

/**
 * Picks a launcher by file suffix, as the original did.
 * `.bat`/`.cmd`/`.ps1` and opening by the default program only exist on Windows, so elsewhere they are refused.
 */
export function userScriptCommand(path: string, platform: NodeJS.Platform = process.platform): UserScriptCommand {
  const suffix = extname(path).toLowerCase()
  const windows = platform === 'win32'
  switch (suffix) {
    case '.bat': case '.cmd':
      if (!windows) throw new Error('批处理脚本只能在 Windows 上运行')
      return { command: 'cmd.exe', args: ['/c', path, 'admin'] }
    case '.ps1':
      if (!windows) return { command: 'pwsh', args: ['-NoProfile', '-File', path] }
      return { command: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path] }
    case '.py': return { command: windows ? 'python' : 'python3', args: [path] }
    case '.js': case '.mjs': return { command: 'node', args: [path] }
    case '.sh': return { command: 'bash', args: [path] }
    case '.exe': case '': return { command: path, args: [] }
    default:
      // Anything else is opened with whatever program the system associates with it.
      if (windows) return { command: 'cmd.exe', args: ['/c', 'start', '""', path] }
      return { command: platform === 'darwin' ? 'open' : 'xdg-open', args: [path] }
  }
}

export type UserScriptOptions = { signal: AbortSignal; log: (line: string) => void; timeoutMs?: number }

/**
 * Runs a user's script and waits for it. A failing script never throws: the caller only learns the message,
 * because the original treated these scripts as optional extras. Cancelling still stops it.
 * Returns an error message, or undefined when the script ran cleanly.
 */
export async function runUserScript(path: string | undefined, label: string, options: UserScriptOptions): Promise<string | undefined> {
  const target = path?.trim()
  if (!target) return undefined
  if (!existsSync(target)) return `${label}不存在：${target}`
  let spec: UserScriptCommand
  try { spec = userScriptCommand(target) } catch (error) { return `${label}无法运行：${error instanceof Error ? error.message : String(error)}` }
  const { signal, log, timeoutMs = 600_000 } = options
  signal.throwIfAborted()
  log(`${label}开始：${target}`)
  const child = spawn(spec.command, spec.args, { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
  for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream }).on('line', line => log(`[${label}] ${line}`))
  const stop = () => stopProcess(child)
  signal.addEventListener('abort', stop, { once: true })
  const timer = setTimeout(stop, timeoutMs)
  timer.unref()
  try {
    const message = await new Promise<string | undefined>(resolve => {
      child.once('error', error => resolve(`${label}无法启动：${error.message}`))
      child.once('close', code => resolve(signal.aborted ? undefined : code === 0 ? undefined
        : `${label}失败（退出码 ${code ?? '被终止'}${code === null ? '，可能已超过 ' + timeoutMs / 1000 + ' 秒' : ''}）`))
    })
    signal.throwIfAborted()
    if (!message) log(`${label}完成`)
    return message
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
}
