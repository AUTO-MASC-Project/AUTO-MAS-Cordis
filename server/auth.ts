import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import { AccessTokens, accessTokenPrefix, type TokenState } from './access-tokens.ts'
import type { DatabaseTransaction, MasDatabase } from './database.ts'
import { isLoopback } from './runtime-listener.ts'
import { Schema } from './schema.ts'

type RequestAuth = Pick<IncomingMessage, 'headers'> & { socket: { remoteAddress?: string } }
type Credentials = { id: string; username: string; salt: string; verifier: string; scheme: 'scrypt-v1'; desktopAutoLogin?: boolean }
type UserCredentials = Credentials & { enabled: boolean }
type Attempt = { count: number; until: number }
type LoginAttempt = { key: string; credentials?: Credentials } | { retryAfter: number }
type Session = { expiry: number; userId?: string }
type LoginResult = { status: 200; cookie: string; identity: AuthIdentity } | { status: 401 } | { status: 429; retryAfter: number }
type AuthOptions = { token?: string; desktopToken?: string; secure?: boolean; changed?: () => void; now?: () => number }
type SavedSession = { id: string; expiry?: unknown; userId?: unknown; stamp?: unknown }
type AuthState = { credentials?: Credentials; users: UserCredentials[]; sessions: SavedSession[]; tokens?: TokenState }

declare module './database.ts' {
  interface MasTables {
    auth: Credentials
    'auth-users': UserCredentials
    'auth-sessions': SavedSession
  }
}

/** `token` names the access token a program signed in with (docs/contracts/tokens.md); the console has none. */
export type AuthIdentity = { kind: 'trusted' } | { kind: 'account'; userId: string; username: string; token?: { id: string; name: string } }
export type AuthAccount = { id: string; username: string; enabled: boolean }
export type AuthStatus = { required: boolean; authenticated: boolean; methods: { password: boolean; token: boolean } }

export const primaryAccountId = 'credentials'
const userCollection = 'auth-users' as const
// Account sessions survive a restart. Rows are keyed by the digest of the cookie, so they cannot be replayed as one.
const sessionCollection = 'auth-sessions' as const
const cookieName = 'mas_session'
const SESSION_SECONDS = 12 * 60 * 60
const SESSION_LIMIT = 512
const ATTEMPT_WINDOW = 60_000

// A reverse proxy on this machine appends the client it saw as the last X-Forwarded-For entry, so that entry can be
// trusted. Any other peer may have written the header itself; those attempts stay limited per account.
function proxiedClient(request: RequestAuth) {
  const forwarded = request.headers['x-forwarded-for']
  const client = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)?.split(',').at(-1)?.trim()
  const peer = request.socket.remoteAddress
  return client && isIP(client) && peer && isLoopback(peer) ? client : undefined
}
function proxyAttemptKey(request: RequestAuth, username?: string) {
  const client = proxiedClient(request)
  return client ? `proxy-address:${client}` : `proxy-account:${username ?? ''}`
}
const bearerOf = (request: RequestAuth) => request.headers.authorization?.match(/^Bearer (.+)$/iu)?.[1]
const LOCAL_ATTEMPTS = 8
const GLOBAL_ATTEMPTS = 80
const dummySalt = randomBytes(16)
const dummyVerifier = randomBytes(32)

const desktopAutoLogin = Schema.boolean().default(true).description('启用控制台认证后，关闭此项会要求在桌面窗口登录。')
Object.assign(desktopAutoLogin.meta, { title: 'Desktop 自动登录' })

export const authConfig = Schema.object({
  username: Schema.string().max(128).required().description('超级管理员用户名'),
  password: Schema.string().role('secret').description('超级管理员密码。留空保留当前密码。'),
  desktopAutoLogin,
}).description('超级管理员登录凭据')

function digest(value: string) {
  return createHash('sha256').update(value).digest()
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N: 32_768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }, (error, result) => {
      if (error) reject(error)
      else resolve(result)
    })
  })
}

function strings(input: unknown) {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {}
}

function normalizedUsername(value: unknown) {
  const username = typeof value === 'string' ? value.trim() : ''
  if (username && username.length <= 128 && !/[\x00-\x1f\x7f]/u.test(username)) return username
}

