import type { Run } from './execution.ts'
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
