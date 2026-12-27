import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { MasDatabase } from './database.ts'

/**
 * Access tokens let programs act as a login account (docs/contracts/tokens.md). A token only says which account it is;
 * what it may do is decided by the access rules on every request. Only its digest is stored.
 */
export type AccessToken = {
  id: string; userId: string; name: string
  createdAt: string
  /** The login account that issued it. */
  createdBy: string
  expiresAt?: string
  lastUsedAt?: string
  /** The address it was last used from. */
  lastUsedFrom?: string
}
/** `stamp` ties the token to the password its account had, like a stored session. */
type SavedToken = AccessToken & { digest: string; stamp: string }

declare module './database.ts' {
  interface MasTables {
    'auth-tokens': SavedToken
    'auth-token-settings': { id: string; enabled: boolean }
  }
}

const collection = 'auth-tokens' as const
const settings = 'auth-token-settings' as const
export const accessTokenPrefix = 'masc_'
const tokenPattern = /^masc_[\w-]{43}$/u
const accountLimit = 20
const day = 86_400_000
/** How often the last use is written at most. */
const useInterval = 60_000

const digest = (token: string) => createHash('sha256').update(token).digest('hex')

export type TokenState = { tokens: SavedToken[]; enabled: boolean }

export class AccessTokens {
  private readonly byDigest = new Map<string, SavedToken>()
  private readonly database: MasDatabase
  private readonly now: () => number
  /** Undefined when the account does not exist. */
  private readonly stampOf: (userId: string) => string | undefined
  private allowed: boolean

  static async read(database: MasDatabase): Promise<TokenState> {
    const [tokens, saved] = await Promise.all([database.list(collection), database.get(settings, 'tokens')])
    return { tokens, enabled: saved?.enabled !== false }
  }

  constructor(database: MasDatabase, state: TokenState, options: { now: () => number; stampOf: (userId: string) => string | undefined }) {
    this.database = database
    this.now = options.now
    this.stampOf = options.stampOf
    this.allowed = state.enabled
    for (const token of state.tokens) this.byDigest.set(token.digest, token)
  }

  /** The switch for all tokens at once. */
  get enabled() { return this.allowed }

  async setEnabled(enabled: boolean) {
    await this.database.put(settings, { id: 'tokens', enabled })
    this.allowed = enabled
  }

  private expired(token: SavedToken) {
    return token.expiresAt !== undefined && Date.parse(token.expiresAt) <= this.now()
  }

  private valid(token: SavedToken) {
    return !this.expired(token) && token.stamp === this.stampOf(token.userId)
  }

  /** The valid token behind a value sent by a client. The caller still checks its account. */
  find(value: string): AccessToken | undefined {
    if (!this.allowed || !tokenPattern.test(value)) return
    const token = this.byDigest.get(digest(value))
    return token && this.valid(token) ? token : undefined
  }

  /** Remembers a use, written at most once a minute. */
  used(id: string, from?: string) {
    const token = this.get(id)
    if (!token || token.lastUsedAt && this.now() - Date.parse(token.lastUsedAt) < useInterval) return
    token.lastUsedAt = new Date(this.now()).toISOString()
    token.lastUsedFrom = from
    // Written inside a transaction, so a token revoked meanwhile does not come back.
    void this.database.transaction(async tx => {
      if (await tx.get(collection, id)) await tx.put(collection, { ...token })
    }).catch(() => {})
  }

  private get(id: string) {
    for (const token of this.byDigest.values()) if (token.id === id) return token
  }

  owner(id: string) { return this.get(id)?.userId }

  /** Tokens of an account that still work or ran out, newest first. Those of an earlier password are gone for good. */
  list(userId: string): (AccessToken & { expired: boolean })[] {
    return [...this.byDigest.values()].filter(token => token.userId === userId && token.stamp === this.stampOf(userId))
      .map(({ digest: _digest, stamp: _stamp, ...token }) => ({ ...token, expired: token.expiresAt !== undefined && Date.parse(token.expiresAt) <= this.now() }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  active(userId: string) { return this.list(userId).filter(token => !token.expired) }

  /** Issues a token and returns its value, which is never available again. */
  async issue(input: { userId: string; name: string; days?: number; createdBy: string }) {
    const stamp = this.stampOf(input.userId)
    if (!stamp) throw new Error('登录账号不存在')
    if (this.active(input.userId).length >= accountLimit) throw new Error(`每个登录账号最多 ${accountLimit} 个有效令牌，请先撤销不用的`)
    const value = accessTokenPrefix + randomBytes(32).toString('base64url')
    const now = this.now()
    const token: SavedToken = { id: randomUUID(), userId: input.userId, name: input.name, createdAt: new Date(now).toISOString(), createdBy: input.createdBy,
      ...input.days === undefined ? {} : { expiresAt: new Date(now + input.days * day).toISOString() }, digest: digest(value), stamp }
    await this.database.put(collection, token)
    this.byDigest.set(token.digest, token)
    return { id: token.id, value }
  }

  async revoke(id: string) {
    const token = this.get(id)
    if (!token) throw new Error('令牌不存在或已撤销')
    // Refused from now on. If removing the record fails, the caller learns that it would work again after a restart.
    this.byDigest.delete(token.digest)
    await this.database.remove(collection, id)
  }

  /** Removes what an account issued under an earlier password. */
  async dropStale(userId: string) {
    const stamp = this.stampOf(userId)
    for (const token of [...this.byDigest.values()]) {
      if (token.userId !== userId || token.stamp === stamp) continue
      this.byDigest.delete(token.digest)
      await this.database.remove(collection, token.id)
    }
  }
}
