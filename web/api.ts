import type { SchemaNode } from '../server/schema'
import type { TableColumn } from '../server/ui'
import type { Field, FieldCondition, OptionQuery, OptionResult } from '../server/fields'
import type { AppearanceSnapshot } from './theme'
import { session } from './session'

export type { TableColumn }
export type { Field, FieldCondition, FieldKind, FieldOption, FieldScalar, OptionQuery, OptionResult } from '../server/fields'

export type FieldValue = string | number | boolean

export interface Option {
  label: string
  value: FieldValue
}

export interface FormSection {
  title: string
  description?: string
  collapsed?: boolean
}

export interface RowAction {
  /** Always behind 「更多」. */
  menu?: true
  id?: string
  label: string
  href?: string
  result?: boolean
  /** Ask the user to confirm with this text before the action runs. */
  confirm?: string
  visibleWhen?: FieldCondition
}

export interface PageLink {
  label: string
  href: string
  primary?: boolean
  external?: boolean
}

export interface PluginSummary {
  version?: string
  id: string
  name: string
  label?: string
  packageName: string
  group?: string
  defaultGroup?: string
  groupOverridden?: boolean
  canUninstall?: boolean
  canManageProfiles?: boolean
  status: string
  enabled: boolean
  required: boolean
  description: string
  configurable: boolean
  /** Where its settings are, while the plugin is switched on and has any. */
  settingsHref?: string
}

export interface PluginDetail extends PluginSummary {
  profiles?: { active: string; items: PluginConfigProfile[] }
  schema?: SchemaNode
  config?: unknown
  href?: string
  editable?: boolean
  configError?: string
  configValidationError?: string
  canInspect?: boolean
  /** 上次载入或启动出错的原因，已打码。只下发给 4 级及以上账号。 */
  error?: string
  credentialConfigured?: boolean
  provides?: string[]
  dependsOn?: string[]
  want?: string[]
  levels?: LevelEntry[]
  panels?: Widget[]
}

/** Reads one saved secret (docs/contracts/credentials.md §2.5). Do not keep the result anywhere but in the control showing it. */
export async function reveal(source: string, input: Record<string, unknown> = {}, signal?: AbortSignal): Promise<string> {
  return (await request<{ value: string }>(`${ui}/reveal`, { source, input }, signal)).value
}

/** What a plugin opened to which level. Without `level` it depends on the object. */
export interface LevelEntry {
  kind: 'page' | 'config' | 'field' | 'operation'
  label: string
  detail?: string
  level?: number
  readLevel?: number
}

export interface PluginConfigProfile {
  id: string
  name: string
}

export interface Widget {
  type: 'metrics' | 'table' | 'form' | 'logs' | 'text' | 'choices' | 'plugin-manager' | 'schema-form' | 'plugin-config'
  title: string
  query?: string
  action?: string
  columns?: TableColumn[]
  fields?: Field[]
  rowActions?: RowAction[]
  reorder?: string
  aside?: true
  queryInput?: Record<string, unknown>
  initial?: Record<string, FieldValue | FieldValue[]>
  schema?: SchemaNode
  initialValue?: unknown
  fixed?: Record<string, FieldValue | FieldValue[]>
  items?: { label: string; description?: string; href: string; tag?: string; icon?: string; group?: string }[]
  submitLabel?: string
  successHref?: string
  text?: string
  download?: string
  downloadAvailableQuery?: string
  binaryDownload?: boolean
  result?: boolean
  preview?: 'theme'
  sections?: FormSection[]
  /** The account may look at this form but not submit it. */
  readonly?: boolean
  tab?: string
  dialog?: boolean
  collapsed?: boolean
}

export interface Page {
  id: string
  title: string
  icon?: string
  themeIcon?: string
  description?: string
  path?: string
  nav?: boolean
  parent?: string
  view?: string
  /** 'full' hands the page everything below the top bar, without the usual margins and width limit. */
  layout?: 'full'
  viewModule?: string
  links?: PageLink[]
  tabs?: { id: string; label: string; href: string; group?: string }[]
  activeTab?: string
  components: Widget[]
}

export class ApiError extends Error {
  /** Key of the form field the error belongs to, when the server names one. */
  readonly field?: string

  constructor(readonly status: number, message: string, field?: string) {
    super(message)
    this.name = 'ApiError'
    this.field = field
  }
}

async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const preview = session.preview ? { 'x-mas-preview': session.preview } : undefined
  const response = await fetch(path, body === undefined ? { headers: preview, signal } : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...preview },
    body: JSON.stringify(body),
    signal,
  })
  const result = await response.json().catch(() => null)

  if (!response.ok || typeof result?.error === 'string') {
    if (response.status === 401 && path !== '/api/auth' && !signal?.aborted) {
      window.dispatchEvent(new Event('cordis-auth-required'))
    }
    throw new ApiError(response.status, result?.error ?? `请求失败（HTTP ${response.status}）`, typeof result?.field === 'string' ? result.field : undefined)
  }

  if (result === null) throw new ApiError(response.status, '服务器返回了无效的数据。')
  return result as T
}

const ui = '/api/ui/v1'

type Principal = { role: 'admin' | 'user'; userId?: string; username?: string; level?: number }
export type AuthStatus = {
  required: boolean
  authenticated: boolean
  methods?: { password: boolean; token: boolean }
  principal?: Principal
  /** The account whose view the console shows, while an administrator previews one. */
  preview?: Principal
  registration?: { tokenRequired: boolean }
}

export async function authStatus() {
  try {
    return await request<AuthStatus>('/api/auth')
  } catch (error) {
    if (!(error instanceof ApiError) || ![404, 405].includes(error.status)) throw error
    return { required: false, authenticated: true }
  }
}

export async function authenticate(credentials: { token: string } | { username: string; password: string }) {
  return await request<AuthStatus>('/api/auth', credentials)
}

export function registerSuperadmin(input: {username: string; password: string; token?: string}) {
  return request<AuthStatus>('/api/auth/register', input)
}

export async function signOut() {
  return await request<AuthStatus>('/api/auth/logout', {})
}

export async function getPages(signal?: AbortSignal) {
  return request<{ pages: Page[]; appearance?: AppearanceSnapshot }>(`${ui}/pages`, undefined, signal)
}

export async function getPage(path: string, signal?: AbortSignal) {
  const params = new URLSearchParams({ path })
  const { page } = await request<{ page: Page }>(`${ui}/page?${params}`, undefined, signal)
  return page
}

export async function query(id: string, input?: unknown, signal?: AbortSignal) {
  const { data } = await request<{ data: unknown }>(`${ui}/query`, { id, input }, signal)
  return data
}

/** Queries a registered option source (docs/contracts/options.md §2.4). */
/** Queries the option source `source`. Throws when the answer is not an OptionResult, e.g. `source` is a plain query. */
export async function options(source: string, input: OptionQuery = {}, signal?: AbortSignal) {
  const result = await query(source, input, signal) as Partial<OptionResult> | null
  if (!result || typeof result !== 'object' || typeof result.applicable !== 'boolean' || !Array.isArray(result.options)
    || !['fresh', 'stale', 'failed'].includes(result.state as string)) {
    throw new Error(`${source} 不是登记过的选项源`)
  }
  return result as OptionResult
}

export async function act(id: string, input?: unknown) {
  const { data } = await request<{ data: unknown }>(`${ui}/actions`, { id, input })
  return data
}

export function eventsUrl() {
  const url = new URL(`${ui}/events`, window.location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.href
}

export function errorMessage(error: unknown) {
  if (error instanceof ApiError) return error.message
  return '无法连接到 MASuzuran 服务。'
}
