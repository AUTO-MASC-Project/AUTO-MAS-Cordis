import type { Script } from './execution.ts'
import type { EnvironmentHost } from './environment/index.ts'
import type { RunOptions, RunProcessInput } from './run-lifecycle.ts'

/** The Windows desktop session, provided as `mas.desktop-session` by the desktop-session plugin. */
export interface DesktopSession {
  /**
   * Checks only the session itself: on Windows, and connected or able to connect with a saved password. The host
   * checks the adapter and target before calling it.
   */
  ready(script: Script): void
  /** Connects the session when it is not connected yet, and resolves once programs can be started in it. */
  open(signal: AbortSignal): Promise<void>
  /** `base` with starting, finding and closing desktop programs moved into the session. Call `open` first. */
  host(base: EnvironmentHost): EnvironmentHost
  launchProcess(input: RunProcessInput, options: RunOptions): Promise<void>
  startAfterConnect<T>(id: string, start: () => Promise<T>): Promise<T>
  deferStartup(id: string, resume: () => void, fail: (reason: string) => void): (() => void) | undefined
  connect(): Promise<void>
  waiting(id: string): boolean
  cancelWaiting(id: string): boolean
}