function checkedUsername(value: unknown) {
  const username = normalizedUsername(value)
  if (!username) throw new Error('请输入不超过 128 个字符的有效用户名')
  return username
}

async function passwordCredentials(password: unknown) {
  if (typeof password !== 'string' || !password) {
    throw new Error('请输入密码')
  }
  const salt = randomBytes(16)
  return { salt: salt.toString('hex'), verifier: (await derive(password, salt)).toString('hex') }
}

function validCredentials(saved: Credentials | undefined): saved is Credentials {
  return saved?.scheme === 'scrypt-v1' && typeof saved.username === 'string' && !!saved.username &&
    typeof saved.salt === 'string' && /^[0-9a-f]{32}$/u.test(saved.salt) &&
    typeof saved.verifier === 'string' && /^[0-9a-f]{64}$/u.test(saved.verifier)
}

function publicAccount({ id, username, enabled }: UserCredentials): AuthAccount {
  return { id, username, enabled }
}

function sessionKey(request: RequestAuth) {
  const prefix = `${cookieName}=`
  const value = request.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith(prefix))?.slice(prefix.length)
  return value && /^[\w-]{43}$/u.test(value) ? digest(value).toString('hex') : undefined
}

export class WebAuth {
  private credentials?: Credentials
  private enabled = false
  private generation = 0
  private readonly tokenDigest?: Buffer
  private readonly desktopTokenDigest?: Buffer
  private readonly sessions = new Map<string, Session>()
  private readonly accountRevisions = new Map<string, number>()
  private readonly attempts = new Map<string, Attempt>()
  private globalAttempts: Attempt = { count: 0, until: 0 }
  private verifying = 0
  readonly tokens: AccessTokens

  static async load(database: MasDatabase, options: AuthOptions = {}) {
    const [credentials, users, sessions, tokens] = await Promise.all([
      database.get('auth', primaryAccountId), database.list(userCollection), database.list(sessionCollection), AccessTokens.read(database),
    ])
    return new WebAuth(database, options, { credentials, users, sessions, tokens })
  }

  /** Prefer `WebAuth.load`, which reads `state` from the database. */
  constructor(database: MasDatabase, options: AuthOptions = {}, state: AuthState = { users: [], sessions: [] }) {
    this.database = database
    this.secure = !!options.secure
    this.changed = options.changed ?? (() => {})
    this.now = options.now ?? Date.now
    this.tokenDigest = options.token ? digest(options.token) : undefined
    this.desktopTokenDigest = options.desktopToken ? digest(options.desktopToken) : undefined
    this.users = new Map(state.users.map(user => [user.id, user]))
    const saved = state.credentials
    if (saved && !validCredentials(saved)) throw new Error('保存的超级管理员凭据无法读取，请从备份恢复认证配置。')
    this.credentials = saved
    this.savedSessions = state.sessions
    this.tokens = new AccessTokens(database, state.tokens ?? { tokens: [], enabled: true }, { now: this.now, stampOf: userId => this.sessionStamp(userId) })
  }

  private savedSessions?: SavedSession[]
  private sessionWrites = Promise.resolve()

  private persist(work: (database: MasDatabase) => Promise<unknown>) {
    const database = this.database
    this.sessionWrites = this.sessionWrites.then(() => work(database)).then(() => {}, () => {})
  }

  // Ties a stored session to the password it was opened with, so a credential restored or changed elsewhere ends it.
  private sessionStamp(userId: string) {
    const verifier = userId === primaryAccountId ? this.credentials?.verifier : this.userCredentials(userId)?.verifier
    return verifier === undefined ? undefined : digest(verifier).toString('hex').slice(0, 32)
  }

  private dropSession(key: string) {
    const existed = this.sessions.delete(key)
    if (existed) this.persist(database => database.remove(sessionCollection, key))
    return existed
  }

  private restoreSessions(saved: SavedSession[]) {
    const now = this.now()
    for (const { id, expiry, userId, stamp } of saved) {
      const valid = this.enabled && this.sessions.size < SESSION_LIMIT && /^[0-9a-f]{64}$/u.test(id)
        && typeof expiry === 'number' && expiry > now && typeof userId === 'string'
        && this.account(userId)?.enabled === true && stamp === this.sessionStamp(userId)
      if (valid) this.sessions.set(id, { expiry: expiry as number, userId: userId as string })
      else this.persist(database => database.remove(sessionCollection, id))
    }
  }

