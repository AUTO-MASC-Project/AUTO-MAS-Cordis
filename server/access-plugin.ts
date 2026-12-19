import type { Context } from 'cordis'
import { AccessService } from './access.ts'
import { registerAccessPages } from './access-pages.ts'
import type { WebAuth } from './auth.ts'
import { database, ui } from './features.ts'
import { registerHostedAccess } from './hosted-access.ts'
import type { RunStorageQueries } from './storage.ts'

export function registerAccess(ctx: Context, changed: () => void, history: RunStorageQueries) {
  ctx.inject(['mas.auth', 'mas.database'], async scope => {
    const auth = scope.get('mas.auth') as WebAuth
    const access = await AccessService.open(database(scope), auth, changed)
    scope.effect(() => () => access.dispose())
    scope.provide('mas.access', access)
  })
  ctx.inject(['mas.auth', 'mas.access', 'mas.ui', 'mas.database'], scope => {
    if (ui(scope).supportsDelegatedAccess) registerAccessPages(scope, history)
  })
  ctx.inject(['mas.access', 'mas.ui', 'mas.database', 'mas.scripts'], async scope => {
    if (ui(scope).supportsDelegatedAccess) await registerHostedAccess(scope, history)
  })
}
