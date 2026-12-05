import type { Adapter, Script } from './execution.ts'
import type { WorkflowContext } from './workflow-model.ts'

export type RunOutcome = 'success' | 'error' | 'cancelled'
export const runPhases = ['prepare-game', 'start-script', 'complete-script', 'finish-task'] as const
export type RunPhase = typeof runPhases[number]
export type RunStage = RunPhase | 'emulator' | 'game' | 'script-update' | 'adapter-task'
export type RunStageStatus = 'started' | 'completed' | 'failed' | 'skipped' | 'delegated' | 'cancelled'
export const runStageLabels: Record<RunStage, string> = {
  'prepare-game': '准备模拟器和游戏', 'start-script': '启动脚本', 'complete-script': '完成脚本', 'finish-task': '结束任务',
  emulator: '模拟器', game: '游戏', 'script-update': '脚本更新', 'adapter-task': '专项任务',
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
  status: RunStageStatus
  at: string
  message?: string
  workflow?: Readonly<WorkflowContext>
}

export type RunOptions = {
  signal: AbortSignal
  log: (line: string) => void
  report?: ReportStage
  started?: (message?: string) => void
  output?: (value: unknown) => void
  launchProcess?: (input: RunProcessInput, options: RunOptions) => Promise<void>
}

export type RunProcessInput = Pick<Script, 'command' | 'args' | 'cwd' | 'env'> & { stdin?: string }

export type PreparedTargets = { script: Script; close: () => Promise<void> }
export type TargetRunOptions = Pick<RunOptions, 'signal' | 'log' | 'report'> & { claimAdb?: (address: string, serverPort?: number) => void }

export type RunnerLifecycle = {
  taskLogParser?: (adapter: string) => TaskLogParser | undefined
  startsPaused?: () => boolean
  snapshot?: (script: Script) => Script
  resourceKeys?: (script: Script) => string[]
  prepare?: (script: Script, options: TargetRunOptions) => Promise<PreparedTargets>
  execute?: (script: Script, options: RunOptions, adapter: Adapter) => Promise<void>
  before?: (script: Readonly<Script>, options: RunOptions) => Promise<void>
  after?: (script: Readonly<Script>, options: RunOptions, outcome: RunOutcome) => Promise<void>
  stage?: (event: RunStageEvent) => void
}

export type TaskLogParser = (line: string) => {
  label: string
  status: 'started' | 'completed' | 'failed' | 'cancelled'
  at?: string
} | undefined

declare module 'cordis' {
  interface Events {
    'mas/script-resource-keys'(script: Readonly<Script>, keys: Set<string>): void
    'mas/before-targets'(script: Readonly<Script>, options: TargetRunOptions, cleanup: (() => Promise<void>)[]): void | Promise<void>
    'mas/before-script'(script: Readonly<Script>, options: RunOptions): void | Promise<void>
    'mas/after-script'(script: Readonly<Script>, options: RunOptions, outcome: RunOutcome): void | Promise<void>
    'mas/run-stage'(event: Readonly<RunStageEvent>): void | Promise<void>
  }
}
