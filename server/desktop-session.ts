import type { Script } from './execution.ts'
import type { RunOptions, RunProcessInput } from './run-lifecycle.ts'

/** The Windows desktop session, provided as `mas.desktop-session` by the desktop-session plugin. */
export interface DesktopSession {
  /** Checks only the session itself (connected, on Windows). The host checks the adapter and target before calling it. */
  ready(script: Script): void
  launchProcess(input: RunProcessInput, options: RunOptions): Promise<void>
  startAfterConnect<T>(id: string, start: () => Promise<T>): Promise<T>
  deferStartup(id: string, resume: () => void, fail: (reason: string) => void): (() => void) | undefined
  connect(): Promise<void>
  waiting(id: string): boolean
  cancelWaiting(id: string): boolean
}
