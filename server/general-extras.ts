import { spawn } from 'node:child_process'
import { cp, mkdtemp, open, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Adapter, Script } from './execution.ts'
import type { RunOptions } from './run-lifecycle.ts'
import { optionalText } from './adapters.ts'

/** Extra abilities of the general script that need a file or process outside the one it launches. */
export type GeneralExtras = { configPath?: string; logPath?: string; trackProcess?: string }

export function generalExtras(input: Record<string, unknown>): GeneralExtras {
  const text = (key: string, label: string) => {
    const value = optionalText(input[key])
    if (value.length > 1000 || /[\r\n]/u.test(value)) throw new Error(`${label}必须是 1000 字符以内的单行路径`)
    return value || undefined
  }
  const trackProcess = optionalText(input.trackProcess)
  if (trackProcess && !/^[\w .()-]{1,100}$/u.test(trackProcess)) throw new Error('追踪进程只能填写进程名，例如 game.exe')
  return { configPath: text('configPath', '配置文件路径'), logPath: text('logPath', '日志文件路径'), trackProcess: trackProcess || undefined }
}

const exists = (path: string) => stat(path).then(() => true, () => false)

/**
 * Swaps an account's own configuration into the script's configuration path for the run.
 * The original content is kept aside and put back afterwards; whatever the script changed is saved back to the account source.
 * `source` and `target` may both be files or both be folders.
 */
async function withAccountConfig(target: string, source: string, log: (line: string) => void, run: () => Promise<void>) {
  if (!(await exists(source))) throw new Error(`账号配置不存在：${source}`)
  const keep = await mkdtemp(join(tmpdir(), 'mas-general-config-'))
  const backup = join(keep, 'original')
  const hadTarget = await exists(target)
  try {
    if (hadTarget) await cp(target, backup, { recursive: true })
    await rm(target, { recursive: true, force: true })
    await cp(source, target, { recursive: true })
    log(`已载入账号配置：${source}`)
    try { await run() } finally {
      // Keep what the script wrote as the account's configuration for next time, then restore the shared one.
      try { await rm(source, { recursive: true, force: true }); await cp(target, source, { recursive: true }); log('账号配置已保存') }
      catch (error) { log(`账号配置保存失败：${error instanceof Error ? error.message : String(error)}`) }
    }
  } finally {
    await rm(target, { recursive: true, force: true }).catch(() => {})
    if (hadTarget) await cp(backup, target, { recursive: true }).catch(() => {})
    await rm(keep, { recursive: true, force: true }).catch(() => {})
  }
}

/** Follows a log file the program writes instead of stdout. Starts at the current end, so old lines are not replayed. */
function followLog(path: string, log: (line: string) => void, signal: AbortSignal): () => Promise<void> {
  let position = 0
  let rest = ''
  let busy: Promise<void> = Promise.resolve()
  const read = async () => {
    const handle = await open(path, 'r').catch(() => undefined)
    if (!handle) return
    try {
      const { size } = await handle.stat()
      if (size < position) position = 0
      if (size === position) return
      const buffer = Buffer.alloc(Math.min(size - position, 1 << 20))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
      position += bytesRead
      const lines = (rest + buffer.subarray(0, bytesRead).toString('utf8')).split(/\r?\n/u)
      rest = lines.pop() ?? ''
      for (const line of lines) if (line) log(line)
    } finally { await handle.close() }
  }
  const tick = () => { busy = busy.then(read).catch(() => {}) }
  void stat(path).then(info => { position = info.size }, () => { position = 0 }).then(() => {
    if (!signal.aborted) timer = setInterval(tick, 500)
  })
  let timer: ReturnType<typeof setInterval> | undefined
  return async () => { clearInterval(timer); tick(); await busy; if (rest) log(rest) }
}

function processRunning(name: string): Promise<boolean> {
  return new Promise(resolve => {
    const [command, args] = process.platform === 'win32' ? ['tasklist.exe', ['/FI', `IMAGENAME eq ${name}`, '/FO', 'CSV', '/NH']]
      : ['pgrep', ['-x', name]] as const
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.once('error', () => resolve(false))
    child.once('close', code => resolve(process.platform === 'win32' ? out.toLowerCase().includes(name.toLowerCase()) : code === 0))
  })
}

function killProcess(name: string) {
  const [command, args] = process.platform === 'win32' ? ['taskkill.exe', ['/IM', name, '/F', '/T']] : ['pkill', ['-x', name]] as const
  spawn(command, args, { windowsHide: true, stdio: 'ignore' }).once('error', () => {})
}

/** After the launched program exits, wait for a named process it left behind, and end it if the run is cancelled. */
async function trackUntilGone(name: string, options: RunOptions) {
  options.log(`等待进程「${name}」结束`)
  while (await processRunning(name)) {
    if (options.signal.aborted) { killProcess(name); options.signal.throwIfAborted() }
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  options.log(`进程「${name}」已结束`)
}

export async function withGeneralExtras(script: Script, options: RunOptions, dispatch: Adapter): Promise<void> {
  const config = script.adapterConfig && typeof script.adapterConfig === 'object' ? script.adapterConfig as Record<string, unknown> : script as unknown as Record<string, unknown>
  const { configPath, logPath, trackProcess } = generalExtras(config)
  const account = script.accountConfig && typeof script.accountConfig === 'object' ? script.accountConfig as Record<string, unknown> : {}
  const source = optionalText(account.configSource)
  if (!configPath && !logPath && !trackProcess) return dispatch(script, options)
  const run = async () => {
    const stopFollowing = logPath ? followLog(logPath, options.log, options.signal) : undefined
    try {
      await dispatch(script, options)
      if (trackProcess) await trackUntilGone(trackProcess, options)
    } finally { await stopFollowing?.() }
  }
  if (configPath && source) return withAccountConfig(configPath, source, options.log, run)
  return run()
}
