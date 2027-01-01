import type { TargetClose } from './adapters.ts'
import type { GameIdentity } from './environment/game-catalog.ts'
import type { Adapter, Script } from './execution.ts'
import type { RunCredentials } from './field-secrets.ts'
import type { RunLogger, SystemLogger } from './logging.ts'
import type { ManagedFiles } from './managed-files.ts'
import type { RunPolicy } from './run-policy.ts'
import type { WorkflowContext } from './workflow-model.ts'
import type { RunNotice } from './notifications/types.ts'

export type RunOutcome = 'success' | 'error' | 'cancelled'
export const runPhases = ['prepare-game', 'start-script', 'complete-script', 'finish-task'] as const
export type RunPhase = typeof runPhases[number]
export type RunStage = RunPhase | 'emulator' | 'game' | 'installation' | 'adapter-task'
export type RunStageStatus = 'started' | 'completed' | 'failed' | 'skipped' | 'delegated' | 'cancelled'
export const runStageLabels: Record<RunStage, string> = {
  'prepare-game': '准备模拟器和游戏', 'start-script': '启动脚本', 'complete-script': '完成脚本', 'finish-task': '结束任务',
  emulator: '模拟器', game: '游戏', installation: '更新脚本程序', 'adapter-task': '专项任务',
}
export const runStageStatusLabels: Record<RunStageStatus, string> = {
  started: '开始', completed: '完成', failed: '失败', skipped: '跳过', delegated: '上游托管', cancelled: '已取消',
}
export type ReportStage = (stage: RunStage, status: RunStageStatus, message?: string) => void

export type RunStageEvent = {
  runId: string
  scriptId: string
  adapter: string
  sequence: number
  stage: RunStage
  taskLabel?: string
  /** Stable key of an adapter-task, see AdapterTaskEvent.id. */
  taskId?: string
  progress?: TaskProgressValue
  detail?: TaskDetail
  status: RunStageStatus
  at: string
  message?: string
  workflow?: Readonly<WorkflowContext>
}

export type RunOptions = {
  signal: AbortSignal
  /** The script's own output. It only goes to the run history. */
  log: (line: string) => void
  /** What MASuzuran itself has to say, with a level: goes to the run history and the system log (docs/contracts/logging.md). Read it with `runLogger(options)`. */
  logger?: RunLogger
  report?: ReportStage
  started?: (message?: string) => void
  output?: (value: unknown) => void
  /** Reports one adapter action. Invalid events are dropped and logged. Optional so old hosts and tests keep working. */
  task?: (event: AdapterTaskEvent) => void
  /** Reports how the run ended. The last valid call wins. Throws on an invalid report. */
  result?: (report: RunResult) => void
  /** Sends a notice while the script is still running (docs/contracts/notifications.md). Deduplicated by kind and instance, capped per run. */
  notice?: (notice: RunNotice) => void
  launchProcess?: (input: RunProcessInput, options: RunOptions) => Promise<void>
  /** Writes into the script's own folder, undone when the run ends. Present for adapters declaring `isolation.mode: 'managed'`. */
  files?: ManagedFiles
  /** Password fields of the script and account, revealed on demand and masked in this run's output. Provided by `adapterFeature`. */
  credentials?: RunCredentials
  /** The launch target the host resolved and prepared. Always set by the host; `{ kind: 'other' }` when nothing is selected. */
  target?: RunTarget
}

export type RunProcessInput = Pick<Script, 'command' | 'args' | 'cwd' | 'env'> & { stdin?: string }

/** An ADB device prepared for the run. `env` points every process at the same ADB server when it is not the default one. */
export type AdbEndpoint = { serial: string; adbPath: string; serverPort?: number; env?: Record<string, string> }
/** A game process: `started` is false when the host borrowed one that was already running. */
export type TargetProcess = { pid?: number; windowHandle?: number; started: boolean }

/** The prepared target handed to the adapter as `options.target`, see docs/contracts/targets.md §2.5. */
export type RunTarget =
  | { kind: 'other' }
  | { kind: 'emulator'; adb: AdbEndpoint
      emulator?: { id: string; name: string; driver: string; instance?: string }
      app?: { gameId: string; name: string; packageName?: string; activity?: string; identity?: GameIdentity; started: boolean } }
  | { kind: 'pc'; launch: 'host' | 'script'; close: TargetClose
      game: { id: string; name: string; launcher: 'exe' | 'starward' | 'url'; executable?: string; args: string[]; cwd?: string
        windowExecutable?: string; installPath?: string; gameBiz?: string; url?: string; identity?: GameIdentity }
      process?: TargetProcess }
  | { kind: 'cloud'; launch: 'host' | 'script'; close: TargetClose
      game: { id: string; name: string; service: string; executable?: string; args: string[]; identity?: GameIdentity }
      process?: TargetProcess; session?: Record<string, unknown> }

