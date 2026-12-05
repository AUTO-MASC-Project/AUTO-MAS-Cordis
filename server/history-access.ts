import type { Context } from 'cordis'
import type { AccessPrincipal, AccessRequirement, AccessService } from './access.ts'
import type { Account, Runner } from './execution.ts'
import { store } from './features.ts'

const workspace = { capability: 'workspace.manage' } as const
const history = { routeId: 'page:history', capability: 'history.read' } as const

export function historyAccess(ctx: Context, executor: Runner) {
  const service = () => ctx.get('mas.access') as AccessService | undefined
  const unrestricted = (actor?: AccessPrincipal) => !actor || actor.role === 'admin' || !!service()?.allows(actor, workspace)

  function runRule(id: unknown, actor?: AccessPrincipal): AccessRequirement | undefined {
    if (unrestricted(actor)) return workspace
    const run = typeof id === 'string' && executor.get(id)
    return run && run.accountId ? { ...history, scriptId: run.scriptId, accountId: run.accountId } : undefined
  }

  function accounts(actor?: AccessPrincipal) {
    if (unrestricted(actor)) return
    const access = service()
    return store(ctx).list<Account>('accounts').filter(account => access?.allows(actor, {
      ...history, scriptId: account.scriptId, accountId: account.id,
    })).map(({ id, scriptId }) => ({ id, scriptId }))
  }

  return { accounts, unrestricted, runRule, listRule: (actor?: AccessPrincipal) => unrestricted(actor) ? workspace : history }
}
