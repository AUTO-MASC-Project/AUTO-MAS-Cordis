import type { EnvironmentHost } from './host.ts'

/** ADB target handed to the script. `adbServerPort` selects a private ADB server, as ModAVD uses. */
export type EmulatorConnection = { address: string; adbPath: string; adbServerPort?: number }

export function isTcp(address: string) {
  return /^(?:[\w.-]+|\[[\dA-Fa-f:]+\]):\d{1,5}$/.test(address)
}

export function sameAdbEndpoint(first: string, second: string) {
  const normalize = (value: string) => value.toLowerCase().replace(/^(?:localhost|\[::1\]):/u, '127.0.0.1:')
  return normalize(first) === normalize(second)
}

export function checkedAdb(address: string) {
  if (!/^[\w.:\[\]-]{1,256}$/.test(address) || address.startsWith('-')) throw new Error('请输入有效的 ADB 设备序列号或地址')
  return address
}

export function adbEnvironment(port: number | undefined) {
  if (port === undefined) return undefined
  return { ADB_SERVER_SOCKET: `tcp:127.0.0.1:${port}`, ANDROID_ADB_SERVER_ADDRESS: '127.0.0.1', ANDROID_ADB_SERVER_PORT: String(port) }
}

export async function waitReady<T>(read: () => Promise<T | undefined>, signal: AbortSignal, runtime: Pick<EnvironmentHost, 'pause'>,
  owned?: { exited(): boolean }): Promise<T> {
  for (;;) {
    signal.throwIfAborted()
    if (owned?.exited()) throw new Error('启动程序提前退出，请直接配置可跟踪的前台可执行文件')
    const result = await read()
    signal.throwIfAborted()
    if (result !== undefined) return result
    await runtime.pause(500, signal)
  }
}