export type PreparedTargets = { script: Script; target: RunTarget; close: (outcome: RunOutcome) => Promise<void> }
export type TargetRunOptions = Pick<RunOptions, 'signal' | 'log' | 'logger' | 'report'> & {
  claimAdb?: (address: string, serverPort?: number) => void
  /** Set for `beforeLaunch` when the game starts inside the Windows desktop session. */
  executionTarget?: 'desktop-session'
}

export type RunnerLifecycle = {
  /** The system log of a source: an adapter ID, or `execution` for the runner itself. */
  logger?: (source: string) => SystemLogger
  taskLogParser?: (adapter: string) => TaskLogParser | undefined
  /** Defaults for attempts and idle minutes when the script leaves them unset. */
  runDefaults?: (adapter: string) => Partial<RunPolicy> | undefined
  logObserver?: (adapter: string) => ((script: Readonly<Script>) => LogObserver) | undefined
  notice?: (event: RunNoticeEvent) => void
  startsPaused?: () => boolean
  snapshot?: (script: Script) => Script
  resourceKeys?: (script: Script) => string[]
  prepare?: (script: Script, options: TargetRunOptions) => Promise<PreparedTargets>
  execute?: (script: Script, options: RunOptions, adapter: Adapter) => Promise<void>
  before?: (script: Readonly<Script>, options: RunOptions) => Promise<void>
  after?: (script: Readonly<Script>, options: RunOptions, outcome: RunOutcome) => Promise<void>
  stage?: (event: RunStageEvent) => void
}

export type TaskProgressValue = { current: number; total?: number }
export type TaskDetail = Record<string, string | number | boolean>

/** One step of an adapter's own ordered work, shown in history and the scheduler. */
export type AdapterTaskEvent = {
  /** Stable key for dedup, statistics and notifications. Defaults to `label`. */
  id?: string
  label: string
  status: 'started' | 'completed' | 'failed' | 'skipped' | 'cancelled'
  at?: string
  message?: string
  progress?: TaskProgressValue
  detail?: TaskDetail
}

/** Pure line parser. Return nothing for lines that are not task markers. */
export type TaskLogParser = (line: string, context: { script: Readonly<Script> }) => AdapterTaskEvent | AdapterTaskEvent[] | undefined

/**
 * Outcome as the adapter understands it. It never changes `Run.status`: throw to fail a run.
 * `incomplete` means the script ended without error but did not do everything it was asked to.
 */
export type RunResult = {
  outcome: 'completed' | 'incomplete' | 'failed'
  summary?: string
  /** `suppress` tells the host the adapter has already notified the user. */
  notify?: 'default' | 'suppress'
  fields?: Record<string, string | number | boolean>
  /** Free-form detail such as drops or remaining sanity. Rendered by the host with no game knowledge. */
  sections?: ResultSection[]
}

export type ResultSection = { title: string; rows: { label: string; value: string | number | boolean }[] }

/**
 * Per-run state machine for adapters that learn about results from their own log. The host feeds every
 * log line and asks for the summary once at the end, so nothing depends on the capped stored log.
 */
export type LogObserver = {
  line(text: string): void
  finish(outcome: RunOutcome): RunResult | undefined
}

/** Throw this from an adapter when trying again cannot help, for example a configuration mistake. The host then skips the remaining attempts. */
export class NonRetryableError extends Error {
  readonly retryable = false
}

export type { RunNotice } from './notifications/types.ts'
/** A notice raised during a run, as the host passes it on: `key` is the local key, `kind` is `<source>:<key>`. */
export type RunNoticeEvent = RunNotice & { kind: string; source: string; runId: string; name: string; scriptId: string; accountId?: string; adapter: string; at: string }

declare module 'cordis' {
  interface Events {
    'mas/script-resource-keys'(script: Readonly<Script>, keys: Set<string>): void
    'mas/before-targets'(script: Readonly<Script>, options: TargetRunOptions, cleanup: (() => Promise<void>)[]): void | Promise<void>
    'mas/before-script'(script: Readonly<Script>, options: RunOptions): void | Promise<void>
    'mas/after-script'(script: Readonly<Script>, options: RunOptions, outcome: RunOutcome): void | Promise<void>
    'mas/run-stage'(event: Readonly<RunStageEvent>): void | Promise<void>
    'mas/run-notice'(event: Readonly<RunNoticeEvent>): void | Promise<void>
  }
}
