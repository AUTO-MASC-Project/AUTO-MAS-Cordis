import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path'
import type { Context } from 'cordis'
import { AdapterCatalog, optionalText, textList, type AdapterSpec } from './adapters.ts'
import type { MasDatabase } from './database.ts'
import { managedEmulator } from './emulator-managers.ts'
import { forAccount, targetsFor, type Account, type Script } from './execution.ts'
import type { Feature } from './features.ts'
import { mergeHostedMaaSettings, readHostedMaaSettings } from './game-plugins/maa-managed-tasks.ts'
import { starwardSettings } from './starward.ts'
import { Store, type Row } from './storage.ts'
import { mumuIndex, selectedMumuInstance, type EmulatorProfile, type GameProfile } from './targets.ts'
import type { Field, Input } from './ui.ts'
import { clearedSecrets, isSealed, isSecretField, type FieldSecrets, type SealedField } from './field-secrets.ts'

type ManagedScript = Script & { emulatorId?: string; gameId?: string; adapterConfig?: Input }
type AssociationReader<T> = { get(id: string): (Partial<T> & { id: string; enabled?: boolean }) | undefined }
type Associations = {
  emulators?: () => AssociationReader<EmulatorProfile> | undefined
  games?: () => AssociationReader<GameProfile> | undefined
}
type EditorValue = string | number | boolean | string[] | SealedField
type ConfigurationIssue = { kind: 'adapter' | 'emulator' | 'game'; message: string; targetId?: string }

export function supportsAccountEmulator(adapter: string) {
  return ['general', 'maa', 'maafw', 'm9a', 'mss', 'baah', 'maaend', 'src'].includes(adapter)
}

const protectedFields = new Set([
  'id', 'name', 'adapter', 'enabled', 'accountId', 'accountConfig', 'adapterConfig', 'emulatorId', 'emulatorInstance', 'gameId',
  'command', 'cwd', 'projectPath', 'installRoot', 'env', 'device',
])

function required(value: unknown, label: string) {
  const text = optionalText(value)
  if (!text) throw new Error(`请填写${label}`)
  return text
}

function record(value: unknown): value is Input {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function object(value: unknown, label: string): Input {
  if (value === undefined) return {}
  if (!record(value)) throw new Error(`${label}必须是 JSON 对象`)
  return value
}

function timeout(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > 86400) throw new Error('超时必须为 1 到 86400 秒')
  return value
}

