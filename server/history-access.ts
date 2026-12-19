import type { Context } from 'cordis'
import type { AccessPrincipal, AccessRequirement, AccessService } from './access.ts'
import type { MasDatabase } from './database.ts'
import type { Runner } from './execution.ts'

const workspace = { capability: 'workspace.manage' } as const
const history = { routeId: 'page:history', capability: 'history.read' } as const

/**
 * Access to run history for users without workspace access. Guards are synchronous and stored runs are not,
 * so a guard checks the owner only for runs of this process; handlers call `verifyRun` before reading a stored run.
 */
export function historyAccess(ctx: Context, executor: Runner) {
  const service = () => ctx.get('mas.access') as AccessService | undefined
  const database = () => ctx.get('mas.database') as MasDatabase
  const unrestricted = (actor?: AccessPrincipal) => !actor || actor.role === 'admin' || !!service()?.allows(actor, workspace)
  const owned = (run: { scriptId?: unknown; accountId?: unknown }): AccessRequirement | undefined =>
    typeof run.accountId === 'string' && typeof run.scriptId === 'string' ? { ...history, scriptId: run.scriptId, accountId: run.accountId } : undefined

  function runRule(id: unknown, actor?: AccessPrincipal): AccessRequirement | undefined {
    if (unrestricted(actor)) return workspace
    if (typeof id !== 'string' || !id) return undefined
    const active = executor.activeRun(id)
    return active ? owned(active) : history
  }

  /** Throws unless `actor` may read the stored run `id`. */
  async function verifyRun(id: unknown, actor?: AccessPrincipal) {
    if (unrestricted(actor)) return
    const run = typeof id === 'string' && id ? await database().get('runs', id) : undefined
    const requirement = run && owned(run)
    if (!requirement || !service()?.allows(actor!, requirement)) throw new Error('无法访问此运行记录')
  }

  async function accounts(actor?: AccessPrincipal) {
    if (unrestricted(actor)) return
    const access = service()
    return (await database().list('accounts')).filter(account => access?.allows(actor!, {
      ...history, scriptId: account.scriptId, accountId: account.id,
    })).map(({ id, scriptId }) => ({ id, scriptId }))
  }

  return { accounts, unrestricted, runRule, verifyRun, listRule: (actor?: AccessPrincipal) => unrestricted(actor) ? workspace : history }
}
