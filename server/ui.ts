import { type Context } from 'cordis'
import { randomUUID } from 'node:crypto'
import { realpathSync, watch } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { describeSchema, parseConfig, type SchemaNode, type Schema } from './schema.ts'
import type { AccessPrincipal, AccessRequirement } from './access.ts'
import type { Field, FieldCondition, OptionQuery, OptionResult } from './fields.ts'
import type { ContractException } from './managed-files.ts'
import { checkOptionSource, optionQuery, OptionSources, type OptionSourceSpec } from './option-sources.ts'
import type { ScriptManager } from './script-manager.ts'

export type Input = Record<string, unknown>
export type Handler = (input: Input, actor?: AccessPrincipal, isCurrent?: () => boolean) => unknown | Promise<unknown>
type Registration = [Map<string, unknown>, string, unknown]
export type UiGuard<T> = AccessRequirement | ((input: T, actor?: AccessPrincipal) => AccessRequirement | undefined)
export type UiAccess = { actor: AccessPrincipal; allows: (requirement?: AccessRequirement) => boolean }
export type DelegatedRoute = { id: string; path: string; title: string }
const pageGrantPrefix = 'page:'
export const pageGrantId = (pageId: string) => pageGrantPrefix + pageId

function assertDeclaredRouteId(id: string) {
  if (id.startsWith(pageGrantPrefix)) throw new Error('插件授权路由 ID 不能使用 page: 前缀')
}
/**
 * Opens one query or action of this scope to workflows. The scheduler turns it into a block that calls the same handler
 * as an administrator. `params` are the handler's input fields. Operations without a declaration stay out of reach.
 */
export type WorkflowMethod = { name: string; category?: string; description?: string; params?: Schema; output?: string }

type ScopeAccess = {
  /** Queries and actions of this scope that workflows may call, keyed by their ID. */
  workflow?: Record<string, WorkflowMethod>
  /** Reuse the native view and explicitly listed read queries for signed-in page grantees. */
  delegatedRead?: { capability?: AccessRequirement['capability']; queries?: readonly string[] }
  capability?: AccessRequirement['capability']
  page?: AccessRequirement
  queries?: Record<string, UiGuard<Input>>
  actions?: Record<string, UiGuard<Input>>
}
type PageResolver = (path: string, actor?: AccessPrincipal) => Page | undefined
type ResolverAccess = { match: (path: string, actor?: AccessPrincipal) => AccessRequirement | undefined; routes?: DelegatedRoute[] }
export type { Field, FieldCondition, FieldKind, FieldOption, FieldScalar, OptionQuery, OptionResult } from './fields.ts'
/**
 * A browser editor for fields that name it in `Field.editor` (docs/contracts/ui.md §2.6). Its module is published as
 * `builtin:field.<name>` and exports mount(element, context), see web/PluginFieldEditor.vue.
 */
export type FieldEditorSpec = {
  root: string
  entry: string
  access?: AccessRequirement
  /** Called by the server after the kind's base checks: throws a Chinese message when invalid, otherwise returns the value to store. */
  parse?(value: unknown, field: Field): unknown
  /** Lets fields using this editor be listed in hostedAccountFields, so shared hosted page editors can change them. */
  hosted?: {
    /** Turns the stored value into what a business editor sees. Throws when it cannot be shown; the host skips the field. */
    read(stored: unknown): unknown
    /** Merges the value a business editor submitted with the stored value. Throws when invalid. */
    merge(submitted: unknown, stored: unknown): unknown
  }
}
/** Optional title order, descriptions and initial collapse state for the sections a form's fields name. */
export type FormSection = { title: string; description?: string; collapsed?: boolean }
/** A toggle action receives the row ID and the requested boolean value as `{ id, value }`. */
export type TableColumn = { key: string; label: string; toggle?: string }
export type Component = {
  type: 'metrics' | 'table' | 'form' | 'logs' | 'text' | 'choices' | 'plugin-manager' | 'schema-form' | 'plugin-config'; title: string
  query?: string; action?: string; text?: string; fields?: Field[]; download?: string; downloadAvailableQuery?: string; binaryDownload?: boolean; result?: boolean
  queryInput?: Input; initial?: Input; fixed?: Input; submitLabel?: string; successHref?: string; sections?: FormSection[]
  preview?: 'theme'
  schema?: SchemaNode; initialValue?: unknown
  items?: { label: string; href: string; description?: string; tag?: string; access?: AccessRequirement }[]
  columns?: TableColumn[]; rowActions?: { id?: string; href?: string; label: string; result?: boolean; confirm?: string; visibleWhen?: FieldCondition }[]
}
export type PageTab = { id: string; label: string; href: string }
export type Page = { id: string; title: string; icon?: string; themeIcon?: string; description?: string; path?: string; nav?: boolean; parent?: string; parentNavFallback?: true; view?: string; layout?: 'full'; links?: { label: string; href: string; primary?: boolean; external?: boolean }[]; tabs?: PageTab[]; activeTab?: string; components: Component[] }