/** Blank means "not set". Anything else must be a whole number in range. */
function optionalWhole(value: unknown, label: string, min: number, max: number): number | undefined {
  if (value == null || value === '') return undefined
  const number = Number(value)
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${label}必须是 ${min} 到 ${max} 的整数`)
  return number
}

async function checkFile(path: string, label: string, directory = false) {
  const metadata = await stat(path).catch(() => undefined)
  if (!(directory ? metadata?.isDirectory() : metadata?.isFile())) throw new Error(`${label}不存在或类型有误`)
}

async function checkExecutable(program: string, label: string, cwd?: string) {
  if (!program) throw new Error(`请配置${label}`)
  if (isAbsolute(program) || /[/\\]/u.test(program)) return checkFile(resolve(cwd || process.cwd(), program), label)
  const extensions = process.platform === 'win32' && !extname(program) ? ['', '.exe', '.com'] : ['']
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = join(directory.replace(/^"|"$/g, ''), `${program}${extension}`)
      if ((await stat(candidate).catch(() => undefined))?.isFile()) return
    }
  }
  throw new Error(`${label}未在 PATH 中找到`)
}

function pickFields(input: Input, fields: Field[]) {
  const values: Record<string, EditorValue> = Object.create(null)
  for (const field of fields) {
    const value = input[field.key] ?? field.default
    // A saved credential stays sealed; FieldSecrets.seal decides whether it may be kept.
    if (isSecretField(field) && isSealed(value)) { values[field.key] = value; continue }
    if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) {
      if (field.required) throw new Error(`请填写${field.label}`)
      continue
    }
    if (field.kind === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(`${field.label}需要数字`)
    if (field.kind === 'boolean' && typeof value !== 'boolean') throw new Error(`${field.label}需要开关状态`)
    if (field.kind === 'multiselect') {
      values[field.key] = textList(value)
      continue
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') values[field.key] = value
    else if (Array.isArray(value) && value.every(item => typeof item === 'string')) values[field.key] = value
    else throw new Error(`${field.label}格式无效`)
  }
  return values
}

function overrideValue(field: Field, value: unknown) {
  if (field.kind === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (field.kind === 'boolean') return typeof value === 'boolean'
  if (field.kind === 'select') return typeof value === 'string' && (!field.options || field.options.some(option => option.value === value))
  if (field.kind === 'multiselect') {
    return Array.isArray(value) && value.every(item => typeof item === 'string' && (!field.options || field.options.some(option => option.value === item)))
  }
  if (field.kind === 'textarea') {
    if (field.key === 'nodeInput') {
      return value === null || typeof value === 'string' || typeof value === 'boolean'
        || (typeof value === 'number' && Number.isFinite(value)) || Array.isArray(value) || record(value)
    }
    return typeof value === 'string' || (Array.isArray(value) && value.every(item => typeof item === 'string'))
      || (field.key === 'projectOptions' && record(value))
  }
  return typeof value === 'string'
}

function adapterValues(script: ManagedScript, fields: Field[], patch: Input) {
  const values: Input = { ...script, ...script.adapterConfig, ...patch }
  for (const field of fields) {
    const value = values[field.key]
    if (field.kind === 'textarea' && (record(value) || (field.key === 'nodeInput' && value !== undefined && typeof value !== 'string'))) {
      values[field.key] = JSON.stringify(value)
    }
  }
  return pickFields(values, fields)
}

function runtimeFields(adapter: string, config: Input) {
  return adapter === 'general' || adapter === 'maafw' ? config : {}
}

function executionParameters(adapter: string, value: unknown): Pick<Script, 'args' | 'timeoutSeconds'> {
  const params = object(value, '临时执行参数')
  for (const key of Object.keys(params)) {
    if (!['args', 'timeoutSeconds'].includes(key)) throw new Error(`不支持的临时执行参数：${key}`)
  }
  const result: Pick<Script, 'args' | 'timeoutSeconds'> = {}
  if (Object.hasOwn(params, 'args')) {
    const args = params.args
    if (adapter !== 'general' || !Array.isArray(args) || args.some(item => typeof item !== 'string')) throw new Error('启动参数必须是通用脚本的字符串列表')
    result.args = args
  }
  if (Object.hasOwn(params, 'timeoutSeconds')) {
    if (typeof params.timeoutSeconds !== 'number') throw new Error('超时必须为 1 到 86400 秒')
    result.timeoutSeconds = timeout(params.timeoutSeconds)
  }
  return result
}

/** Rows without an order keep their stored position after those that have one. */
export function sortByOrder<T extends { order?: number }>(rows: T[]): T[] {
  return rows.map((row, index) => ({ row, index })).sort((left, right) =>
    (left.row.order ?? Number.MAX_SAFE_INTEGER) - (right.row.order ?? Number.MAX_SAFE_INTEGER) || left.index - right.index).map(entry => entry.row)
}

export class ScriptManager {
  private readonly store: Store
  private readonly adapters: AdapterCatalog
  private readonly associations: Associations
  private readonly database?: MasDatabase

  private readonly secrets?: FieldSecrets

  constructor(store: Store, adapters: AdapterCatalog, associations: Associations = {}, database?: MasDatabase, secrets?: FieldSecrets) {
    this.store = store
    this.adapters = adapters
    this.associations = associations
    this.database = database
    this.secrets = secrets
  }

  private async sealServerChan(raw: string, accountId: string) {
    if (!this.secrets) throw new Error('当前宿主未提供凭据加密，无法保存 Server 酱 SendKey')
    return this.secrets.sealValue(raw, { kind: 'account', id: accountId }, 'notifyServerChan')
  }

  /** Seals password fields; without the service (tests, tools) a password field is refused rather than stored in plain text. */
  private async sealFields(fields: readonly Field[], values: Input, previous: Input | undefined, owner: { kind: 'script' | 'account'; id: string }, input: Input) {
    if (this.secrets) return this.secrets.seal(fields, values, previous, owner, clearedSecrets(input))
    if (fields.some(field => isSecretField(field) && typeof values[field.key] === 'string')) throw new Error('当前宿主未提供凭据加密，无法保存密码类字段')
    return values
  }

  list() { return this.store.list<ManagedScript>('scripts') }

  get(id: string) { return this.store.get<ManagedScript>('scripts', id) }

  listAccounts(scriptId?: string) {
    const accounts = this.store.list<Account>('accounts')
    return scriptId ? accounts.filter(account => account.scriptId === scriptId) : accounts
  }

  getAccount(id: string) { return this.store.get<Account>('accounts', id) }

  private requireScript(id: string) {
    const script = this.get(id)
    if (!script) throw new Error('托管不存在')
    return script
  }

  private requireAdapter(adapter: string): AdapterSpec {
    const spec = this.adapters.get(adapter)
    if (!spec) throw new Error('该专项未启用')
    const unavailable = spec.supports?.()
    if (unavailable) throw new Error(unavailable)
    return spec
  }

  private linkedId(input: Input, field: 'emulatorId' | 'gameId', current: string | undefined, find: AssociationReader<EmulatorProfile | GameProfile> | undefined, label: string) {
    if (!Object.hasOwn(input, field)) return current
    const value = input[field]
    if (value == null) return undefined
    if (typeof value !== 'string') throw new Error(`${label} ID 必须是字符串`)
    const id = value.trim()
    if (!id) return undefined
    if (id !== current && !find?.get(id)) throw new Error(`${label}不存在或对应插件未启用`)
    return id
  }

  async save(input: Input): Promise<ManagedScript> {
    const requested = input.id ? required(input.id, '托管') : undefined
    const existing = requested ? await (this.database ? this.database.get<ManagedScript>('scripts', requested) : this.get(requested)) : undefined
    if (requested && !existing) throw new Error('托管不存在')
    const adapter = optionalText(input.adapter) || existing?.adapter || 'general'
    if (existing && existing.adapter !== 'legacy' && existing.adapter !== adapter) throw new Error('已配置托管的专项类型不可更改')
    const spec = this.requireAdapter(adapter)
    const name = required(input.name, '托管名称')
    const id = existing?.id ?? randomUUID()
    const previousConfig = existing?.adapter === adapter ? existing.adapterConfig : undefined
    const values = await this.sealFields(spec.scriptFields, pickFields(input, spec.scriptFields), previousConfig, { kind: 'script', id }, input)
    const adapterConfig = spec.prepare ? await spec.prepare(values, previousConfig) : values
    const timeoutSeconds = input.timeoutSeconds == null || input.timeoutSeconds === '' ? undefined : timeout(Number(input.timeoutSeconds))
    const runTimesLimit = optionalWhole(input.runTimesLimit, '运行次数上限', 1, 99)
    const runIdleMinutes = optionalWhole(input.runIdleMinutes, '日志超时', 0, 9999)
    const proxyTimesLimit = optionalWhole(input.proxyTimesLimit, '每日代理次数上限', 0, 9999)
    const emulatorId = this.linkedId(input, 'emulatorId', existing?.emulatorId, this.associations.emulators?.(), '模拟器')
    const emulator = emulatorId ? this.associations.emulators?.()?.get(emulatorId) : undefined
    let emulatorInstance: string | undefined
    if (managedEmulator(emulator?.kind)) {
      emulatorInstance = Object.hasOwn(input, 'emulatorInstance') ? mumuIndex(input.emulatorInstance)
        : existing && existing.emulatorId === emulatorId ? selectedMumuInstance(existing, emulator) : undefined
      if (emulatorInstance === undefined) emulatorInstance = mumuIndex(emulator?.instanceIndex)
      if (emulatorInstance === undefined) throw new Error('请选择模拟器实例')
    }
    const gameId = this.linkedId(input, 'gameId', existing?.gameId, this.associations.games?.(), '游戏')
    const script = { ...existing, ...runtimeFields(adapter, adapterConfig), id, name, adapter, adapterConfig, timeoutSeconds, runTimesLimit, runIdleMinutes, proxyTimesLimit,
      enabled: input.enabled === undefined ? existing?.enabled ?? true : input.enabled !== false, emulatorId, emulatorInstance, gameId }
    // An imported AUTO-MAS record is converted once. After it is saved for a real adapter only the new configuration remains.
    if (adapter !== 'legacy') delete (script as { legacy?: unknown }).legacy
    if (this.database) return this.database.transaction(async tx => {
      if (existing && JSON.stringify(await tx.get('scripts', id)) !== JSON.stringify(existing)) {
        throw new Error('托管配置已变化，请重新加载后保存')
      }
      const saved = await tx.put<ManagedScript>('scripts', script)
      if (!existing) await tx.put<Account>('accounts', { id: randomUUID(), name: '默认账号', scriptId: id, enabled: true })
      return saved
    })
    return this.store.transaction(() => {
      if (existing && JSON.stringify(this.get(id)) !== JSON.stringify(existing)) throw new Error('托管配置已变化，请重新加载后保存')
      const saved = this.store.put<ManagedScript>('scripts', script)
      if (!existing) this.store.put<Account>('accounts', { id: randomUUID(), name: '默认账号', scriptId: id, enabled: true })
      return saved
    })
  }

  toggle(id: string, enabled?: boolean) {
    const script = this.requireScript(id)
    return this.store.put('scripts', { ...script, enabled: enabled ?? (script.enabled === false) })
  }

  async saveAccount(input: Input) {
    const scriptId = required(input.scriptId, '所属托管')
    const script = this.requireScript(scriptId)
    const id = optionalText(input.id) || randomUUID()
    const account = this.getAccount(id)
    if (input.id && (!account || account.scriptId !== scriptId)) throw new Error('账号不属于该托管')
    const name = required(input.name, '账号备注')
    if (input.loginAccount !== undefined && typeof input.loginAccount !== 'string') throw new Error('登录账号必须是文本')
    const loginAccount = input.loginAccount === undefined ? account?.loginAccount : optionalText(input.loginAccount) || undefined
    const enabled = input.enabled === undefined ? account?.enabled ?? true : input.enabled !== false
    if (input.note !== undefined && typeof input.note !== 'string') throw new Error('备注必须是文本')
    const note = input.note === undefined ? account?.note : optionalText(input.note).slice(0, 500) || undefined
    const remainingDays = input.remainingDays === undefined ? account?.remainingDays : optionalWhole(input.remainingDays, '剩余天数', -1, 9999)
    const pathField = (key: 'scriptBefore' | 'scriptAfter', label: string) => {
      const value = input[key]
      if (value === undefined) return account?.[key]
      if (typeof value !== 'string' || value.length > 1000) throw new Error(`${label}必须是不超过 1000 字的路径`)
      return value.trim() || undefined
    }
    const scriptBefore = pathField('scriptBefore', '任务前脚本')
    const scriptAfter = pathField('scriptAfter', '任务后脚本')
    const text = (key: 'notifyEmail' | 'notifyWebhook', label: string) => {
      const value = input[key]
      if (value === undefined) return account?.[key]
      if (typeof value !== 'string' || value.length > 300) throw new Error(`${label}必须是不超过 300 字的文本`)
      return value.trim() || undefined
    }
    const notifyEmail = text('notifyEmail', '通知邮箱')
    if (notifyEmail && !/^[^\s@,;]+@[^\s@,;]+$/u.test(notifyEmail)) throw new Error('通知邮箱格式无效')
    if (input.notifyEnabled !== undefined && typeof input.notifyEnabled !== 'boolean') throw new Error('账号通知开关必须为布尔值')
    const notifyEnabled = input.notifyEnabled === undefined ? account?.notifyEnabled : input.notifyEnabled
    // The key field is write-only in the form, so a blank means "keep". Turning the account's notifications off drops it.
    const rawServerChan = input.notifyServerChan
    if (rawServerChan !== undefined && (typeof rawServerChan !== 'string' || rawServerChan.length > 300)) throw new Error('Server 酱 SendKey必须是不超过 300 字的文本')
    const serverChanText = typeof rawServerChan === 'string' ? rawServerChan.trim() : ''
    const notifyServerChan = notifyEnabled === false || clearedSecrets(input).has('notifyServerChan') ? undefined
      : serverChanText ? await this.sealServerChan(serverChanText, id)
      : isSealed(account?.notifyServerChan) ? account.notifyServerChan : undefined
    const notifyWebhook = text('notifyWebhook', 'Webhook 目标')
    const shared = { ...account, id, scriptId, name, loginAccount, enabled, note, remainingDays, scriptBefore, scriptAfter,
      notifyEnabled, notifyEmail, notifyServerChan, notifyWebhook }
    const spec = this.adapters.get(script.adapter)
    const planId = spec?.usesPlan ? optionalText(input.planId) : ''
    const plan = planId ? this.store.get('plans', planId) : undefined
    const persist = (row: Account) => this.database ? this.database.transaction(async tx => {
      if (JSON.stringify(await tx.get('scripts', scriptId)) !== JSON.stringify(script) ||
          JSON.stringify(await tx.get('accounts', id)) !== JSON.stringify(account) ||
          planId && JSON.stringify(await tx.get('plans', planId)) !== JSON.stringify(plan)) {
        throw new Error('托管、账号或计划已变化，请重新加载后保存')
      }
      return tx.put('accounts', row)
    }) : this.store.put('accounts', row)
    if (!spec) return persist(shared)
    if (planId && !plan) throw new Error('任务计划不存在')
    const accountFields = spec.accountFields?.filter(field => field.key !== 'loginAccount') ?? []
    const accountConfig = await this.sealFields(accountFields, pickFields(input, accountFields), record(account?.accountConfig) ? account.accountConfig : undefined,
      { kind: 'account', id }, input)
    const emulatorId = supportsAccountEmulator(script.adapter)
      ? this.linkedId(input, 'emulatorId', account?.emulatorId, this.associations.emulators?.(), '模拟器')
      : undefined
    const emulator = emulatorId ? this.associations.emulators?.()?.get(emulatorId) : undefined
    let emulatorInstance: string | undefined
    if (managedEmulator(emulator?.kind)) {
      emulatorInstance = mumuIndex(input.emulatorInstance)
        ?? (account?.emulatorId === emulatorId ? mumuIndex(account?.emulatorInstance) : undefined)
        ?? mumuIndex(emulator?.instanceIndex)
      if (emulatorInstance === undefined) throw new Error('请选择账号使用的模拟器实例')
    }
    const configuredScript = plan?.tasks !== undefined ? { ...script, tasks: plan.tasks } : script
    const save = (config: Input) => {
      const args = script.adapter === 'general' ? textList(config.args) : []
      const row: Account & { legacy?: unknown } = { ...shared, args, planId, accountConfig: config, emulatorId, emulatorInstance }
      delete row.legacy
      return persist(row)
    }
    const saveIfUnchanged = (config: Input) => {
      if (this.database) return save(config)
      if (JSON.stringify(this.get(scriptId)) !== JSON.stringify(script) || JSON.stringify(this.getAccount(id)) !== JSON.stringify(account) ||
          (planId && JSON.stringify(this.store.get('plans', planId)) !== JSON.stringify(plan))) {
        throw new Error('托管、账号或计划已变化，请重新加载后保存')
      }
      return save(config)
    }
    if (spec.prepareAccount) return spec.prepareAccount(configuredScript, accountConfig, record(account?.accountConfig) ? account.accountConfig : undefined).then(async config => {
      await spec.validateAccount?.(configuredScript, config)
      return saveIfUnchanged(config)
    })
    const validation = spec.validateAccount?.(configuredScript, accountConfig)
    return validation ? validation.then(() => saveIfUnchanged(accountConfig)) : save(accountConfig)
  }

  hostedAccountFields(script: Script): Field[] {
    const spec = this.adapters.get(script.adapter)
    return (spec?.accountFields ?? []).filter(field => spec?.hostedAccountFields?.includes(field.key)
      && !field.source && !protectedFields.has(field.key) && ['boolean', 'select', 'maa-task-settings'].includes(field.kind ?? ''))
  }

  hostedAccountValues(fields: Field[], account: Account): Input {
    const config = record(account.accountConfig) ? account.accountConfig : {}
    const initial: Input = {}
    for (const field of fields) {
      const value = config[field.key]
      if (field.kind === 'boolean' && typeof value === 'boolean') initial[field.key] = value
      else if (field.kind === 'select' && field.options?.some(option => option.value === value)) initial[field.key] = value
      else if (field.kind === 'maa-task-settings' && value !== undefined) {
        try { initial[field.key] = readHostedMaaSettings(value) }
        catch { continue }
      }
    }
    return initial
  }

  async saveHostedAccount(scriptId: string, accountId: string, values: Input, authorize: () => void) {
    authorize()
    const script = this.requireScript(scriptId)
    const account = this.getAccount(accountId)
    if (!account || account.scriptId !== script.id) throw new Error('账号不属于该托管')
    const spec = this.requireAdapter(script.adapter)
    const fields = this.hostedAccountFields(script)
    for (const [key, value] of Object.entries(values)) {
      const field = fields.find(item => item.key === key)
      if (!field || !overrideValue(field, value)) throw new Error('包含不可编辑或无效的业务参数')
    }
    if (!Object.keys(values).length) return
    const plan = account.planId ? this.store.get('plans', account.planId) : undefined
    const configuredScript = plan?.tasks !== undefined ? { ...script, tasks: plan.tasks } : script
    const previous = record(account.accountConfig) ? account.accountConfig : {}
    const updated = { ...previous }
    for (const field of fields) {
      if (!Object.hasOwn(values, field.key)) continue
      const value = values[field.key]
      updated[field.key] = field.kind === 'maa-task-settings'
        ? mergeHostedMaaSettings(value === '' ? undefined : value, previous[field.key]) : value
    }
    const config = spec.prepareAccount ? await spec.prepareAccount(configuredScript, updated, previous) : updated
    await spec.validateAccount?.(configuredScript, config)
    this.store.transaction(() => {
      authorize()
      if (JSON.stringify(this.get(scriptId)) !== JSON.stringify(script) || JSON.stringify(this.getAccount(accountId)) !== JSON.stringify(account) ||
          (account.planId && JSON.stringify(this.store.get('plans', account.planId)) !== JSON.stringify(plan))) {
        throw new Error('托管、账号或计划已变化，请重新加载后保存')
      }
      this.store.put<Account>('accounts', { ...account, accountConfig: config })
    })
  }

  private requireIdle(scriptId: string, what: string) {
    if (this.store.list<Row & { status: string; scriptId: string }>('runs').some(run => run.status === 'running' && run.scriptId === scriptId)) {
      throw new Error(`${what}正在运行，请先停止`)
    }
  }

  /** Removes a hosted script and its accounts. Refused while it runs or a queue still lists it. */
  deleteScript(id: string) {
    const script = this.requireScript(id)
    this.requireIdle(id, `托管「${script.name}」`)
    const queues = this.store.list<Row & { name: string; items?: Array<{ scriptId: string }>; scriptIds?: string[] }>('queues')
      .filter(queue => queue.items?.some(item => item.scriptId === id) || queue.scriptIds?.includes(id))
    if (queues.length) throw new Error(`托管「${script.name}」仍被队列使用：${queues.map(queue => queue.name).join('、')}。请先从队列中移除`)
    for (const account of this.listAccounts(id)) this.store.remove('accounts', account.id)
    this.store.remove('scripts', id)
  }

  deleteAccount(id: string) {
    const account = this.getAccount(id)
    if (!account) throw new Error('账号不存在')
    this.requireIdle(account.scriptId, `账号「${account.name}」所属托管`)
    this.store.remove('accounts', id)
  }

  /** Duplicates a script with its accounts. Run counters and last results start fresh in the copy. */
  async copyScript(id: string) {
    const script = this.requireScript(id)
    const copyId = randomUUID()
    const adapterConfig = await this.rebind(script.adapterConfig, { kind: 'script', id }, { kind: 'script', id: copyId })
    const accounts = await Promise.all(this.listAccounts(id).map(account => this.freshAccount(account, copyId)))
    return this.store.transaction(() => {
      const copy = this.store.put('scripts', { ...structuredClone(script), id: copyId, adapterConfig, name: `${script.name} 副本`, order: undefined })
      for (const account of accounts) this.store.put('accounts', account)
      return copy
    })
  }

  async copyAccount(id: string) {
    const account = this.getAccount(id)
    if (!account) throw new Error('账号不存在')
    return this.store.put('accounts', { ...await this.freshAccount(account, account.scriptId), name: `${account.name} 副本`, order: undefined })
  }

  /** Sealed values are bound to their owner, so a copy gets them sealed again for itself. */
  private async rebind<T>(values: T, from: { kind: 'script' | 'account'; id: string }, to: { kind: 'script' | 'account'; id: string }): Promise<T> {
    if (!record(values) || !this.secrets) return structuredClone(values)
    return await this.secrets.rebind(values, from, to) as T
  }

  private async freshAccount(account: Account, scriptId: string): Promise<Account> {
    const { proxyDay, proxyCount, lastStatus, lastRunAt, ...rest } = structuredClone(account)
    void [proxyDay, proxyCount, lastStatus, lastRunAt]
    const id = randomUUID()
    const from = { kind: 'account' as const, id: account.id }, to = { kind: 'account' as const, id }
    const accountConfig = await this.rebind(account.accountConfig, from, to)
    const { notifyServerChan } = await this.rebind({ notifyServerChan: account.notifyServerChan }, from, to)
    return { ...rest, id, scriptId, accountConfig, notifyServerChan, order: undefined } as Account
  }

  /** Moves a script or account one place up or down among its siblings (accounts of the same script). */
  move(collection: 'scripts' | 'accounts', id: string, direction: 'up' | 'down') {
    const rows: Array<Row & { order?: number }> = collection === 'scripts' ? this.list() : this.listAccounts(this.getAccount(id)?.scriptId)
    const ordered = sortByOrder(rows)
    const index = ordered.findIndex(row => row.id === id)
    if (index < 0) throw new Error(collection === 'scripts' ? '托管不存在' : '账号不存在')
    const target = index + (direction === 'up' ? -1 : 1)
    if (target < 0 || target >= ordered.length) return
    ;[ordered[index], ordered[target]] = [ordered[target], ordered[index]]
    // Renumber the whole sibling list so ties and gaps never leave the order ambiguous.
    ordered.forEach((row, place) => { if (row.order !== place + 1) this.store.put(collection, { ...row, order: place + 1 }) })
  }

  toggleAccount(id: string, enabled?: boolean) {
    const account = this.getAccount(id)
    if (!account) throw new Error('账号不存在')
    return this.store.put('accounts', { ...account, enabled: enabled ?? (account.enabled === false) })
  }

  forAccount(script: Script, accountId: string): Script {
    const account = this.getAccount(accountId)
    if (!account) throw new Error('账号不存在')
    return forAccount(this.store, script, account)
  }

  targetsFor(script: Script, selectedIds?: string[]): Script[] {
    if (selectedIds === undefined) return targetsFor(this.store, script)
    const enabled = this.listAccounts(script.id).filter(account => account.enabled !== false)
    if (selectedIds.some(id => !enabled.some(account => account.id === id))) throw new Error(`托管 ${script.name} 的账号范围已经失效`)
    return enabled.filter(account => selectedIds.includes(account.id)).map(account => forAccount(this.store, script, account))
  }

  async snapshot(id: string, options?: unknown): Promise<Script> {
    const input = object(options, '运行覆盖')
    for (const key of Object.keys(input)) {
      if (!['accountId', 'config', 'params'].includes(key)) throw new Error(`不支持的运行覆盖项：${key}`)
    }
    let script = this.requireScript(id)
    if (script.enabled === false) throw new Error('该托管已停用')
    const accountId = input.accountId === undefined ? undefined : required(input.accountId, '账号')
    const patch = object(input.config, '临时配置')
    const params = executionParameters(script.adapter, input.params)
    if (Object.keys(patch).length) {
      const spec = this.requireAdapter(script.adapter)
      for (const [key, value] of Object.entries(patch)) {
        const field = spec.scriptFields.find(entry => entry.key === key)
        if (!field || protectedFields.has(key) || field.kind === 'hostpath') throw new Error(`不能临时覆盖配置项：${key}`)
        if (!overrideValue(field, value)) throw new Error(`临时覆盖配置格式无效：${field.label}`)
      }
      const values = adapterValues(script, spec.scriptFields, patch)
      const adapterConfig = spec.prepare ? await spec.prepare(values, script.adapterConfig) : values
      const runtime = Object.fromEntries(Object.entries(runtimeFields(script.adapter, adapterConfig))
        .filter(([key]) => !protectedFields.has(key)))
      script = { ...script, ...runtime, adapterConfig }
    }
    const snapshot = accountId ? this.forAccount(script, accountId) : script
    if (script.adapterConfig && Object.hasOwn(patch, 'tasks')) snapshot.tasks = script.adapterConfig.tasks
    return structuredClone({ ...snapshot, ...params })
  }

  prepareRun(script: Script): Script {
    const snapshot = structuredClone(script)
    const emulatorId = optionalText(snapshot.emulatorId)
    const gameId = optionalText(snapshot.gameId)
    let managed = false
    let gameAdbAddress = ''
    if (emulatorId) {
      const emulator = this.associations.emulators?.()?.get(emulatorId)
      if (!emulator || emulator.enabled === false) throw new Error('关联的模拟器不可用')
      snapshot.emulator = structuredClone(emulator)
      if (managedEmulator(emulator.kind)) {
        managed = true
        snapshot.emulatorInstance = selectedMumuInstance(snapshot, emulator)
      }
    }
    if (gameId) {
      const game = this.associations.games?.()?.get(gameId)
      if (!game || game.enabled === false) throw new Error('关联的游戏不可用')
      snapshot.game = structuredClone(game)
      if (game.kind === 'adb') gameAdbAddress = optionalText(game.address)
    }
    const usesLinkedAdb = (emulatorId || gameAdbAddress) &&
      this.adapters.get(snapshot.adapter)?.usesAccountAdbTarget?.(record(snapshot.accountConfig) ? snapshot.accountConfig : {})
    if (managed || usesLinkedAdb) {
      delete snapshot.address
      delete snapshot.adbPath
      if (record(snapshot.adapterConfig)) {
        delete snapshot.adapterConfig.address
        delete snapshot.adapterConfig.adbPath
      }
    }
    return snapshot
  }

  configurationIssues(script: Script): ConfigurationIssue[] {
    const issues: ConfigurationIssue[] = []
    const unavailable = this.adapters.get(script.adapter)?.supports?.()
    if (unavailable) issues.push({ kind: 'adapter', message: unavailable })
    const emulatorId = optionalText(script.emulatorId)
    const emulator = emulatorId ? this.associations.emulators?.()?.get(emulatorId) : undefined
    if (emulatorId && (!emulator || emulator.enabled === false)) {
      issues.push({ kind: 'emulator', targetId: emulatorId, message: emulator ? '关联的模拟器配置已停用' : '关联的模拟器配置不可用' })
    } else if (managedEmulator(emulator?.kind) && selectedMumuInstance(script, emulator) === undefined) {
      issues.push({ kind: 'emulator', message: '请在托管配置中选择模拟器实例' })
    } else if (emulator && !managedEmulator(emulator.kind) && !emulator.address) {
      issues.push({ kind: 'emulator', targetId: emulatorId, message: '模拟器缺少 ADB 地址' })
    }
    const gameId = optionalText(script.gameId)
    const game = gameId ? this.associations.games?.()?.get(gameId) : undefined
    if (gameId && (!game || game.enabled === false)) {
      issues.push({ kind: 'game', targetId: gameId, message: game ? '关联的游戏配置已停用' : '关联的游戏配置不可用' })
    } else if (game?.kind === 'desktop' && !game.command) {
      issues.push({ kind: 'game', targetId: gameId, message: '游戏缺少桌面启动程序' })
    } else if (game?.kind === 'starward') {
      try {
        if (process.platform !== 'win32') throw new Error('Starward 游戏启动仅适用于 Windows')
        starwardSettings(game.gameBiz, game.installPath)
      } catch (error) {
        issues.push({ kind: 'game', targetId: gameId, message: error instanceof Error ? error.message : String(error) })
      }
    } else if (game?.kind === 'adb' && optionalText(game.packageName) && !(managedEmulator(emulator?.kind) || game.address || emulator?.address
      || script.address || record(script.adapterConfig) && script.adapterConfig.address)) {
      issues.push({ kind: 'game', targetId: gameId, message: '安卓游戏缺少 ADB 地址' })
    }
    return issues
  }

  async validateRun(script: Script, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const spec = this.adapters.get(script.adapter)
    const issue = this.configurationIssues(script)[0]
    if (issue) throw new Error(issue.message)
    const snapshot = this.prepareRun(script)
    const emulator = snapshot.emulator as EmulatorProfile | undefined
    const game = snapshot.game as GameProfile | undefined
    if (emulator?.command) await checkExecutable(emulator.command, '模拟器启动程序', emulator.cwd)
    if (game?.kind === 'desktop' && game.command) await checkExecutable(game.command, '游戏启动程序', game.cwd)
    const adbPath = emulator?.kind !== 'mumu' && (emulator?.adbPath || game?.adbPath)
    if (adbPath) await checkExecutable(adbPath, 'ADB 程序')
    if (script.adapter === 'general') {
      if (snapshot.cwd) await checkFile(snapshot.cwd, '脚本工作目录', true)
      await checkExecutable(snapshot.command ?? '', '脚本程序', snapshot.cwd)
    }
    await spec?.validateRun?.(snapshot, signal)
    signal?.throwIfAborted()
  }

  emulatorInstance(script: Script) {
    const id = optionalText(script.emulatorId)
    return selectedMumuInstance(script, id ? this.associations.emulators?.()?.get(id) : undefined)
  }
}

export function createScriptManagerFeature(): Feature {
  return { id: 'script-manager', name: '脚本管理服务', description: '提供托管、账号和执行快照', required: true, component: {
    inject: ['mas.storage-core', 'mas.database', 'mas.field-secrets'], provide: ['mas.scripts', 'mas.adapters'],
    apply(ctx: Context) {
      const adapters = new AdapterCatalog()
      ctx.provide('mas.adapters', adapters)
      ctx.provide('mas.scripts', new ScriptManager(ctx.get('mas.storage-core') as Store, adapters, {
        emulators: () => ctx.get('mas.emulators') as AssociationReader<EmulatorProfile> | undefined,
        games: () => ctx.get('mas.games') as AssociationReader<GameProfile> | undefined,
      }, ctx.get('mas.database') as MasDatabase, ctx.get('mas.field-secrets') as FieldSecrets))
    },
  } }
}