  private readonly database: MasDatabase
  private readonly users: Map<string, UserCredentials>
  private readonly secure: boolean
  private readonly changed: () => void
  private readonly now: () => number

  configuration() {
    return { username: this.credentials?.username ?? '', configured: !!this.credentials }
  }

  desktopAutoLogin() { return this.credentials?.desktopAutoLogin !== false }
  hasApiToken() { return !!this.tokenDigest }

  assertConfigured() {
    if (!this.credentials) throw new Error('启用控制台认证前，请先保存用户名和密码')
  }

  async prepareCredentials(input: unknown): Promise<Credentials> {
    const { username: draftName, password, desktopAutoLogin } = strings(input)
    const previous = this.credentials
    const username = checkedUsername(draftName ?? previous?.username)
    if (this.userByName(username)) throw new Error('此用户名已存在')
    if (desktopAutoLogin !== undefined && typeof desktopAutoLogin !== 'boolean') throw new Error('请选择是否允许 Desktop 自动登录')
    const autoLogin = desktopAutoLogin ?? this.desktopAutoLogin()
    const changePassword = password !== undefined && password !== ''
    if (!changePassword && previous?.username === username && autoLogin === this.desktopAutoLogin()) return previous
    const { salt, verifier } = !previous || changePassword ? await passwordCredentials(password) : previous
    return { id: primaryAccountId, username, scheme: 'scrypt-v1', salt, verifier, desktopAutoLogin: autoLogin }
  }

  /** Writes credentials from `prepareCredentials` inside the caller's transaction. */
  async writePreparedCredentials(tx: DatabaseTransaction, credentials: Credentials) {
    if ((await tx.list('auth-users', { where: { username: credentials.username } })).some(user => user.id !== credentials.id)) {
      throw new Error('此用户名已存在')
    }
    return tx.put('auth', credentials)
  }

  async configure(input: unknown) {
    const previous = this.credentials
    const credentials = await this.prepareCredentials(input)
    return this.saveCredentials(credentials, previous)
  }

  private async saveCredentials(credentials: Credentials, previous?: Credentials, registering = false) {
    if (previous !== this.credentials) throw new Error('管理员凭据已发生变化，请重新保存')
    if (credentials === previous) return this.configuration()
    this.credentials = await this.database.transaction(async tx => {
      const current = await tx.get('auth', primaryAccountId)
      if (registering && current) throw new Error('超级管理员已注册')
      if ((validCredentials(current) ? current?.verifier : undefined) !== previous?.verifier ||
          (validCredentials(current) ? current?.username : undefined) !== previous?.username ||
          (validCredentials(current) ? current?.desktopAutoLogin : undefined) !== previous?.desktopAutoLogin) {
        throw new Error('管理员凭据已发生变化，请重新保存')
      }
      if ((await tx.list(userCollection, { where: { username: credentials.username } }))
        .some(user => user.id !== primaryAccountId)) throw new Error('此用户名已存在')
      if (registering) await tx.put('plugins', { id: 'auth', enabled: true })
      return tx.put('auth', credentials)
    })
    if (credentials.verifier !== previous?.verifier) await this.tokens.dropStale(primaryAccountId)
    if (this.enabled) {
      if (credentials.username !== previous?.username || credentials.verifier !== previous.verifier) this.invalidate()
      else this.changed()
    }
    return this.configuration()
  }

  isEnabled() { return this.enabled }

  async register(request: RequestAuth, credentials: Credentials, passwordOnly: boolean) {
    await this.saveCredentials(credentials, undefined, true)
    this.setEnabled(true)
    return this.openSession(request, { kind: 'account', userId: primaryAccountId, username: credentials.username }, passwordOnly)
  }

  private userByName(username: string): UserCredentials | undefined {
    return Array.from(this.users.values()).find(user => user.id !== primaryAccountId && user.username === username)
  }

