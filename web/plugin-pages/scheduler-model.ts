import { schedulerTargetId, type SchedulerTarget } from '../../server/scheduler-target'
export { schedulerTargetId as engineKey } from '../../server/scheduler-target'
export type Target = SchedulerTarget

export type Account = { id: string; name: string; enabled?: boolean }
export type Script = { id: string; name: string; adapter?: string; enabled?: boolean; accounts: Account[] }
export type QueueItem = { id: string; scriptId: string; weekdays?: number[] }
export type Queue = { id: string; name: string; items: QueueItem[] }
export type ScopeItem = Script & { itemId: string; weekdays?: number[]; position?: number }
type PauseState = { queueId: string; runId: string; phase: 'pausing' | 'paused' | 'finishing' }
export type Targets = { queues: Queue[]; scripts: Script[]; running: string[]; desktopEnabled?: boolean; pause?: PauseState }
export type Scope = { startAtItemId?: string; executionTarget?: 'main' | 'desktop-session'; items: Record<string, boolean>; accounts: Record<string, string[]> }
export type RunStatus = 'running' | 'success' | 'error' | 'cancelled' | 'skipped' | 'blocked' | 'pending'
type QueueTrigger = 'manual' | 'startup' | 'daily' | 'interval'
export type TaskResult = {
  itemId?: string
  scriptId: string
  accountId?: string
  name: string
  accountName?: string
  status: RunStatus
  id?: string
  stage?: string
  error?: string
}
export type RunState = { running: boolean; pausableRunId?: string; connecting?: boolean; stopping?: boolean; started?: string; finished?: string; triggers?: QueueTrigger[]; rows: TaskResult[] }
export type PreflightRow = Pick<TaskResult, 'scriptId' | 'accountId' | 'name' | 'accountName'> & {
  itemId: string
  status: 'ready' | 'blocked' | 'skipped'
  statusLabel: string
  reason: string
}
export type TimelineRow = { sequence: number; stageLabel: string; statusLabel: string; status: string; at: string; message?: string }
type DisplayStatus = RunStatus | 'idle' | 'disabled'

export const statusLabel: Record<DisplayStatus, string> = {
  pending: '待执行', running: '执行中', success: '成功', error: '失败', cancelled: '已取消',
  skipped: '跳过', blocked: '预检未通过', idle: '尚无结果', disabled: '已停用',
}

export const stageLabel: Record<string, string> = {
  preflight: '配置预检', start: '开始执行', 'prepare-game': '准备游戏', emulator: '模拟器', game: '游戏',
  'script-update': '更新脚本', 'start-script': '启动脚本', 'complete-script': '脚本执行', 'finish-task': '任务收尾',
}

export const triggerLabel: Record<QueueTrigger, string> = { manual: '手动', startup: '启动', daily: '定时', interval: '间隔' }
export const emptyScope = (): Scope => ({ items: {}, accounts: {} })
export const emptyState = (): RunState => ({ running: false, rows: [] })
type TargetOption = { value: string; label: string; disabled?: boolean; children?: TargetOption[] }
export function targetChoices(targets: Targets) {
  const selections = new Map<string, { target: Target; items: QueueItem[] }>()
  const scripts = new Map(targets.scripts.map(script => [script.id, script]))
  function choice(label: string, target: Target, items: QueueItem[], disabled = false): TargetOption {
    const value = schedulerTargetId(target)
    selections.set(value, { target, items })
    return { value, label: targets.running.includes(value) ? label + '（执行中）' : label, disabled }
  }
  function scriptBranch(label: string, target: Target, item: QueueItem): TargetOption {
    const script = scripts.get(item.scriptId)
    const all = choice(label, target, [item])
    if (!script?.accounts.length) return all
    return { value: 'branch:' + all.value, label, children: [
      { ...all, label: '全部账号' }, ...script.accounts.map(account =>
        choice(account.name, { ...target, accountId: account.id }, [item], account.enabled === false || script.enabled === false)),
    ] }
  }
  const options: TargetOption[] = []
  if (targets.queues.length) options.push({ label: '调度队列', value: 'queues', children: targets.queues.map(queue => {
    const target: Target = { kind: 'queue', targetId: queue.id }
    return { label: queue.name, value: 'queue:' + queue.id, children: [
      choice('整个队列', target, queue.items), ...queue.items.map((item, i) =>
        scriptBranch(`${i + 1}. ${scripts.get(item.scriptId)?.name ?? item.scriptId}`, { ...target, itemId: item.id }, item)),
    ] }
  }) })
  if (targets.scripts.length) options.push({ label: '单个托管', value: 'scripts', children: targets.scripts.map(script =>
    scriptBranch(script.name, { kind: 'script', targetId: script.id }, { id: script.id, scriptId: script.id })) })
  return { options, selections }
}

