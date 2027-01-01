import { waitReady, sameAdbEndpoint, type EmulatorConnection } from './connection.ts'
import { runLogger } from '../logging.ts'
import type { EmulatorInstance, EmulatorPrepareContext } from './emulators.ts'

/** Instance control for drivers whose manager starts and stops numbered instances. */
export type InstanceControl = {
  status(index: string, signal: AbortSignal): Promise<EmulatorInstance>
  start(index: string, signal: AbortSignal): Promise<unknown>
  stop(index: string, signal: AbortSignal): Promise<unknown>
  connection(instance: EmulatorInstance, signal: AbortSignal): Promise<EmulatorConnection | undefined>
  /**
   * True when `start` returns as soon as the launch is requested, so readiness waits for `booted`.
   * False when `start` itself waits for the instance to boot.
   */
  requiresBooted: boolean
}

export function instanceIndex(value: unknown): string | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d{1,10}$/u.test(value))) return
  const number = Number(value)
  if (Number.isSafeInteger(number) && number >= 0 && number <= 2147483647) return String(number)
}

function sameInstance(first: EmulatorInstance | undefined, second: EmulatorInstance) {
  return !!first?.pid && first.pid === second.pid && (!first.startedAt || first.startedAt === second.startedAt)
}

/**
 * Reuses a running instance or starts it, waits until Android is ready and registers the cleanup `context.close` asks for:
 * only an instance this run started and can still identify, also one that already ran, or none.
 */
export async function prepareManagedInstance(context: EmulatorPrepareContext, control: InstanceControl): Promise<EmulatorConnection> {
  const { profile, index, host, signal, undo, options, close } = context
  const logger = runLogger(options)
  const initial = await control.status(index, signal)
  let owned: EmulatorInstance | undefined
  if (initial.running) {
    logger.info(`正在使用现有模拟器实例 ${initial.name}`)
    if (close === 'always') undo.push(async () => {
      const cleanup = AbortSignal.timeout(40000)
      if (!(await control.status(index, cleanup)).running) return
      await control.stop(index, cleanup)
      await waitReady(async () => (await control.status(index, cleanup)).running ? undefined : true, cleanup, host)
      logger.info(`已关闭模拟器实例 ${initial.name}`)
    })
  } else {
    signal.throwIfAborted()
    // A cancelled controller must not interrupt the acknowledgement of a launch it sent.
    // Until the manager confirms it, a running instance cannot safely be considered ours.
    const seconds = Number.isInteger(profile.timeoutSeconds) ? Math.max(1, Math.min(300, profile.timeoutSeconds)) : 90
    await control.start(index, AbortSignal.timeout((control.requiresBooted ? 8 : seconds + 10) * 1000))
    if (close !== 'never') undo.push(async () => {
      const cleanup = AbortSignal.timeout(40000)
      const current = await control.status(index, cleanup)
      if (!current.running) return
      if (close !== 'always' && !sameInstance(owned, current)) {
        logger.warn(`未确认模拟器实例 ${current.name} 属于本轮运行，已保留现有实例`)
        return
      }
      await control.stop(index, cleanup)
      await waitReady(async () => {
        const left = await control.status(index, cleanup)
        return left.running && sameInstance(current, left) ? undefined : true
      }, cleanup, host)
      logger.info(`已关闭模拟器实例 ${current.name}`)
    })
    const acquired = await control.status(index, AbortSignal.timeout(5000))
    if (acquired.running && acquired.pid) owned = acquired
    logger.info(`已请求启动模拟器实例 ${initial.name}`)
  }
  return waitReady(async () => {
    const current = await control.status(index, signal)
    if (owned && !sameInstance(owned, current)) throw new Error('本轮启动的模拟器实例已退出或被替换')
    if (initial.running && initial.pid && current.running && current.pid && !sameInstance(initial, current)) {
      throw new Error('准备期间模拟器进程发生变化，请重跑托管')
    }
    if (!current.running) return undefined
    if (!initial.running && current.pid) owned ??= current
    if (!current.booted && control.requiresBooted) return undefined
    const connection = await control.connection(current, signal)
    if (!connection) return undefined
    if (profile.address && !sameAdbEndpoint(profile.address, connection.address)) throw new Error('模拟器报告的 ADB 地址与配置不一致')
    options.claimAdb?.(connection.address, connection.adbServerPort)
    return await context.probeAdb(connection, signal) ? connection : undefined
  }, signal, host)
}
