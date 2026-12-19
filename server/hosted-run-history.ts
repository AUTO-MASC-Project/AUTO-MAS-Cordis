import { createHash } from 'node:crypto'
import type { Account, Run } from './execution.ts'
import type { MasDatabase } from './database.ts'
import type { RunStorageQueries } from './storage.ts'

/** Queue results are overwritten on the next dispatch. Preserve old, unambiguous links before that happens. */
export function restoreRunAccountIds(database: MasDatabase) {
  return database.transaction(async tx => {
    type Link = { scriptId: string; accountId: string }
    const links = new Map<string, Link | null>()
    function remember(id: string, link: Link) {
      const previous = links.get(id)
      if (previous === undefined) links.set(id, link)
      else if (previous && (previous.scriptId !== link.scriptId || previous.accountId !== link.accountId)) links.set(id, null)
    }
    for (const queue of await tx.list('queue-results')) {
      for (const row of Array.isArray(queue.results) ? queue.results : []) {
        if (row?.id && row.scriptId && row.accountId) remember(row.id, { scriptId: row.scriptId, accountId: row.accountId })
      }
    }
    for (const [id, link] of links) {
      if (!link) continue
      const run = await tx.get('runs', id)
      if (run && run.accountId === undefined && run.scriptId === link.scriptId) await tx.put('runs', { ...run, accountId: link.accountId })
    }
  })
}

/** These labels are only suggestions. The administrator confirms ownership before any run becomes visible. */
export async function historyOwnershipCandidates(database: Pick<MasDatabase, 'list'>, history: RunStorageQueries) {
  const scripts = new Map((await database.list('scripts', { fields: ['name'] })).map(script => [script.id, script.name]))
  const accounts: Account[] = await database.list('accounts')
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
    const rows = await history.runHistory({ offset, limit }) as Run[]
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

export async function confirmHistoryOwnership(database: MasDatabase, history: RunStorageQueries, accountId: string, revision: string, runId?: string) {
  // History queries run outside the transaction; every run is checked again inside it before it is assigned.
  const group = (await historyOwnershipCandidates(database, history)).find(group => group.accountId === accountId)
  if (!group || group.revision !== revision) throw new Error('候选记录已变化，请刷新后重新核对')
  const selected = runId === undefined ? group.records : group.records.filter(row => row.id === runId)
  if (!selected.length) throw new Error('该记录不属于已核对的候选范围')
  await database.transaction(async tx => {
    const account = await tx.get('accounts', accountId)
    if (!account || account.scriptId !== group.scriptId || account.name !== group.account) throw new Error('候选记录已变化，请刷新后重新核对')
    for (const { id } of selected) {
      const run = await tx.get('runs', id)
      if (!run || run.accountId !== undefined || run.scriptId !== group.scriptId) throw new Error('运行记录已变化')
      await tx.put('runs', { ...run, accountId })
    }
  })
}
