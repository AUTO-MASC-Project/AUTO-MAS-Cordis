import type { Context } from 'cordis'
import { AccessService, type ChangeScope } from './access.ts'
import { registerAccessPages } from './access-pages.ts'
import type { WebAuth } from './auth.ts'
import { database, owned } from './features.ts'
import { registerHostedAccess } from './hosted-access.ts'
import type { RunStorageQueries } from './storage.ts'

export function registerAccess(ctx: Context, changed: (concerns?: ChangeScope) => void, history: RunStorageQueries) {
  ctx.inject(['mas.auth', 'mas.database'], async scope => {
    const auth = scope.get('mas.auth') as WebAuth
    const access = await owned(scope, () => AccessService.open(database(scope), auth, changed), opened => opened.dispose())
    scope.provide('mas.access', access)
  })
  ctx.inject(['mas.auth', 'mas.access', 'mas.ui', 'mas.database'], scope => registerAccessPages(scope, history))
  ctx.inject(['mas.access', 'mas.ui', 'mas.database', 'mas.scripts'], scope => registerHostedAccess(scope, history))
}