export const viewAssetPrefix = '/api/ui/v1/views/'
const typeScriptModules = new Set(['.ts', '.mts'])
const clientModules = new Set(['.js', '.mjs', ...typeScriptModules])
const assets = new Map(Object.entries({
  ...Object.fromEntries([...clientModules].map(extension => [extension, 'text/javascript; charset=utf-8'])),
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.cur': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2',
}))
const assetSegment = /^[\w-][\w.-]*$/
const viewId = /^(?:builtin:)?[\w-][\w.-]*$/u
type ClientView = { ownerPage?: string; root: string; entry: string; revision: string; access?: AccessRequirement }

export { DownloadFile } from './download.ts'

function record(value: unknown): value is Input {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export class UiRegistry {
  readonly supportsDelegatedAccess = true
  readonly supportsAccountScopes = true
  pages = new Map<string, Page>()
  queries = new Map<string, Handler>()
  actions = new Map<string, Handler>()
  downloads = new Map<string, (params: URLSearchParams, actor?: AccessPrincipal) => unknown>()
  panels = new Map<string, Component[]>()
  routes = new Map<string, (request: IncomingMessage, response: ServerResponse, data?: Input, actor?: AccessPrincipal) => Promise<void>>()
  private resolvers = new Map<PageResolver, ResolverAccess | undefined>()
  private readonly pageAccess = new Map<string, AccessRequirement>()
  private readonly pageManagement = new Map<string, AccessRequirement>()
  private readonly observations = new Map<string, { guard: AccessRequirement; components: Component[] }>()
  private readonly queryAccess = new Map<string, UiGuard<Input>>()
  private readonly actionAccess = new Map<string, UiGuard<Input>>()
  private readonly downloadAccess = new Map<string, UiGuard<URLSearchParams>>()
  private readonly routeAccess = new Map<string, UiGuard<Input>>()
  private readonly delegated = new Map<string, DelegatedRoute>()
  private readonly nativeReads = new Map<string, AccessRequirement>()
  private readonly nativeQueries = new Map<string, string>()
  private readonly shared = new Map<string, Component[]>()
  /** Operations that plugins opened to workflows, see WorkflowMethod. */
  readonly workflowMethods = new Map<string, WorkflowMethod>()
  private readonly methodWatchers = new Set<() => void>()
  private clients = new Map<string, ClientView>()
  private images = new Map<string, ClientView>()
  private readonly editors = new Map<string, FieldEditorSpec>()
  private readonly changed: () => void
  private readonly optionSources: OptionSources

  /** `cacheDir` holds the option cache; `scripts` resolves the scriptId / accountId option queries name. */
  constructor(changed: () => void = () => {}, options: { cacheDir?: string; scripts?: () => ScriptManager | undefined } = {}) {
    this.changed = changed
    this.optionSources = new OptionSources({
      cacheDir: options.cacheDir,
      script: id => options.scripts?.()?.get(id),
      account: id => options.scripts?.()?.getAccount(id),
      installation: id => options.scripts?.()?.installation(id),
    })
  }

  /**
   * Registers the option source `name` (docs/contracts/options.md §2.3) for the lifetime of the scope. It is also the query
   * `name`, taking an OptionQuery and returning an OptionResult. cloud / localFormat / fallback need the matching exception.
   */
  optionSource(ctx: Context, name: string, spec: OptionSourceSpec, exceptions?: readonly ContractException[]) {
    checkOptionSource(name, spec, exceptions)
    const access = spec.access ?? { capability: 'workspace.manage' }
    const guard: UiGuard<Input> = (input, actor) => {
      const values = record(input?.values) ? input.values : {}
      const requirement = typeof access === 'function' ? access(values, actor) : access
      // The host hands the named script and account to the source, so a guard narrower than workspace.manage must also
      // cover them; workspace managers already manage every script.
      if (!requirement || requirement.scriptId || requirement.capability === 'workspace.manage') return requirement
      const scriptId = typeof values.scriptId === 'string' && values.scriptId ? values.scriptId : undefined
      const accountId = typeof values.accountId === 'string' && values.accountId ? values.accountId : undefined
      if (!scriptId && !accountId) return requirement
      return { ...requirement, capability: requirement.capability ?? 'accounts.read', scriptId: scriptId ?? '', ...accountId ? { accountId } : {} }
    }
    const handler: Handler = (input, actor) => this.optionSources.resolve(name, optionQuery(input), actor)
    ctx.effect(() => {
      if (this.queries.has(name)) throw new Error(`重复注册页面或操作: ${name}`)
      const remove = this.optionSources.add(name, spec)
      this.queries.set(name, handler)
      this.queryAccess.set(name, guard)
      return () => {
        this.queries.delete(name)
        this.queryAccess.delete(name)
        remove()
      }
    })
  }

  /** Whether `name` is a registered option source. */
  hasOptionSource(name: string) {
    return this.optionSources.has(name)
  }

  /** Options of a source on the server, without access checks: for save checks and host internals. */
  resolveOptions(name: string, query: OptionQuery = {}): Promise<OptionResult> {
    return this.optionSources.resolve(name, query)
  }

  /** Checks sourced values before they are saved (docs/contracts/options.md §2.8). Throws FieldError when one is not allowed. */
  checkSourcedValues(fields: readonly Field[], input: Readonly<Input>,
    options: { context?: Readonly<Input>; previous?: Readonly<Input>; keys?: readonly string[] } = {}) {
    return this.optionSources.checkSourcedValues(fields, input, options)
  }

  /** Register the browser bundle for a page's view id for this Cordis scope. */
  client(ctx: Context, id: string, options: { root: string; entry: string; access?: AccessRequirement; ownerPage?: string }) {
    if (!viewId.test(id) || !isAbsolute(options.root) || !options.entry.split('/').every(part => assetSegment.test(part))
      || !clientModules.has(extname(options.entry)) || /\.d\.m?ts$/u.test(options.entry)) throw new Error('页面客户端注册无效')
    ctx.effect(() => {
      if (this.clients.has(id) || this.images.has(id)) throw new Error(`重复注册页面客户端: ${id}`)
      this.clients.set(id, { ...options, root: realpathSync(options.root), revision: randomUUID() })
      return () => { this.clients.delete(id) }
    })
    ctx.inject(['hmr'], scope => {
      const client = this.clients.get(id)
      if (!client) return
      scope.effect(() => {
        let timer: ReturnType<typeof setTimeout> | undefined
        let watcher: ReturnType<typeof watch> | undefined
        const warn = () => scope.logger('webui').warn('无法监听页面模块 %s 的资源', id)
        try {
          watcher = watch(client.root, { recursive: true, persistent: false }, (_, file) => {
            if (file && !assets.has(extname(file))) return
            clearTimeout(timer)
            timer = setTimeout(() => {
              client.revision = randomUUID()
              this.changed()
            }, 150)
          })
          watcher.on('error', warn)
        } catch { warn() }
        return () => {
          clearTimeout(timer)
          watcher?.close()
        }
      })
    })
  }

  /** Registers the field editor `name`; its browser module is published as `builtin:field.<name>` for the lifetime of the scope. */
  fieldEditor(ctx: Context, name: string, spec: FieldEditorSpec) {
    if (!viewId.test(name) || name.startsWith('builtin:')) throw new Error(`字段编辑器名称无效: ${name}`)
    ctx.effect(() => {
      if (this.editors.has(name)) throw new Error(`重复注册字段编辑器: ${name}`)
      this.editors.set(name, spec)
      return () => { this.editors.delete(name) }
    })
    this.client(ctx, `builtin:field.${name}`, { root: spec.root, entry: spec.entry, access: spec.access })
  }

  /** The registered editor `name`, for server-side hooks such as parse and hosted. */
  editorFor(name: string): FieldEditorSpec | undefined {
    return this.editors.get(name)
  }

  /** Publish one image owned by a plugin for the lifetime of its scope. */
  image(ctx: Context, id: string, file: string, access?: AccessRequirement) {
    const entry = basename(file)
    if (!viewId.test(id) || !isAbsolute(file) || !assetSegment.test(entry) || !assets.get(extname(entry))?.startsWith('image/')) {
      throw new Error('插件图标声明无效')
    }
    const revision = randomUUID()
    ctx.effect(() => {
      if (this.images.has(id) || this.clients.has(id)) throw new Error(`重复注册插件图标: ${id}`)
      this.images.set(id, { entry, root: realpathSync(dirname(file)), revision, access })
      return () => { this.images.delete(id) }
    })
    return `${viewAssetPrefix}${id}/${revision}/${entry}`
  }

  private canReadNative(access: UiAccess | undefined, pageId?: string) {
    const rule = pageId && this.nativeReads.get(pageId)
    return !!rule && !!access?.actor.userId && access.actor.level !== 1 && this.allows(access, rule)
  }

  private allowsClient(client: ClientView, access?: UiAccess) {
    return this.allows(access, client.access) || this.canReadNative(access, client.ownerPage)
  }

  describePage(page: Page, access?: UiAccess) {
    const moduleFor = (id: string | undefined) => {
      if (!id) return
      const client = this.clients.get(id)
      if (client && this.allowsClient(client, access)) return `${viewAssetPrefix}${id}/${client.revision}/${client.entry}`
    }
    const { parentNavFallback, ...layout } = page
    if (parentNavFallback && page.parent && !this.resolve(page.parent, access)) {
      delete layout.parent
      delete layout.nav
    }
    const components = page.components.flatMap(component => {
      if (component.items?.some(item => item.access)) {
        const items = component.items.flatMap(({ access: requirement, ...item }) =>
          !requirement || this.allows(access, requirement) ? [item] : [])
        if (!items.length) return []
        component = { ...component, items }
      }
      if (!component.fields) return [component]
      const fields = component.fields.map(field => ({
        ...field, editorModule: field.editor ? moduleFor(`builtin:field.${field.editor}`) : undefined,
      }))
      return [{ ...component, fields }]
    })
    return { ...layout, components, viewModule: moduleFor(page.view) }
  }

  async viewAsset(pathname: string, access?: UiAccess) {
    const [id, revision, ...parts] = pathname.slice(viewAssetPrefix.length).split('/')
    const image = this.images.get(id)
    if (image && (parts.length !== 1 || parts[0] !== image.entry)) return
    const client = image ?? this.clients.get(id)
    if (!client || !this.allowsClient(client, access) || client.revision !== revision
      || !parts.length || !parts.every(part => assetSegment.test(part))) return
    const entry = parts.at(-1)!
    const extension = extname(entry)
    const type = assets.get(extension)
    if (!type || /\.d\.m?ts$/u.test(entry)) return
    const path = await realpath(resolve(client.root, ...parts)).catch(() => undefined)
    if (!path) return
    const inside = relative(client.root, path)
    if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return
    const info = await stat(path).catch(() => undefined)
    if (!info?.isFile()) return
    if (typeScriptModules.has(extension)) {
      const source = await readFile(path, 'utf8')
      const body = Buffer.from(stripTypeScriptTypes(source, { mode: 'transform' }))
      return { path, type, size: body.length, body }
    }
    return { path, type, size: info.size }
  }

  schemaForm<C extends Schema>(ctx: Context, action: string, schema: C, onSubmit: (config: ReturnType<C>, context: Input) => unknown): SchemaNode {
    this.scope(ctx, undefined, {}, { [action]: input => onSubmit(parseConfig(schema, input.config) as ReturnType<C>, input) })
    return describeSchema(schema)
  }

  visiblePages(access: UiAccess) {
    const visible = new Map<string, Page>()
    for (const page of this.pages.values()) {
      const allowed = this.pageFor(page, access)
      if (allowed) visible.set(allowed.id, allowed)
    }
    for (const route of this.delegated.values()) {
      if (!this.allows(access, { routeId: route.id })) continue
      const page = this.resolve(route.path, access)
      if (page && !visible.has(page.id)) visible.set(page.id, page)
    }
    return [...visible.values()]
  }

  delegatedRoutes() {
    return [...this.pages.values()].flatMap(page => this.pageGrant(page) ?? [])
      .concat([...this.delegated.values()].map(route => ({ ...route })))
  }

  sharedPage(ctx: Context, pageId: string, components: Component[]) {
    this.register(ctx, [[this.shared, pageId, components]], {}, {})
  }

  observationPage(ctx: Context, pageId: string, guard: AccessRequirement, components: Component[]) {
    this.register(ctx, [[this.observations, pageId, { guard, components }]], {}, {})
  }

  private pageGrant(page: Page): DelegatedRoute | undefined {
    const id = pageGrantId(page.id)
    if (this.pageAccess.has(page.id)) return
    return { id, title: page.title, path: !page.path || page.path === '/' ? `/${page.id}` : page.path }
  }

  private pageFor(page: Page, access?: UiAccess): Page | undefined {
    if (this.allows(access, this.pageAccess.get(page.id) ?? this.pageManagement.get(page.id)) || this.canReadNative(access, page.id)) return page
    const grant = this.pageGrant(page)
    if (!grant || !access?.allows({ routeId: grant.id })) return
    const { id, title, icon, themeIcon, description } = page
    const observed = this.observations.get(id)
    const components = observed && access.allows(observed.guard) ? observed.components : []
    const shared = access.actor.userId ? (this.shared.get(id) ?? []).filter(component =>
      component.query ? this.allowsHandler(access, false, component.query, component.queryInput ?? {}) : access.allows({ capability: 'accounts.read' })) : []
    return { id, title, icon, themeIcon, description, path: grant.path, nav: true, components: [...components, ...shared] }
  }

  allowsHandler(access: UiAccess, mutation: boolean, id: string, input: Input) {
    if (!access.actor.userId && access.actor.role === 'user' && mutation) return false
    if (!mutation && this.canReadNative(access, this.nativeQueries.get(id))) return true
    const guard = (mutation ? this.actionAccess : this.queryAccess).get(id)
    if (!guard) return this.allows(access, undefined)
    const requirement = typeof guard === 'function' ? guard(input, access.actor) : guard
    if (!requirement) return false
    if (mutation && !requirement.capability && !requirement.scriptId) return access.allows({ capability: 'system.manage' })
    // A script-wide handler can read sibling accounts even if the caller adds an accountId.
    if (requirement.scriptId && !requirement.capability && !access.allows({ capability: 'workspace.manage' })) {
      return false
    }
    if (requirement.routeId && !requirement.capability && !access.allows({ capability: 'accounts.read' })) return false
    return this.allows(access, requirement)
  }

  allowsDownload(access: UiAccess, id: string, params: URLSearchParams) {
    if (access.actor.role === 'user' && !access.actor.userId) return false
    return this.allows(access, this.downloadAccess.get(id), params)
  }

  allowsRoute(access: UiAccess, path: string, input: Input) {
    if (access.actor.role === 'user' && !access.actor.userId) return false
    return this.allows(access, this.routeAccess.get(path), input)
  }

  private allows<T>(access: UiAccess | undefined, guard: UiGuard<T> | undefined, input?: T) {
    if (!access || access.actor.role === 'admin') return true
    const requirement = typeof guard === 'function' ? guard(input as T, access.actor) : guard
    if (!requirement) return guard === undefined && access.allows({ capability: 'system.manage' })
    const id = requirement.routeId
    const page = id?.startsWith(pageGrantPrefix) ? this.pages.get(id.slice(pageGrantPrefix.length)) : undefined
    return (!id || this.delegated.has(id) || !!page && this.pageGrant(page)?.id === id) && access.allows(requirement)
  }

  resolve(path: string, access?: UiAccess): Page | undefined {
    for (const page of this.pages.values()) {
      const canonical = page.path ?? `/${page.id}`
      if (canonical === path || ((access?.actor.role !== 'user' || canonical === '/') && `/${page.id}` === path)) {
        return this.pageFor(page, access)
      }
    }
    for (const [resolve, rules] of this.resolvers) {
      if (access?.actor.role === 'user' && (rules ? !this.allows(access, rules.match, path) : !this.allows(access, undefined))) continue
      const page = resolve(path, access?.actor)
      if (page) return page
    }
  }

  pageRoutes(ctx: Context, resolve: PageResolver, access?: ResolverAccess) {
    ctx.effect(() => {
      const routes = access?.routes ?? []
      const routeIds = new Set<string>()
      for (const route of routes) {
        assertDeclaredRouteId(route.id)
        if (this.delegated.has(route.id) || routeIds.has(route.id)) throw new Error(`重复注册授权路由: ${route.id}`)
        routeIds.add(route.id)
      }
      this.resolvers.set(resolve, access)
      for (const route of routes) this.delegated.set(route.id, route)
      return () => {
        this.resolvers.delete(resolve)
        for (const route of routes) this.delegated.delete(route.id)
      }
    })
  }

  route(ctx: Context, path: string, handler: (request: IncomingMessage, response: ServerResponse, data?: Input, actor?: AccessPrincipal) => Promise<void>,
    access?: UiGuard<Input>) {
    const entries: Registration[] = [[this.routes, path, handler]]
    if (access) entries.push([this.routeAccess, path, access])
    this.register(ctx, entries, {}, {})
  }

  download(ctx: Context, id: string, handler: (params: URLSearchParams, actor?: AccessPrincipal) => unknown, access?: UiGuard<URLSearchParams>) {
    const entries: Registration[] = [[this.downloads, id, handler]]
    if (access) entries.push([this.downloadAccess, id, access])
    this.register(ctx, entries, {}, {})
  }

  panel(ctx: Context, pluginId: string, components: Component[], queries: Record<string, Handler> = {}, actions: Record<string, Handler> = {}, access?: ScopeAccess) {
    this.register(ctx, [[this.panels, pluginId, components]], {}, {})
    this.scope(ctx, undefined, queries, actions, access)
  }

  scope(ctx: Context, page: Page | undefined, queries: Record<string, Handler> = {}, actions: Record<string, Handler> = {}, access?: ScopeAccess) {
    const entries: Registration[] = page ? [[this.pages, page.id, page]] : []
    if (page && access?.delegatedRead) {
      entries.push([this.nativeReads, page.id, { routeId: pageGrantId(page.id), capability: access.delegatedRead.capability }])
      for (const id of access.delegatedRead.queries ?? []) {
        if (!(Object.hasOwn(queries, id) || this.optionSources.has(id)) || Object.hasOwn(access.queries ?? {}, id)) throw new Error(`页面只读查询声明无效: ${id}`)
        entries.push([this.nativeQueries, id, page.id])
      }
    }
    if (access?.capability) {
      const guard = { capability: access.capability }
      if (page) entries.push([this.pageManagement, page.id, guard])
      for (const id of Object.keys(queries)) if (!Object.hasOwn(access.queries ?? {}, id)) entries.push([this.queryAccess, id, guard])
      for (const id of Object.keys(actions)) if (!Object.hasOwn(access.actions ?? {}, id)) entries.push([this.actionAccess, id, guard])
    }
    if (page && access?.page) {
      entries.push([this.pageAccess, page.id, access.page])
      const routeId = access.page.routeId
      if (routeId) {
        assertDeclaredRouteId(routeId)
        entries.push([this.delegated, routeId, { id: routeId, path: page.path ?? `/${page.id}`, title: page.title }])
      }
    }
    for (const [id, guard] of Object.entries(access?.queries ?? {})) {
      if (Object.hasOwn(queries, id)) entries.push([this.queryAccess, id, guard])
    }
    for (const [id, guard] of Object.entries(access?.actions ?? {})) {
      if (Object.hasOwn(actions, id)) entries.push([this.actionAccess, id, guard])
    }
    for (const [id, method] of Object.entries(access?.workflow ?? {})) {
      if (!Object.hasOwn(queries, id) && !Object.hasOwn(actions, id)) throw new Error(`向工作流开放的操作不在此作用域内: ${id}`)
      if (!method.name?.trim()) throw new Error(`向工作流开放的操作缺少名称: ${id}`)
      entries.push([this.workflowMethods, id, method])
    }
    this.register(ctx, entries, queries, actions)
  }

  /** Runs the listener whenever the set of operations opened to workflows changes. Returns a function that stops it. */
  watchWorkflowMethods(listener: () => void) {
    this.methodWatchers.add(listener)
    return () => { this.methodWatchers.delete(listener) }
  }

  private register(ctx: Context, entries: Registration[], queries: Record<string, Handler>, actions: Record<string, Handler>) {
    ctx.effect(() => {
      const pending = [...entries]
      for (const [id, value] of Object.entries(queries)) pending.push([this.queries, id, value])
      for (const [id, value] of Object.entries(actions)) pending.push([this.actions, id, value])
      for (const [map, id] of pending) if (map.has(id)) throw new Error(`重复注册页面或操作: ${id}`)
      for (const [map, id, value] of pending) map.set(id, value)
      const opened = pending.some(([map]) => map === this.workflowMethods)
      const announce = () => { if (opened) for (const listener of [...this.methodWatchers]) listener() }
      announce()
      return () => {
        for (const [map, id] of pending) map.delete(id)
        announce()
      }
    })
  }
}
