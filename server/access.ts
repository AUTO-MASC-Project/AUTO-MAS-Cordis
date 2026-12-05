import { primaryAccountId, type AuthIdentity, type WebAuth } from './auth.ts'
import { accessLevels, capabilities, defaultPreset, guestQueueRoute, readCapabilities, readLevel,
  type AccessCapability, type AccessLevel, type AccessPreset } from './access-policy.ts'
import type { Account } from './execution.ts'
import type { Row, Store } from './storage.ts'

export type { AccessCapability, AccessLevel, AccessPreset }
export type AccessPrincipal = { role: 'admin' | 'user'; userId?: string; username?: string; level?: AccessLevel }
export type AccessRequirement = { capability?: AccessCapability; routeId?: string; scriptId?: string; accountId?: string }
export type HostedGrant = { scriptId: string; accountId: string; runNow: boolean }

type Grants = Row & { hosted: HostedGrant[]; routes: string[]; excludedRoutes?: string[]; level?: AccessLevel }
type GuestSettings = { enabled: boolean; routes: string[] }
const collection = 'access-grants'
const policies = 'access-policy'

function checkId(id: string) {
  if (typeof id !== 'string' || !id.trim() || id !== id.trim()) throw new Error('授权标识无效')
}

export class AccessService {
  private disposed = false
  private readonly store: Store
  private readonly auth: WebAuth
  private readonly changed: () => void

  constructor(store: Store, auth: WebAuth, changed: () => void = () => {}) {
    this.store = store
    this.auth = auth
    this.changed = changed
    this.migrateScriptGrants()
  }

  private migrateScriptGrants() {
    // Freeze the old script grant at upgrade time. Empty scripts acquire no future grants.
    const old = this.store.list<Grants>(collection).filter(row => row.hosted.some(grant => grant.accountId === undefined))
    if (!old.length) return
    this.store.transaction(() => {
      const accounts = this.store.list<Account>('accounts')
      for (const row of old) {
        const hosted = row.hosted.flatMap(grant => grant.accountId !== undefined ? [grant] :
          accounts.filter(account => account.scriptId === grant.scriptId).map(account => ({ ...grant, accountId: account.id })))
        this.store.put(collection, { ...row, hosted })
      }
    })
  }

  preset(level: AccessLevel): AccessPreset {
    return this.store.get<Row & AccessPreset>(policies, String(readLevel(level))) ?? defaultPreset(level)
  }

  presets() { return accessLevels.map(level => this.preset(level)) }

  setPreset(input: AccessPreset) {
    const level = readLevel(input.level)
    const name = typeof input.name === 'string' && input.name.trim()
    if (!name || name.length > 64) throw new Error('请输入最多 64 个字符的等级名称')
    if (typeof input.allAccounts !== 'boolean') throw new Error('请选择托管账号范围')
    const selected = readCapabilities(input.capabilities)
    this.store.put(policies, { id: String(level), level, name, capabilities: selected, allAccounts: input.allAccounts })
    this.changed()
  }

  guestSettings(): GuestSettings {
    return this.store.get<Row & GuestSettings>(policies, 'guest') ?? { enabled: false, routes: [guestQueueRoute] }
  }

  setGuestSettings(enabled: boolean, routes: string[]) {
    if (typeof enabled !== 'boolean' || !Array.isArray(routes) ||
        !routes.every(route => typeof route === 'string' && route.startsWith('page:') && route.length > 5)) {
      throw new Error('请选择有效的游客页面')
    }
    this.store.put(policies, { id: 'guest', enabled, routes: [...new Set(routes)] })
    this.changed()
  }

  accountLevel(userId: string): AccessLevel {
    if (userId === primaryAccountId) return 5
    return this.store.get<Grants>(collection, userId)?.level ?? 2
  }