  private userCredentials(id: string): UserCredentials | undefined {
    if (id === primaryAccountId) return
    const user = this.users.get(id)
    if (user && validCredentials(user) && typeof user.enabled === 'boolean') return user
  }

  account(id: string): AuthAccount | undefined {
    if (id === primaryAccountId) {
      return this.credentials && { id, username: this.credentials.username, enabled: true }
    }
    const user = this.userCredentials(id)
    return user && publicAccount(user)
  }

  listAccounts(): AuthAccount[] {
    return [...this.users.values()]
      .filter(user => user.id !== primaryAccountId && validCredentials(user) && typeof user.enabled === 'boolean')
      .map(publicAccount)
  }

  async createAccount(input: { username?: unknown; password?: unknown }): Promise<AuthAccount> {
    const username = checkedUsername(input.username)
    const { salt, verifier } = await passwordCredentials(input.password)
    const user: UserCredentials = { id: randomUUID(), username, enabled: true, scheme: 'scrypt-v1', salt, verifier }
    const saved = await this.database.transaction(async tx => {
      const admin = await tx.get('auth', primaryAccountId)
      const duplicates = await tx.list(userCollection, { where: { username } })
      if (admin?.username === username || duplicates.some(row => row.id !== primaryAccountId)) throw new Error('此用户名已存在')
      return tx.put(userCollection, user)
    })
    this.users.set(saved.id, saved)
    return publicAccount(saved)
  }

  async resetAccountPassword(id: string, password: unknown): Promise<AuthAccount> {
    const previous = this.userCredentials(id)
    if (!previous) throw new Error('用户不存在')
    const update = await passwordCredentials(password)
    const account = await this.changeAccount(id, user => {
      if (user.salt !== previous.salt || user.verifier !== previous.verifier) throw new Error('用户凭据已发生变化，请重试')
      return { ...user, ...update }
    })
    await this.tokens.dropStale(id)
    return account
  }

  /** Asks for the password of a signed-in account again before something that outlives its session. */
  async confirmPassword(userId: string, password: unknown) {
    if (!this.enabled) throw new Error('请先启用控制台认证')
    if (typeof password !== 'string' || !password) throw new Error('请输入登录密码')
    const key = `confirm:${userId}`
    if (this.countAttempt(key) !== undefined) throw new Error('密码尝试次数过多，请稍后重试')
    if (this.verifying >= 4) throw new Error('正在核对其他登录，请稍后重试')
    const credentials = userId === primaryAccountId ? this.credentials : this.userCredentials(userId)
    if (!await this.verifyPassword(credentials, password)) throw new Error('登录密码不正确')
    this.attempts.delete(key)
  }

  /** Counts an attempt under `key`. Returns the seconds to wait once there were too many. */
  private countAttempt(key: string) {
    const now = this.now()
    for (const [other, attempt] of this.attempts) if (attempt.until <= now) this.attempts.delete(other)
    const attempt = this.attempts.get(key) ?? { count: 0, until: now + ATTEMPT_WINDOW }
    if (attempt.count >= LOCAL_ATTEMPTS) return Math.ceil((attempt.until - now) / 1000)
    this.attempts.set(key, { ...attempt, count: attempt.count + 1 })
  }

  async setAccountEnabled(id: string, enabled: boolean): Promise<AuthAccount> {
    if (typeof enabled !== 'boolean') throw new Error('用户启用状态必须是布尔值')
    return this.changeAccount(id, user => user.enabled === enabled ? user : { ...user, enabled })
  }

  private async changeAccount(id: string, change: (user: UserCredentials) => UserCredentials) {
    if (id === primaryAccountId) throw new Error('用户不存在')
    const { saved, changed } = await this.database.transaction(async tx => {
      const user = await tx.get(userCollection, id)
      if (!user || !validCredentials(user) || typeof user.enabled !== 'boolean') throw new Error('用户不存在')
      const saved = change(user)
      if (saved !== user) await tx.put(userCollection, saved)
      return { saved, changed: saved !== user }
    })
    this.users.set(id, saved)
    if (changed) this.invalidateAccount(id)
    return publicAccount(saved)
  }

