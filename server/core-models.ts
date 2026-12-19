import type { MasDatabase, ModelDefinition, Row } from './database.ts'
import type { Account, Run, Script } from './execution.ts'
import type { Plan } from './plans.ts'
import type { Queue } from './queue-config.ts'
import type { EmulatorProfile } from './environment/emulators.ts'
import type { GameProfile } from './environment/games.ts'
import type { Installation } from './environment/installations.ts'
import type { Workflow, WorkflowRun, WorkflowStep } from './workflow-model.ts'
// Modules that declare host tables. Importing them here lets every user of database.ts see all host tables.
import type {} from './access.ts'
import type {} from './auth.ts'
import type {} from './blockly.ts'
import type {} from './native-config.ts'
import type {} from './notifications/inbox.ts'
import type {} from './notifications/service.ts'
import type {} from './plugin-preferences.ts'
import type {} from './plugin-releases.ts'
import type {} from './replay-artifacts.ts'
import type {} from './scheduler.ts'
import type {} from './setup.ts'
import type {} from './theme.ts'
import type {} from './updates.ts'
import type {} from './workflow-engine.ts'

/** Hosted scripts keep the target they were bound to. */
export type ManagedScript = Script & { emulatorId?: string; emulatorInstance?: unknown; gameId?: string; installationId?: string; adapterConfig?: Record<string, unknown> }

declare module './database.ts' {
  interface MasTables {
    scripts: ManagedScript
    accounts: Account & { emulatorId?: string; emulatorInstance?: unknown; gameId?: string }
    queues: Queue
    plans: Plan
    runs: Run
    emulators: EmulatorProfile
    games: GameProfile
    installations: Installation
    workflows: Workflow
    'workflow-runs': WorkflowRun
    'workflow-steps': WorkflowStep
    /** Per-queue trigger bookkeeping of the scheduler. The id is the queue id. */
    schedule: Row
  }
}

/**
 * Models of the core collections. They are installed on every start, also while the owning
 * plugins are disabled, so that their references protect the data at all times.
 */
export const coreModels: Record<string, ModelDefinition> = {
  scripts: { label: '托管', references: [
    { path: 'planId', target: 'plans' },
    { path: 'emulatorId', target: 'emulators', onDelete: 'detach', clear: ['emulatorInstance'] },
    { path: 'gameId', target: 'games', onDelete: 'detach' },
    { path: 'installationId', target: 'installations', onDelete: 'detach' },
  ] },
  accounts: { label: '账号', references: [
    { path: 'scriptId', target: 'scripts', onDelete: 'cascade' },
    { path: 'planId', target: 'plans' },
    { path: 'emulatorId', target: 'emulators', onDelete: 'detach', clear: ['emulatorInstance'] },
    { path: 'gameId', target: 'games', onDelete: 'detach' },
  ] },
  queues: { label: '队列', references: [
    { path: 'items[].scriptId', fallbackPath: 'scriptIds[]', target: 'scripts' },
    /** Per adapter at most one plan, applied only while this queue runs (docs/contracts/plans.md §2.5). */
    { path: 'planIds[]', target: 'plans' },
  ] },
  schedule: { label: '队列调度状态', references: [{ path: 'id', target: 'queues', onDelete: 'cascade' }] },
  plans: { label: '计划' },
  emulators: { label: '模拟器' },
  games: { label: '游戏' },
  installations: { label: '程序' },
  workflows: { label: '工作流', references: [
    { path: 'program.**.scriptId', target: 'scripts' },
    { path: 'program.**.accountId', target: 'accounts' },
    { path: 'program.**.queueId', target: 'queues' },
  ] },
  'access-grants': { label: '用户授权', references: [
    { path: 'hosted[].scriptId', target: 'scripts', onDelete: 'detach' },
    { path: 'hosted[].accountId', target: 'accounts', onDelete: 'detach' },
  ] },
}

export async function registerCoreModels(database: MasDatabase) {
  for (const [collection, definition] of Object.entries(coreModels)) await database.registerModel(collection, definition)
}
