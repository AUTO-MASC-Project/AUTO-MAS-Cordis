import { createHash } from 'node:crypto'
import type { Account, Run, Script } from './execution.ts'
import type { QueueResult } from './scheduler.ts'
import type { Row, Store } from './storage.ts'
import type { WorkflowRun } from './workflow-model.ts'

/** Queue results are overwritten on the next dispatch. Preserve old, unambiguous links before that happens. */
export function restoreRunAccountIds(store: Store) {
  store.transaction(() => {
    type Link = { scriptId: string; accountId: string }
    const links = new Map<string, Link | null>()
    function remember(id: string, link: Link) {
      const previous = links.get(id)
      if (previous === undefined) links.set(id, link)
      else if (previous && (previous.scriptId !== link.scriptId || previous.accountId !== link.accountId)) links.set(id, null)
    }
    for (const queue of store.list<Row & { results?: QueueResult[] }>('queue-results')) {
      for (const row of Array.isArray(queue.results) ? queue.results : []) {
        if (row?.id && row.scriptId && row.accountId) remember(row.id, { scriptId: row.scriptId, accountId: row.accountId })
      }
    }
    for (const workflow of store.list<WorkflowRun>('workflow-runs')) {
      if (!Array.isArray(workflow.definition?.nodes) || !Array.isArray(workflow.steps)) continue
      for (const step of workflow.steps) {
        if (!step.runId) continue
        const node = workflow.definition.nodes.find(node => node.kind === 'script' && node.id === step.nodeId)
        if (!node?.scriptId || !node.accountId) continue
        const run = store.get<Run>('runs', step.runId)
        if (run?.workflow?.workflowRunId === workflow.id && run.workflow.workflowNodeId === step.nodeId) {
          remember(step.runId, { scriptId: node.scriptId, accountId: node.accountId })
        }
      }
    }
    for (const [id, link] of links) {
      if (!link) continue
      const run = store.get<Run>('runs', id)
      if (run && run.accountId === undefined && run.scriptId === link.scriptId) store.put('runs', { ...run, accountId: link.accountId })
    }
  })
}

/** These labels are only suggestions. The administrator confirms ownership before any run becomes visible. */
export function historyOwnershipCandidates(store: Store) {
  const scripts = new Map(store.list<Script>('scripts').map(script => [script.id, script.name]))
  const accounts = store.list<Account>('accounts')
  const labels = new Map<string, Account | null>()
  for (const account of accounts) {
    const script = scripts.get(account.scriptId)
    if (!script || !account.name) continue
    for (const [kind, name] of [['native', `${script} · ${account.name}`], ['import', account.name]]) {
      const key = JSON.stringify([account.scriptId, kind, name])
      labels.set(key, labels.has(key) ? null : account)
    }
  }
  const matches = new Map<Account, Pick<Run, 'id' | 'name' | 'started'>[]>()
  const limit = 200
  for (let offset = 0; ; offset += limit) {
    const rows = store.runHistory<Run>({ offset, limit })
    for (const run of rows) {
      if (run.accountId !== undefined || run.status === 'running') continue
      const legacy = run.legacy as { username?: unknown } | undefined
      const account = labels.get(JSON.stringify([run.scriptId, legacy ? 'import' : 'native', legacy ? legacy.username : run.name]))
      if (!account) continue
      const list = matches.get(account) ?? []
      list.push({ id: run.id, name: run.name, started: run.started })
      matches.set(account, list)
    }
    if (rows.length < limit) break
  }
  return [...matches].map(([account, records]) => ({
    accountId: account.id, scriptId: account.scriptId, script: scripts.get(account.scriptId), account: account.name, records,
    revision: createHash('sha256').update(JSON.stringify([account.id, account.scriptId, account.name, records.map(row => row.id).sort()])).digest('hex'),
  }))
}

export function confirmHistoryOwnership(store: Store, accountId: string, revision: string, runId?: string) {
  store.transaction(() => {
    const group = historyOwnershipCandidates(store).find(group => group.accountId === accountId)
    if (!group || group.revision !== revision) throw new Error('候选记录已变化，请刷新后重新核对')
    const selected = runId === undefined ? group.records : group.records.filter(row => row.id === runId)
    if (!selected.length) throw new Error('该记录不属于已核对的候选范围')
    for (const { id } of selected) {
      const run = store.get<Run>('runs', id)
      if (!run || run.accountId !== undefined || run.scriptId !== group.scriptId) throw new Error('运行记录已变化')
      store.put('runs', { ...run, accountId })
    }
  })
}
