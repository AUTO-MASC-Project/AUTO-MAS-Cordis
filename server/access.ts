import { primaryAccountId, type AuthIdentity, type WebAuth } from './auth.ts'
import { accessLevels, adminLevel, defaultLevel, defaultPreset, guestQueueRoute, readLevel, type AccessLevel, type AccessPreset } from './access-policy.ts'
import type { DatabaseMirror, DatabaseTransaction, MasDatabase } from './database.ts'

export type { AccessLevel, AccessPreset }
/** `role` is 'admin' from level 4 on. */
export type AccessPrincipal = { role: 'admin' | 'user'; userId?: string; username?: string; level: AccessLevel
  /** The access token a program uses for the account. Only for records of who did something, never to decide what is allowed. */
  token?: { id: string; name: string } }
/** Who started a run by hand. Without `userId` it was the host's own window or token, shown as 本机管理员. */
export type Initiator = Pick<AccessPrincipal, 'userId' | 'username' | 'token'>
export function initiatorOf(actor?: AccessPrincipal): Initiator {
  const { userId, username, token } = actor ?? {}
  return { ...userId && { userId }, ...username && { username }, ...token && { token: { id: token.id, name: token.name } } }
}
/**
 * What an operation asks of the caller (docs/contracts/access.md). Level and ownership are independent and both must hold.
 */
export type AccessRequirement = {
  /** The lowest level allowed. Defaults to 4. */
  level?: AccessLevel
  /**
   * The hosted script and game account the operation works on; level 2 must be granted that account. Naming one of them
   * without a value refuses everybody who cannot access all accounts. The host adds both from the input when left out.
   */
  scriptId?: string
  accountId?: string
  /** What the operation does with the account: 'edit' excludes read-only grants, 'run' needs「立即运行」. */
  permit?: 'edit' | 'run'
  /** A route an administrator can open to single accounts below `level`, or hide from accounts at `level`. */
  routeId?: string
  /** The caller must be a login account. The tokens of the host itself, `MAS_TOKEN` and the desktop's, name nobody. */
  account?: true
  /** Only the person at the console may do this, no access token (docs/contracts/tokens.md §2.4). */
  interactive?: true
}
/** `readOnly` grants show the account without letting its owner change it. */
export type HostedGrant = { scriptId: string; accountId: string; runNow: boolean; readOnly?: boolean }

/**
 * Whom a change concerns (docs/contracts/access.md §2.10): a level, a requirement as on a query, or one login account.
 * Administrators hear about every change, so only what lower levels may see needs one.
 */
export type ChangeScope = AccessLevel | AccessRequirement | { userId: string }

type Grants = { id: string; hosted: HostedGrant[]; routes: string[]; excludedRoutes?: string[]; level?: AccessLevel }
type GuestSettings = { enabled: boolean; routes: string[] }
/** The level set for a page, and the level it declared at that time. */
type PageLevel = { level: AccessLevel; declared: AccessLevel }
type PageLevels = { pages: Record<string, PageLevel> }
/** Rows keyed by level (`'1'` … `'5'`) hold presets; `'guest'` holds the guest settings and `'pages'` the page levels by route. */
type AccessPolicy = { id: string } & (AccessPreset | GuestSettings | PageLevels)
const collection = 'access-grants'
const policies = 'access-policy'

declare module './database.ts' {
  interface MasTables {
    'access-grants': Grants
    'access-policy': AccessPolicy
  }
}

type Mirrors = {
  grants: DatabaseMirror<'access-grants'>; policies: DatabaseMirror<'access-policy'>
  scripts: DatabaseMirror<'scripts'>; accounts: DatabaseMirror<'accounts'>
}

function checkId(id: string) {
  if (typeof id !== 'string' || !id.trim() || id !== id.trim()) throw new Error('授权标识无效')
}

export class AccessService {
  private disposed = false
  private readonly database: MasDatabase
  private readonly mirrors: Mirrors
  private readonly auth: WebAuth
  private readonly changed: (concerns?: ChangeScope) => void

