import { primaryAccountId, type AuthIdentity, type WebAuth } from './auth.ts'
import { accessLevels, capabilities, defaultPreset, guestQueueRoute, readCapabilities, readLevel,
  type AccessCapability, type AccessLevel, type AccessPreset } from './access-policy.ts'
import type { DatabaseMirror, DatabaseTransaction, MasDatabase } from './database.ts'

export type { AccessCapability, AccessLevel, AccessPreset }
export type AccessPrincipal = { role: 'admin' | 'user'; userId?: string; username?: string; level?: AccessLevel }
export type AccessRequirement = { capability?: AccessCapability; routeId?: string; scriptId?: string; accountId?: string }
export type HostedGrant = { scriptId: string; accountId: string; runNow: boolean }

type Grants = { id: string; hosted: HostedGrant[]; routes: string[]; excludedRoutes?: string[]; level?: AccessLevel }
type GuestSettings = { enabled: boolean; routes: string[] }
/** Rows keyed by level (`'1'` … `'5'`) hold presets; the row `'guest'` holds the guest settings. */
type AccessPolicy = { id: string } & (AccessPreset | GuestSettings)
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
  private readonly changed: () => void

  /** Loads the access configuration into memory, so that access checks stay synchronous. Call `dispose` when done. */
  static async open(database: MasDatabase, auth: WebAuth, changed: () => void = () => {}) {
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
  constructor(database: MasDatabase, mirrors: Mirrors, auth: WebAuth, changed: () => void = () => {}) {
    this.database = database
    this.mirrors = mirrors
    this.auth = auth
    this.changed = changed
  }

  preset(level: AccessLevel): AccessPreset {
    return this.mirrors.policies.get(String(readLevel(level))) as AccessPreset | undefined ?? defaultPreset(level)
  }

  presets() { return accessLevels.map(level => this.preset(level)) }

  async setPreset(input: AccessPreset) {
    const level = readLevel(input.level)
    const name = typeof input.name === 'string' && input.name.trim()
    if (!name || name.length > 64) throw new Error('请输入最多 64 个字符的等级名称')
    if (typeof input.allAccounts !== 'boolean') throw new Error('请选择托管账号范围')
    const selected = readCapabilities(input.capabilities)
    await this.database.put(policies, { id: String(level), level, name, capabilities: selected, allAccounts: input.allAccounts })
    this.changed()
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
    const level = this.accountLevel(identity.userId)
    const preset = this.preset(level)
    const admin = this.fullAccess(preset, identity.userId)
    return { role: admin ? 'admin' : 'user', userId: identity.userId, username: identity.username, level }
  }

  allows(principal: AccessPrincipal | undefined, requirement?: AccessRequirement): boolean {
    if (this.disposed || !principal) return false
    const { userId, username } = principal
    if (userId === undefined) {
      if (principal.role === 'admin') return true
      if (!this.guest() || principal.level !== 1 || !requirement?.routeId || requirement.scriptId || requirement.accountId) return false
      const { routeId, capability } = requirement
      return this.guestSettings().routes.includes(routeId) && (capability === undefined ||
        (capability === 'queue.observe' && this.preset(1).capabilities.includes(capability)))
    }
    if (!this.activeAccount(userId, username)) return false
    const preset = this.preset(this.accountLevel(userId))
    if (this.fullAccess(preset, userId)) return true
    if (!requirement) return false
    const { capability, routeId, scriptId, accountId } = requirement
    if (routeId !== undefined && !this.listRouteGrants(userId).includes(routeId)) return false
    if (capability && !this.hasCapability(preset, userId, capability)) return false
    if (!scriptId && !accountId) {
      return !!capability || !!routeId || preset.capabilities.includes('accounts.read')
    }
    if (!scriptId || !this.mirrors.scripts.has(scriptId)) return false
    if (accountId !== undefined && this.mirrors.accounts.get(accountId)?.scriptId !== scriptId) return false
    if (!capability && !preset.capabilities.includes('accounts.read')) return false
    if (preset.allAccounts) return true
    return this.listHostedGrants(userId).some(grant => grant.scriptId === scriptId &&
      (accountId === undefined ? this.mirrors.accounts.get(grant.accountId)?.scriptId === scriptId : grant.accountId === accountId) &&
      (capability !== 'accounts.run' || grant.runNow))
  }

  private hasCapability(preset: AccessPreset, userId: string, capability: AccessCapability) {
    return preset.capabilities.includes(capability) || (userId === primaryAccountId && capability === 'access.manage')
  }

  private fullAccess(preset: AccessPreset, userId: string) {
    return preset.allAccounts && capabilities.every(capability => this.hasCapability(preset, userId, capability))
  }

  canRun(userId: string, scriptId: string, accountId: string): boolean {
    if (!scriptId || !accountId || this.mirrors.accounts.get(accountId)?.scriptId !== scriptId) return false
    return this.allows({ role: 'user', userId }, { capability: 'accounts.run', scriptId, accountId })
  }

  listHostedGrants(userId: string): HostedGrant[] {
    return this.disposed ? [] : this.mirrors.grants.get(userId)?.hosted ?? []
  }

  listRouteGrants(userId: string): string[] {
    if (this.disposed) return []
    return this.routes(userId, this.mirrors.grants.get(userId))
  }

  private routes(userId: string, data: Grants | undefined) {
    const level = userId === primaryAccountId ? 5 : data?.level ?? 2
    if (level === 1) return this.guestSettings().routes
    const inherited = this.defaultRoutes(level).filter(id => !data?.excludedRoutes?.includes(id))
    return [...new Set([...inherited, ...data?.routes ?? []])]
  }

  private defaultRoutes(level: AccessLevel) {
    const { capabilities } = this.preset(level)
    return [
      ...(capabilities.includes('accounts.read') ? ['page:scripts'] : []),
      ...(capabilities.includes('history.read') ? ['page:history'] : []),
      ...(capabilities.includes('queue.observe') ? [guestQueueRoute] : []),
    ]
  }

  async setHostedGrant(userId: string, scriptId: string, accountId: string, grant: { runNow: boolean } | null): Promise<void> {
    checkId(scriptId)
    checkId(accountId)
    if (grant !== null && typeof grant?.runNow !== 'boolean') throw new Error('立即运行权限必须是布尔值')
    await this.changeGrants(userId, async (data, tx) => {
      if (grant !== null && (!await tx.get('scripts', scriptId) || (await tx.get('accounts', accountId))?.scriptId !== scriptId)) {
        throw new Error('游戏账号不存在或不属于此托管')
      }
      const i = data.hosted.findIndex(item => item.scriptId === scriptId && item.accountId === accountId)
      if (grant === null) {
        if (i === -1) return false
        data.hosted.splice(i, 1)
      } else if (i === -1) {
        data.hosted.push({ scriptId, accountId, runNow: grant.runNow })
      } else {
        if (data.hosted[i].runNow === grant.runNow) return false
        data.hosted[i].runNow = grant.runNow
      }
      return true
    })
  }

  async setRouteGrant(userId: string, routeId: string, allowed: boolean): Promise<void> {
    checkId(routeId)
    if (typeof allowed !== 'boolean') throw new Error('页面访问权限必须是布尔值')
    await this.changeGrants(userId, async data => {
      if (data.level === 1) throw new Error('请在游客访问设置中管理 1 级账号的可见页面')
      if (allowed === this.routes(userId, data).includes(routeId)) return false
      data.routes = data.routes.filter(id => id !== routeId)
      data.excludedRoutes = (data.excludedRoutes ?? []).filter(id => id !== routeId)
      const inherited = this.defaultRoutes(data.level ?? 2).includes(routeId)
      if (allowed && !inherited) data.routes.push(routeId)
      if (!allowed && inherited) data.excludedRoutes.push(routeId)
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
    if (saved) this.changed()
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
