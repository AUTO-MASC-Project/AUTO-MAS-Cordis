import type { Context } from 'cordis'
import { AccessService, type ChangeScope } from './access.ts'
import { registerAccessPages } from './access-pages.ts'
import type { WebAuth } from './auth.ts'
import { database, owned } from './features.ts'
import { registerHostedAccess } from './hosted-access.ts'
import type { RunStorageQueries } from './storage.ts'

export function registerAccess(ctx: Context, auth: WebAuth, changed: (concerns?: ChangeScope) => void, history: RunStorageQueries) {
  // 权限服务只用数据库和宿主持有的认证状态，不依赖认证插件：认证插件热重载时它保持可用，有效会话不会被判为未登录。
  // 认证停用时账号和访客由 `auth.isEnabled()` 拒绝。账号页面仍随认证插件装卸。
  ctx.inject(['mas.database'], async scope => {
    const access = await owned(scope, () => AccessService.open(database(scope), auth, changed), opened => opened.dispose())
    scope.provide('mas.access', access)
  })
  ctx.inject(['mas.auth', 'mas.access', 'mas.ui', 'mas.database'], scope => registerAccessPages(scope, history))
  ctx.inject(['mas.auth', 'mas.access', 'mas.ui', 'mas.database', 'mas.scripts'], scope => registerHostedAccess(scope, history))
}