  /** Loads the access configuration into memory, so that access checks stay synchronous. Call `dispose` when done. */
  static async open(database: MasDatabase, auth: WebAuth, changed: (concerns?: ChangeScope) => void = () => {}) {
    await migrateScriptGrants(database)
    const mirrors: Partial<Mirrors> = {}
    try {
      mirrors.grants = await database.mirror(collection)
      mirrors.policies = await database.mirror(policies)
      mirrors.scripts = await database.mirror('scripts')
      mirrors.accounts = await database.mirror('accounts')
    } catch (error) {
      for (const mirror of Object.values(mirrors)) mirror.dispose()
      throw error
    }
    return new AccessService(database, mirrors as Mirrors, auth, changed)
  }

  /** Prefer `AccessService.open`, which creates `mirrors`. */
  constructor(database: MasDatabase, mirrors: Mirrors, auth: WebAuth, changed: (concerns?: ChangeScope) => void = () => {}) {
    this.database = database
    this.mirrors = mirrors
    this.auth = auth
    this.changed = changed
  }

  preset(level: AccessLevel): AccessPreset {
    const preset = defaultPreset(readLevel(level))
    const saved = this.mirrors.policies.get(String(level)) as AccessPreset | undefined
    // Guests own nothing and operators run every account, so only level 2 has a choice.
    return { level, name: saved?.name ?? preset.name, allAccounts: level === 2 ? saved?.allAccounts ?? false : preset.allAccounts }
  }

  presets() { return accessLevels.map(level => this.preset(level)) }

  async setPreset(input: AccessPreset) {
    const level = readLevel(input.level)
    const name = typeof input.name === 'string' && input.name.trim()
    if (!name || name.length > 64) throw new Error('请输入最多 64 个字符的等级名称')
    if (typeof input.allAccounts !== 'boolean') throw new Error('请选择托管账号范围')
    await this.database.put(policies, { id: String(level), level, name, allAccounts: input.allAccounts })
    this.changed(2)
  }

  guestSettings(): GuestSettings {
    return this.mirrors.policies.get('guest') as GuestSettings | undefined ?? { enabled: false, routes: [guestQueueRoute] }
  }

  async setGuestSettings(enabled: boolean, routes: string[]) {
    if (typeof enabled !== 'boolean' || !Array.isArray(routes) ||
        !routes.every(route => typeof route === 'string' && route.startsWith('page:') && route.length > 5)) {
      throw new Error('请选择有效的游客页面')
    }
    await this.database.put(policies, { id: 'guest', enabled, routes: [...new Set(routes)] })
    this.changed()
  }

  private pageLevels(): Record<string, PageLevel> {
    return (this.mirrors.policies.get('pages') as PageLevels | undefined)?.pages ?? {}
  }

  /** The routes whose level was changed. */
  changedPages(): string[] { return Object.keys(this.pageLevels()) }

  /**
   * What `level` asked for the route `routeId` comes to once the level set for that page counts (docs/contracts/access.md §2.9).
   * Lowering a page never lowers operations that ask for more than the page itself.
   */
  routeLevel(routeId: string, level: AccessLevel): AccessLevel {
    const pages = this.pageLevels()
    const set = Object.hasOwn(pages, routeId) ? pages[routeId] : undefined
    if (!set) return level
    if (set.level > set.declared) return level > set.level ? level : set.level
    return level <= set.declared && level > set.level ? set.level : level
  }

  /** Sets the level a page asks for instead of `declared`, or with `undefined` returns to what its plugin declares. */
  async setPageLevel(routeId: string, level: AccessLevel | undefined, declared: AccessLevel = defaultLevel) {
    checkId(routeId)
    if (level !== undefined && level < 2) throw new Error('页面等级只能是 2 到 5 级，游客页面请在游客访问设置中选择')
    await this.database.transaction(async tx => {
      const pages = { ...(await tx.get(policies, 'pages') as PageLevels | undefined)?.pages }
      if (level === undefined || level === declared) delete pages[routeId]
      else pages[routeId] = { level, declared }
      if (Object.keys(pages).length) await tx.put(policies, { id: 'pages', pages })
      else await tx.remove(policies, 'pages')
    })
    this.changed(2)
  }

  accountLevel(userId: string): AccessLevel {
    if (userId === primaryAccountId) return 5
    return this.mirrors.grants.get(userId)?.level ?? 2
  }

  async setAccountLevel(userId: string, level: AccessLevel) {
    const selected = readLevel(level)
    await this.changeGrants(userId, async grants => {
      grants.level = selected
      return true
    })
  }