  setEnabled(enabled: boolean) {
    if (enabled) this.assertConfigured()
    // The first call is the startup decision: it restores stored sessions instead of discarding them.
    const saved = this.savedSessions
    this.savedSessions = undefined
    if (this.enabled !== enabled) {
      this.enabled = enabled
      this.invalidate(saved === undefined)
    }
    if (saved) this.restoreSessions(saved)
  }

  private invalidate(forget = true) {
    this.generation++
    this.sessions.clear()
    if (forget) {
      this.persist(async database => {
        for (const row of await database.list(sessionCollection)) await database.remove(sessionCollection, row.id)
      })
    }
    this.attempts.clear()
    this.globalAttempts = { count: 0, until: 0 }
    this.changed()
  }

  private invalidateAccount(id: string) {
    this.accountRevisions.set(id, (this.accountRevisions.get(id) ?? 0) + 1)
    for (const [key, session] of this.sessions) if (session.userId === id) this.dropSession(key)
    this.changed()
  }

  bearer(request: RequestAuth) {
    const bearer = bearerOf(request)
    if (!bearer) return false
    const allowed = !this.enabled || this.desktopAutoLogin()
    if (request.headers['x-mas-desktop'] === '1' && !allowed) return false
    return this.validToken(bearer) || (allowed && !!this.desktopTokenDigest && timingSafeEqual(digest(bearer), this.desktopTokenDigest))
  }

  private validToken(candidate: string) {
    return !!this.tokenDigest && timingSafeEqual(digest(candidate), this.tokenDigest)
  }

  private session(request: RequestAuth): Session | undefined {
    const key = sessionKey(request)
    const session = key ? this.sessions.get(key) : undefined
    if (!key || !session) return
    if (session.expiry <= this.now()) { this.dropSession(key); return }
    return session
  }

  sessionExpiry(request: RequestAuth, passwordOnly = false) {
    if (this.presentsToken(request) || !passwordOnly && this.bearer(request)) return undefined
    return this.session(request)?.expiry
  }

  /** Whether the request carries an access token, valid or not. Nothing else is looked at then, neither cookie nor guest access. */
  presentsToken(request: RequestAuth) {
    return !!bearerOf(request)?.startsWith(accessTokenPrefix)
  }

  private tokenIdentity(request: RequestAuth): AuthIdentity | undefined {
    const token = this.enabled ? this.tokens.find(bearerOf(request)!) : undefined
    const account = token && this.account(token.userId)
    if (!token || !account?.enabled) return
    this.tokens.used(token.id, proxiedClient(request) ?? request.socket.remoteAddress)
    return { kind: 'account', userId: account.id, username: account.username, token: { id: token.id, name: token.name } }
  }

  /** Counts a refused token by where it came from, apart from logins. Returns the seconds to wait once there were too many. */
  refusedToken(request: RequestAuth) {
    return this.countAttempt(`token:${proxiedClient(request) ?? request.socket.remoteAddress ?? 'unknown'}`)
  }

  identity(request: RequestAuth, passwordOnly = false): AuthIdentity | undefined {
    if (this.presentsToken(request)) return this.tokenIdentity(request)
    if (passwordOnly && !this.enabled) return
    if (!passwordOnly && this.bearer(request)) return { kind: 'trusted' }
    const session = this.session(request)
    if (!session) return
    const { userId } = session
    if (userId === undefined) return passwordOnly ? undefined : { kind: 'trusted' }
    const account = this.account(userId)
    if (account?.enabled) return { kind: 'account', userId, username: account.username }
  }

  authenticated(request: RequestAuth, passwordOnly = false) {
    return this.identity(request, passwordOnly) !== undefined
  }

  status(request: RequestAuth, passwordOnly = false): AuthStatus {
    const token = !passwordOnly && !!this.tokenDigest
    return { required: true, authenticated: this.authenticated(request, passwordOnly),
      methods: { password: this.enabled, token: !this.enabled && token } }
  }

  private cookie(value: string, time: number, passwordOnly: boolean) {
    return `${cookieName}=${value}; Path=/; Max-Age=${time}; HttpOnly; SameSite=Strict${passwordOnly || this.secure ? '; Secure' : ''}`
  }