export function accountsInScope(scope: Scope, item: ScopeItem) {
  return item.accounts.filter(account => account.enabled !== false && (scope.accounts[item.itemId]?.includes(account.id) ?? true))
}

export function itemsInScope(scope: Scope, items: ScopeItem[]) {
  const start = scope.startAtItemId ? items.findIndex(item => item.itemId === scope.startAtItemId) : 0
  return items.slice(Math.max(0, start)).filter(item => item.enabled !== false && scope.items[item.itemId] !== false)
}

export function scopeSize(scope: Scope, items: ScopeItem[]) {
  return itemsInScope(scope, items).reduce((count, item) => count + (item.accounts.length ? accountsInScope(scope, item).length : 1), 0)
}

export function selectionInput(target: Target, scope: Scope, items: ScopeItem[]) {
  const selected = itemsInScope(scope, items)
  const accounts = selected.flatMap(item => {
    if (!item.accounts.length || (!target.accountId && !Object.hasOwn(scope.accounts, item.itemId))) return []
    return [[`itemAccounts.${item.itemId}`, accountsInScope(scope, item).map(account => account.id)] as const]
  })
  return { ...target, startAtItemId: scope.startAtItemId, executionTarget: scope.executionTarget === 'main' ? null : scope.executionTarget,
    itemIds: selected.map(item => item.itemId), ...Object.fromEntries(accounts) }
}

export function resultGroups(selection: ScopeItem[], results: TaskResult[]) {
  const items = new Map(selection.map(item => [item.itemId, { ...item, rows: [] as TaskResult[] }]))
  for (const [index, result] of results.entries()) {
    const legacyMatches = result.itemId ? [] : selection.filter(item => item.id === result.scriptId)
    const itemId = result.itemId ?? (legacyMatches.length === 1 ? legacyMatches[0].itemId : `previous:${index}`)
    if (!items.has(itemId)) items.set(itemId, {
      itemId, id: result.scriptId, name: result.name, accounts: [], rows: [],
    })
    items.get(itemId)?.rows.push(result)
  }
  return [...items.values()].map(({ rows, ...script }) => {
    const accounts = new Map<string | undefined, { name: string; enabled?: boolean; result?: TaskResult }>(
      script.accounts.map(account => [account.id, account]),
    )
    const groupIssue = script.accounts.length ? rows.find(row => !row.accountId && !row.id) : undefined
    for (const row of rows) {
      if (row === groupIssue) continue
      const account = accounts.get(row.accountId)
      accounts.set(row.accountId, { name: account?.name ?? row.accountName ?? '托管默认配置', enabled: account?.enabled, result: row })
    }
    if (!accounts.size) accounts.set(undefined, { name: '托管默认配置' })
    const priority: RunStatus[] = ['running', 'error', 'blocked', 'cancelled', 'pending', 'success', 'skipped']
    const status = priority.find(status => rows.some(row => row.status === status)) ?? (script.enabled === false ? 'disabled' : 'idle')
    return { ...script, status, accounts: [...accounts], groupIssue }
  })
}