  guest(): AccessPrincipal | undefined {
    if (!this.disposed && this.auth.isEnabled() && this.guestSettings().enabled) return { role: 'user', level: 1 }
  }

  principal(identity?: AuthIdentity): AccessPrincipal | undefined {
    if (this.disposed || !identity) return
    if (identity.kind === 'trusted') return { role: 'admin', level: 5 }
    if (!this.activeAccount(identity.userId, identity.username)) return
    const principal = this.principalOf(identity.userId, identity.username)
    if (!identity.token) return principal
    return principal.level >= 2 ? { ...principal, token: identity.token } : undefined
  }

  /** The principal a login account acts as, whether or not it can sign in right now. */
  principalOf(userId: string, username?: string): AccessPrincipal {
    const level = this.accountLevel(userId)
    return { role: level >= adminLevel ? 'admin' : 'user', userId, username, level }
  }

  /**
   * Whether `actor` may manage a login account of `level` or grant that level: only levels below its own, and
   * administrators are appointed by level 5.
   */
  manages(actor: AccessPrincipal | undefined, level: AccessLevel) {
    const own = this.levelOf(actor)
    return own !== undefined && own >= adminLevel && level < own
  }

  /** The caller's level right now, or undefined when its login account can no longer be used. */
  private levelOf(principal: AccessPrincipal | undefined): AccessLevel | undefined {
    if (this.disposed || !principal) return
    const { userId, username } = principal
    if (userId === undefined) return principal.role === 'admin' ? 5 : this.guest()?.level
    return this.activeAccount(userId, username) ? this.accountLevel(userId) : undefined
  }

  allows(principal: AccessPrincipal | undefined, requirement: AccessRequirement = {}): boolean {
    const own = this.levelOf(principal)
    if (requirement.account && principal?.userId === undefined || requirement.interactive && principal?.token) return false
    return own !== undefined && this.permits(own, principal!.userId, requirement)
  }

  /** The check behind `allows`, for a login account that need not be active, e.g. while previewing it. */
  permits(own: AccessLevel, userId: string | undefined, requirement: AccessRequirement): boolean {
    const { level: declared = defaultLevel, scriptId, accountId, permit, routeId } = requirement
    const level = routeId === undefined ? declared : this.routeLevel(routeId, declared)
    const owned = 'scriptId' in requirement || 'accountId' in requirement || permit !== undefined
    if (own >= adminLevel) return own >= level
    if (own === 1) {
      return !owned && (routeId === undefined ? declared === 1 : this.guestSettings().routes.includes(routeId))
    }
    const grants = userId === undefined ? undefined : this.mirrors.grants.get(userId)
    const opened = routeId !== undefined && !!grants?.routes.includes(routeId)
    if (own < level && !opened) return false
    if (routeId !== undefined && !opened && grants?.excludedRoutes?.includes(routeId)) return false
    if (!owned || this.preset(own).allAccounts) return true
    return !!(scriptId || accountId) && !!grants?.hosted.some(grant => (!accountId || grant.accountId === accountId) && (!scriptId || grant.scriptId === scriptId)
      && this.mirrors.accounts.get(grant.accountId)?.scriptId === grant.scriptId
      && (permit !== 'run' || grant.runNow) && (permit !== 'edit' || !grant.readOnly))
  }

  /** Whether `principal` should hear about a change. */
  concerns(principal: AccessPrincipal, scope: ChangeScope = {}): boolean {
    if (typeof scope === 'object' && 'userId' in scope) return principal.userId === scope.userId || this.allows(principal)
    return this.allows(principal) || this.allows(principal, typeof scope === 'number' ? { level: scope } : scope)
  }

  canRun(userId: string, scriptId: string, accountId: string): boolean {
    if (!scriptId || !accountId || this.mirrors.accounts.get(accountId)?.scriptId !== scriptId) return false
    return this.allows({ role: 'user', userId, level: this.accountLevel(userId) }, { level: 2, permit: 'run', scriptId, accountId })
  }

  listHostedGrants(userId: string): HostedGrant[] {
    return this.disposed ? [] : this.mirrors.grants.get(userId)?.hosted ?? []
  }

