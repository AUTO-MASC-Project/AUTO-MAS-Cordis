import { execFile, spawn } from 'node:child_process'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { runProcess, type Script } from './execution.ts'
import type { RunOptions } from './run-lifecycle.ts'
import type { Input } from './ui.ts'

/**
 * Checks, start and log following of a script's own Windows program (docs/adapter-contract.md §3.1). Shared by the
 * adapters; they only describe what the log lines mean.
 */

/** The log files of the program. Only lines written after the start are read; new and rotated files are picked up. */
export type LogFiles = {
  directory: string
  filenames: Pick<RegExp, 'test'>
}

export const windowsOnly = () => process.platform === 'win32' ? undefined : '此执行器需要 Windows 桌面会话'

export function optionalText(input: Input, key: string): string {
  const value = input[key]
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string' || /[\u0000-\u001f]/u.test(value)) throw new Error(`${key} 必须是单行文本`)
  return value.trim()
}

export function requiredText(input: Input, key: string, label: string): string {
  const value = optionalText(input, key)
  if (!value) throw new Error(`请填写${label}`)
  return value
}

export function configName(value: string, label: string): string {
  if (!value || value.startsWith('-') || value.endsWith('.') || /[/\\:*?"<>|]/u.test(value)) {
    throw new Error(`${label}必须是配置名称`)
  }
  return value
}

export async function existingPath(path: string, label: string, directory = false): Promise<string> {
  if (!isAbsolute(path)) throw new Error(`${label}必须是绝对路径`)
  const resolved = await realpath(path).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error(`${label}不存在`)
    throw error
  })
  const info = await stat(resolved)
  if (directory ? !info.isDirectory() : !info.isFile()) throw new Error(`${label}类型有误`)
  return resolved
}

export async function assertWindowsProgramIdle(command: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const pidList = await new Promise<string>((resolve, reject) => execFile('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command', [
      '$ErrorActionPreference = "Stop"',
      '$name = [System.IO.Path]::GetFileNameWithoutExtension($env:MAS_NATIVE_PROGRAM)',
      'Get-Process | Where-Object { $_.ProcessName -eq $name -and (!$_.Path -or $_.Path -eq $env:MAS_NATIVE_PROGRAM) } | Select-Object -ExpandProperty Id',
    ].join('\n'),
  ], { env: { ...process.env, MAS_NATIVE_PROGRAM: command }, windowsHide: true, signal, timeout: 8000 }, (error, stdout) => {
    if (error) reject(new Error(`无法检查 ${basename(command)} 是否已打开`, { cause: error }))
    else resolve(stdout)
  }))
  if (pidList.trim()) throw new Error(`请先关闭正在运行的 ${basename(command)}`)
}

export async function openNativeEditor(command: string, cwd: string, close?: () => void) {
  const unavailable = windowsOnly()
  if (unavailable) throw new Error(unavailable)
  await assertWindowsProgramIdle(command, AbortSignal.timeout(10_000))
  const process = spawn(command, [], { cwd, detached: true, stdio: 'ignore', shell: false })
  if (close) process.once('close', close)
  await new Promise<void>((resolve, reject) => {
    process.once('spawn', resolve)
    process.once('error', reject)
  })
  process.unref()
}

type LogCursor = { id: string; offset: number; decoder: StringDecoder; partial: string }

async function followLogs(spec: LogFiles, consume: (line: string) => void) {
  const cursors = new Map<string, LogCursor>()

  async function scan(baseline: boolean) {
    const entries = await readdir(spec.directory, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !spec.filenames.test(entry.name)) continue
      const handle = await open(join(spec.directory, entry.name), 'r').catch(error => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      if (!handle) continue
      try {
        const { dev, ino, size } = await handle.stat()
        const id = `${dev}:${ino}`
        const previous = cursors.get(entry.name)
        const cursor = previous?.id === id && previous.offset <= size ? previous : {
          id, offset: baseline ? size : 0, decoder: new StringDecoder('utf8'), partial: '',
        }
        cursors.set(entry.name, cursor)
        const buffer = Buffer.allocUnsafe(64 * 1024)
        while (cursor.offset < size) {
          const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - cursor.offset), cursor.offset)
          if (!bytesRead) break
          cursor.offset += bytesRead
          const lines = (cursor.partial + cursor.decoder.write(buffer.subarray(0, bytesRead))).split('\n')
          cursor.partial = (lines.pop() ?? '').slice(-16000)
          for (const line of lines) consume(line.replace(/\r$/u, ''))
        }
      } finally {
        await handle.close()
      }
    }
  }

  await scan(true)
  return async (final = false) => {
    await scan(false)
    if (final) for (const cursor of cursors.values()) {
      const remainder = cursor.partial + cursor.decoder.end()
      if (remainder) consume(remainder.replace(/\r$/u, ''))
    }
  }
}

export type NativeObservation = {
  /** A program may print a line and also write it to its log file; count such lines from one `source` only. */
  consume(line: string, source: 'process' | 'file'): void
  readonly complete: boolean
  /** A fatal line was seen: stop the process now instead of waiting for it or for the host timeout. */
  readonly failed?: boolean
  /** Decides the outcome after the last line: throw to fail the run. No `processError` when the host stopped the process itself. */
  finish(processError?: unknown): void
}

export type ObserveOptions = {
  /** Stop the process this long after the log reports completion. `true` means 1.5 seconds. */
  closeOnCompletion?: boolean | number
  /** After the launched process exits, keep reading the log while this reports that the real worker still runs. */
  linger?: (signal: AbortSignal) => Promise<boolean>
}

export async function runObservedProcess(script: Script, options: RunOptions, files: LogFiles, observation: NativeObservation, { closeOnCompletion = false, linger }: ObserveOptions = {}) {
  const grace = closeOnCompletion === true ? 1500 : closeOnCompletion === false ? undefined : closeOnCompletion
  let completedAt: number | undefined
  const completion = new AbortController()
  const signal = AbortSignal.any([options.signal, completion.signal])
  const consume = (line: string, source: 'process' | 'file') => {
    options.log(line)
    observation.consume(line, source)
    if (observation.complete) completedAt ??= Date.now()
    if (observation.failed && !completion.signal.aborted) completion.abort(new Error('上游任务已失败'))
  }
  const scan = await followLogs(files, line => consume(line, 'file'))
  let pending: Promise<void> | undefined
  let logError: unknown
  const interval = setInterval(() => {
    if (pending || logError) return
    pending = scan().then(() => {
      if (grace !== undefined && completedAt !== undefined && Date.now() - completedAt >= grace && !completion.signal.aborted) {
        completion.abort(new Error('上游任务已结束'))
      }
    }).catch(error => { logError = error }).finally(() => { pending = undefined })
  }, 500)
  let processError: unknown
  try {
    await runProcess(script, { ...options, signal, log: line => consume(line, 'process') })
    if (linger) while (!signal.aborted && !observation.complete && !observation.failed && !logError && await linger(signal)) {
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
  } catch (error) {
    processError = error
  } finally {
    clearInterval(interval)
    await pending
  }
  options.signal.throwIfAborted()
  if (logError) throw logError
  await scan(true)
  observation.finish(processError === completion.signal.reason ? undefined : processError)
}