  setAccountLevel(userId: string, level: AccessLevel) {
    const grants = this.editableGrants(userId)
    grants.level = readLevel(level)
    this.save(grants)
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
        (routeId === guestQueueRoute && capability === 'queue.observe' && this.preset(1).capabilities.includes(capability)))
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
    if (!scriptId || !this.store.get('scripts', scriptId)) return false
    if (accountId !== undefined && this.store.get<Account>('accounts', accountId)?.scriptId !== scriptId) return false
    if (!capability && !preset.capabilities.includes('accounts.read')) return false
    if (preset.allAccounts) return true
    return this.listHostedGrants(userId).some(grant => grant.scriptId === scriptId &&
      (accountId === undefined ? this.store.get<Account>('accounts', grant.accountId)?.scriptId === scriptId : grant.accountId === accountId) &&
      (capability !== 'accounts.run' || grant.runNow))
  }

  private hasCapability(preset: AccessPreset, userId: string, capability: AccessCapability) {
    return preset.capabilities.includes(capability) || (userId === primaryAccountId && capability === 'access.manage')
  }

  private fullAccess(preset: AccessPreset, userId: string) {
    return preset.allAccounts && capabilities.every(capability => this.hasCapability(preset, userId, capability))
  }

  canRun(userId: string, scriptId: string, accountId: string): boolean {
    if (!scriptId || !accountId || this.store.get<Account>('accounts', accountId)?.scriptId !== scriptId) return false
    return this.allows({ role: 'user', userId }, { capability: 'accounts.run', scriptId, accountId })
  }

  listHostedGrants(userId: string): HostedGrant[] {
    return this.disposed ? [] : this.store.get<Grants>(collection, userId)?.hosted ?? []
  }

  listRouteGrants(userId: string): string[] {
    if (this.disposed) return []
    const data = this.store.get<Grants>(collection, userId)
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

  setHostedGrant(userId: string, scriptId: string, accountId: string, grant: { runNow: boolean } | null): void {
    checkId(scriptId)
    checkId(accountId)
    if (grant !== null) {
      if (typeof grant?.runNow !== 'boolean') throw new Error('立即运行权限必须是布尔值')
      if (!this.store.get('scripts', scriptId) || this.store.get<Account>('accounts', accountId)?.scriptId !== scriptId) {
        throw new Error('游戏账号不存在或不属于此托管')
      }
    }
    const data = this.editableGrants(userId)
    const i = data.hosted.findIndex(item => item.scriptId === scriptId && item.accountId === accountId)
    if (grant === null) {
      if (i === -1) return
      data.hosted.splice(i, 1)
    } else if (i === -1) {
      data.hosted.push({ scriptId, accountId, runNow: grant.runNow })
    } else {
      if (data.hosted[i].runNow === grant.runNow) return
      data.hosted[i].runNow = grant.runNow
    }
    this.save(data)
  }

  setRouteGrant(userId: string, routeId: string, allowed: boolean): void {
    checkId(routeId)
    if (typeof allowed !== 'boolean') throw new Error('页面访问权限必须是布尔值')
    const data = this.editableGrants(userId)
    if (data.level === 1) throw new Error('请在游客访问设置中管理 1 级账号的可见页面')
    if (allowed === this.listRouteGrants(userId).includes(routeId)) return
    data.routes = data.routes.filter(id => id !== routeId)
    data.excludedRoutes = (data.excludedRoutes ?? []).filter(id => id !== routeId)
    const inherited = this.defaultRoutes(data.level ?? 2).includes(routeId)
    if (allowed && !inherited) data.routes.push(routeId)
    if (!allowed && inherited) data.excludedRoutes.push(routeId)
    this.save(data)
  }

  dispose() { this.disposed = true }

  private activeAccount(id: string, username?: string): boolean {
    if (!this.auth.isEnabled()) return false
    const account = this.auth.account(id)
    return !!account?.enabled && (username === undefined || account.username === username)
  }

  private editableGrants(userId: string): Grants {
    if (this.disposed) throw new Error('访问权限服务已停用')
    if (userId === primaryAccountId || !this.auth.account(userId)) throw new Error('登录账号不存在或为主账号')
    return this.store.get<Grants>(collection, userId) ?? { id: userId, hosted: [], routes: [] }
  }

  private save(data: Grants) {
    if (data.hosted.length || data.routes.length || data.excludedRoutes?.length || data.level !== undefined) this.store.put(collection, data)
    else this.store.remove(collection, data.id)
    this.changed()
  }
}