  /** Routes opened to one account although its level is too low, and routes hidden from it although its level is enough. */
  routeGrants(userId: string): { opened: string[]; hidden: string[] } {
    const grants = this.disposed ? undefined : this.mirrors.grants.get(userId)
    return { opened: grants?.routes ?? [], hidden: grants?.excludedRoutes ?? [] }
  }

  async setHostedGrant(userId: string, scriptId: string, accountId: string, grant: { runNow: boolean; readOnly?: boolean } | null): Promise<void> {
    checkId(scriptId)
    checkId(accountId)
    if (grant !== null && typeof grant?.runNow !== 'boolean') throw new Error('立即运行权限必须是布尔值')
    if (grant?.readOnly !== undefined && typeof grant.readOnly !== 'boolean') throw new Error('只读权限必须是布尔值')
    await this.changeGrants(userId, async (data, tx) => {
      if (grant !== null && (!await tx.get('scripts', scriptId) || (await tx.get('accounts', accountId))?.scriptId !== scriptId)) {
        throw new Error('游戏账号不存在或不属于此托管')
      }
      const i = data.hosted.findIndex(item => item.scriptId === scriptId && item.accountId === accountId)
      if (grant === null) {
        if (i === -1) return false
        data.hosted.splice(i, 1)
        return true
      }
      const next: HostedGrant = { scriptId, accountId, runNow: grant.runNow, ...grant.readOnly ? { readOnly: true } : {} }
      if (i === -1) data.hosted.push(next)
      else if (data.hosted[i].runNow === next.runNow && !!data.hosted[i].readOnly === !!next.readOnly) return false
      else data.hosted[i] = next
      return true
    })
  }

  /** Opens a route to an account, hides it, or with `undefined` returns to what the account's level allows. */
  async setRouteGrant(userId: string, routeId: string, access: 'opened' | 'hidden' | undefined): Promise<void> {
    checkId(routeId)
    await this.changeGrants(userId, async data => {
      if (data.level === 1) throw new Error('请在游客访问设置中管理 1 级账号的可见页面')
      const before = data.routes.includes(routeId) ? 'opened' : data.excludedRoutes?.includes(routeId) ? 'hidden' : undefined
      if (before === access) return false
      data.routes = data.routes.filter(id => id !== routeId)
      data.excludedRoutes = (data.excludedRoutes ?? []).filter(id => id !== routeId)
      if (access === 'opened') data.routes.push(routeId)
      if (access === 'hidden') data.excludedRoutes.push(routeId)
      return true
    })
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const mirror of Object.values(this.mirrors)) mirror.dispose()
  }

  private activeAccount(id: string, username?: string): boolean {
    if (!this.auth.isEnabled()) return false
    const account = this.auth.account(id)
    return !!account?.enabled && (username === undefined || account.username === username)
  }

  /** Reads the grants of `userId`, lets `change` edit them and saves them when it returns true, all in one transaction. */
  private async changeGrants(userId: string, change: (data: Grants, tx: DatabaseTransaction) => Promise<boolean>) {
    if (this.disposed) throw new Error('访问权限服务已停用')
    if (userId === primaryAccountId || !this.auth.account(userId)) throw new Error('登录账号不存在或为主账号')
    const saved = await this.database.transaction(async tx => {
      const data = await tx.get(collection, userId) ?? { id: userId, hosted: [], routes: [] }
      if (!await change(data, tx)) return false
      if (data.hosted.length || data.routes.length || data.excludedRoutes?.length || data.level !== undefined) await tx.put(collection, data)
      else await tx.remove(collection, data.id)
      return true
    })
    if (saved) this.changed({ userId })
  }
}

async function migrateScriptGrants(database: MasDatabase) {
  // Freeze the old script grant at upgrade time. Empty scripts acquire no future grants.
  const unbound = (row: Grants) => row.hosted.some(grant => grant.accountId === undefined)
  if (!(await database.list(collection)).some(unbound)) return
  await database.transaction(async tx => {
    const accounts = await tx.list('accounts')
    for (const row of (await tx.list(collection)).filter(unbound)) {
      const hosted = row.hosted.flatMap(grant => grant.accountId !== undefined ? [grant] :
        accounts.filter(account => account.scriptId === grant.scriptId).map(account => ({ ...grant, accountId: account.id })))
      await tx.put(collection, { ...row, hosted })
    }
  })
}
