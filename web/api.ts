import type { SchemaNode } from '../server/schema'
import type { TableColumn } from '../server/ui'
import type { AppearanceSnapshot } from './theme'

export type { TableColumn }

export type FieldValue = string | number | boolean

export interface Option {
  label: string
  value: FieldValue
}

export interface Field {
  editorModule?: string
  key: string
  label: string
  kind?: 'text' | 'number' | 'password' | 'select' | 'multiselect' | 'textarea' | 'boolean' | 'file' | 'upload' | 'color' | 'hostpath' | 'json-object' | 'maa-task-settings'
  /** For `upload` fields: the action that receives the file in pieces, plus the picker filter and size limit. */
  upload?: string
  accept?: string
  maxBytes?: number
  required?: boolean
  options?: Option[]
  source?: string
  sourceBy?: string
  sourceInputs?: string[]
  default?: FieldValue | FieldValue[]
  directory?: boolean
  ordered?: boolean
  hint?: string
  visibleWhen?: { key: string; equals: FieldValue }
  section?: string
  saved?: boolean
}

export interface FormSection {
  title: string
  description?: string
  collapsed?: boolean
}

export interface RowAction {
  id?: string
  label: string
  href?: string
  result?: boolean
  /** Ask the user to confirm with this text before the action runs. */
  confirm?: string
  visibleWhen?: { key: string; equals: FieldValue }
}

export interface PageLink {
  label: string
  href: string
  primary?: boolean
  external?: boolean
}

export interface PluginSummary {
  version?: string
  pendingVersion?: string
  /** How the pending version takes effect: after running tasks, by an automatic restart, or by a manual restart. */
  pendingApply?: 'idle-switch' | 'auto-restart' | 'restart'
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
  credentialConfigured?: boolean
  provides?: string[]
  dependsOn?: string[]
  optionalServices?: string[]
  panels?: Widget[]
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
  queryInput?: Record<string, unknown>
  initial?: Record<string, FieldValue | FieldValue[]>
  schema?: SchemaNode
  initialValue?: unknown
  fixed?: Record<string, FieldValue | FieldValue[]>
  items?: { label: string; description?: string; href: string; tag?: string }[]
  submitLabel?: string
  successHref?: string
  text?: string
  download?: string
  downloadAvailableQuery?: string
  binaryDownload?: boolean
  result?: boolean
  preview?: 'theme'
  sections?: FormSection[]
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
  tabs?: { id: string; label: string; href: string }[]
  activeTab?: string
  components: Widget[]
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'ApiError'
  }
}

async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, body === undefined ? { signal } : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  const result = await response.json().catch(() => null)

  if (!response.ok || typeof result?.error === 'string') {
    if (response.status === 401 && path !== '/api/auth' && !signal?.aborted) {
      window.dispatchEvent(new Event('cordis-auth-required'))
    }
    throw new ApiError(response.status, result?.error ?? `请求失败（HTTP ${response.status}）`)
  }

  if (result === null) throw new ApiError(response.status, '服务器返回了无效的数据。')
  return result as T
}

const ui = '/api/ui/v1'

export type AuthStatus = {
  required: boolean
  authenticated: boolean
  methods?: { password: boolean; token: boolean }
  principal?: { role: 'admin' | 'user'; userId?: string; username?: string; level?: number }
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
  return '无法连接到 AUTO-MASC 服务。'
}