  private beginAttempt(request: RequestAuth, passwordOnly: boolean, username?: string): LoginAttempt {
    if (this.verifying >= 4) return { retryAfter: 1 }
    const now = this.now()
    for (const [key, attempt] of this.attempts) if (attempt.until <= now) this.attempts.delete(key)
    if (this.globalAttempts.until <= now) this.globalAttempts = { count: 0, until: now + ATTEMPT_WINDOW }
    if (this.globalAttempts.count >= GLOBAL_ATTEMPTS) return { retryAfter: Math.ceil((this.globalAttempts.until - now) / 1000) }
    const key = passwordOnly ? proxyAttemptKey(request, username) : `address:${request.socket.remoteAddress ?? 'unknown'}`
    const attempt = this.attempts.get(key) ?? { count: 0, until: now + ATTEMPT_WINDOW }
    if (attempt.count >= LOCAL_ATTEMPTS) return { retryAfter: Math.ceil((attempt.until - now) / 1000) }
    this.attempts.set(key, { ...attempt, count: attempt.count + 1 })
    this.globalAttempts.count++
    const primary = this.enabled && username && this.credentials?.username === username ? this.credentials : undefined
    const user = this.enabled && username && !primary ? this.userByName(username) : undefined
    return { key, credentials: primary ?? (user?.enabled === true && validCredentials(user) ? user : undefined) }
  }

  private async verifyPassword(credentials: Credentials | undefined, password: string) {
    const revision = credentials && this.accountRevisions.get(credentials.id)
    const salt = credentials ? Buffer.from(credentials.salt, 'hex') : dummySalt
    const expected = credentials ? Buffer.from(credentials.verifier, 'hex') : dummyVerifier
    this.verifying++
    try {
      const tested = await derive(password, salt)
      if (timingSafeEqual(tested, expected) && credentials) return { credentials, revision }
    } finally { this.verifying-- }
  }

  async login(request: RequestAuth, input: unknown, passwordOnly = false): Promise<LoginResult> {
    const { username, password, token } = strings(input)
    const attempt = this.beginAttempt(request, passwordOnly, normalizedUsername(username))
    if ('retryAfter' in attempt) return { status: 429, retryAfter: attempt.retryAfter }
    const generation = this.generation
    let identity: AuthIdentity | undefined
    if (this.enabled && typeof password === 'string' && password) {
      const verified = await this.verifyPassword(attempt.credentials, password)
      if (verified && verified.revision === this.accountRevisions.get(verified.credentials.id)) {
        identity = { kind: 'account', userId: verified.credentials.id, username: verified.credentials.username }
      }
    } else if (!passwordOnly && !this.enabled && typeof token === 'string' && token.length <= 8192 && this.validToken(token)) {
      identity = { kind: 'trusted' }
    }
    if (!identity || generation !== this.generation) return { status: 401 }
    this.attempts.delete(attempt.key)
    return this.openSession(request, identity, passwordOnly)
  }

  private openSession(request: RequestAuth, identity: AuthIdentity, passwordOnly: boolean) {
    const replaced = sessionKey(request)
    let revoked = !!replaced && this.dropSession(replaced)
    for (const [key, existing] of this.sessions) if (existing.expiry <= this.now()) this.dropSession(key)
    if (this.sessions.size >= SESSION_LIMIT) revoked = this.dropSession(this.sessions.keys().next().value!) || revoked
    const session = randomBytes(32).toString('base64url')
    const key = digest(session).toString('hex')
    const expiry = this.now() + SESSION_SECONDS * 1000
    const userId = identity.kind === 'account' ? identity.userId : undefined
    this.sessions.set(key, { expiry, userId })
    // Token logins are not stored: they depend on a startup token that may differ next time.
    const stamp = userId === undefined ? undefined : this.sessionStamp(userId)
    if (userId !== undefined && stamp) this.persist(database => database.put(sessionCollection, { id: key, expiry, userId, stamp }))
    if (revoked) this.changed()
    return { status: 200 as const, cookie: this.cookie(session, SESSION_SECONDS, passwordOnly), identity }
  }

  logout(request: RequestAuth, passwordOnly = false) {
    const key = sessionKey(request)
    if (key && this.dropSession(key)) this.changed()
    return this.cookie('', 0, passwordOnly)
  }
}
