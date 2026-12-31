import { type Context } from 'cordis'
import { randomUUID } from 'node:crypto'
import { realpathSync, watch } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { describeSchema, parseConfig, type SchemaNode, type Schema } from './schema.ts'
import type { AccessLevel, AccessPrincipal, AccessRequirement, ChangeScope } from './access.ts'
import { adminLevel, defaultLevel } from './access-policy.ts'
import { checkFieldForm, checkFieldList, type FieldForm, type FieldList } from './field-forms.ts'
import { checkFields, checkForm, fieldsForLevel, type Field, type FieldCondition, type OptionQuery, type OptionResult } from './fields.ts'
import { clearSecretsKey, Redactor } from './field-secrets.ts'
import { ConfirmationRequired, Confirmations } from './confirmations.ts'
import type { OperationRecord } from './operation-records.ts'
import type { ContractException } from './managed-files.ts'
import {
  checkOperation, fieldParams, operationEffect, optionParams, schemaParams,
  type Capabilities, type OperationEntry, type OperationKind, type OperationSpec,
} from './operations.ts'
import { checkOptionSource, optionQuery, OptionSources, type OptionSourceSpec } from './option-sources.ts'
import type { ScriptManager } from './script-manager.ts'

export type Input = Record<string, unknown>
export type Handler = (input: Input, actor?: AccessPrincipal, isCurrent?: () => boolean) => unknown | Promise<unknown>
type Registration = [Map<string, unknown>, string, unknown]
/** A level, or a requirement that also names what the operation works on (docs/contracts/access.md). */
export type UiRule = AccessLevel | AccessRequirement
/**
 * Who may use a query, action, route, download or option source. Without one only level 4 may. A function sees the input
 * and returns undefined to refuse. The host adds the scriptId and accountId of the input to what the guard returns.
 */
export type UiGuard<T> = UiRule | ((input: T, actor?: AccessPrincipal) => UiRule | undefined)
/** `preview` shows what another account sees: everything that changes something is refused. */
export type UiAccess = { actor: AccessPrincipal; allows: (requirement?: AccessRequirement) => boolean; preview?: boolean
  /** The caller as it is now, or undefined once it signed out or became somebody else. Without it the access stays as given. */
  current?(): UiAccess | undefined
  /** Waits while a hot reload rebuilds the services behind the caller. */
  settled?(): Promise<unknown> }
export type { Confirmation } from './confirmations.ts'
export type { Capabilities, OperationEffect, OperationEntry, OperationKind, OperationSpec } from './operations.ts'
/** `level` sees the route by itself. `openable` routes can also be opened to single accounts below that level. */
export type DelegatedRoute = { id: string; path: string; title: string; level?: AccessLevel; openable?: boolean }
const pageGrantPrefix = 'page:'
export const pageGrantId = (pageId: string) => pageGrantPrefix + pageId

function assertDeclaredRouteId(id: string) {
  if (id.startsWith(pageGrantPrefix)) throw new Error('插件授权路由 ID 不能使用 page: 前缀')
}

type ScopeAccess = {
  /** What the queries and actions of this scope do, keyed by their ID (docs/contracts/capabilities.md §2.3). */
  operations?: Record<string, OperationSpec>
  /** Level of the page and of every query and action without an entry of its own below. 4 when left out. */
  level?: AccessLevel
  page?: UiRule
  queries?: Record<string, UiGuard<Input>>
  actions?: Record<string, UiGuard<Input>>
  /**
   * Operations that other pages use as well. The rest closes together with the page of this scope when it is hidden from an
   * account or its level is raised (docs/contracts/capabilities.md §2.6).
   */
  shared?: readonly string[]
  /**
   * Fields of the form behind an action, for forms on pages built per request. The host checks the input with them before
   * the action runs. Forms on registered pages, panels and in `detailComponents` are found without it (docs/contracts/ui.md §2.4).
   */
  forms?: Record<string, FormFields>
}
/** A function may return undefined when the input does not come from a form it knows; nothing is checked then. */
export type FormFields = readonly Field[] | ((input: Input, actor?: AccessPrincipal) => readonly Field[] | undefined)
type PageResolver = (path: string, actor?: AccessPrincipal) => Page | undefined
type ResolverAccess = { match: (path: string, actor?: AccessPrincipal) => UiRule | undefined; routes?: DelegatedRoute[] }
export type { Field, FieldAction, FieldCondition, FieldExtra, FieldKind, FieldOf, FieldOption, FieldScalar, OptionQuery, OptionResult } from './fields.ts'
export type { FieldForm, FieldList, FormAction, FormBlock, FormNotice, FormTask, ListItem, ListItemField, ListItemType } from './field-forms.ts'
/** What the server does with a field value beyond the checks of its kind. */
export type FieldHooks = {
  /** Called after the kind's base checks: throws a Chinese message when invalid, otherwise returns the value to store. */
  parse?(value: unknown, field: Field): unknown
  /** For values with parts that only some levels may see or change, e.g. a JSON text with a device setting. */
  level?: {
    /** Turns the stored value into what a caller of `level` sees. Throws when it cannot be shown; the host leaves the field out. */
    read(stored: unknown, level: AccessLevel): unknown
    /** Merges the value a caller of `level` submitted with the stored value. Throws when invalid. */
    merge(submitted: unknown, stored: unknown, level: AccessLevel): unknown
  }
}
/**
 * Describes the sub form of `form` fields or the items of `list` fields (docs/contracts/ui.md §2.6). `load` receives the
 * values of the field's sourceBy / sourceInputs and the form's scriptId / accountId.
 */
export type FormSourceSpec = FieldHooks & {
  access?: UiGuard<Input>
} & ({ kind: 'form'; load(values: Input, actor?: AccessPrincipal, isCurrent?: () => boolean): FieldForm | Promise<FieldForm> }
  | { kind: 'list'; load(values: Input, actor?: AccessPrincipal, isCurrent?: () => boolean): FieldList | Promise<FieldList> })
/**
 * Hands out one saved secret at a time to level 4 or 5 over a trusted connection (docs/contracts/credentials.md §2.5).
 * `input` only names the secret. The result goes straight to the caller: do not log or keep it.
 */
export type SecretSourceSpec = {
  /** 4 when left out; lower levels are refused. */
  level?: AccessLevel
  /** Returns undefined when nothing is saved. Errors are shown to the caller, so keep values out of them. */
  reveal(input: Input, actor: AccessPrincipal): string | undefined | Promise<string | undefined>
}
/** Optional title order, descriptions, initial collapse state and level for the sections a form's fields name. */
export type FormSection = { title: string; description?: string; collapsed?: boolean; level?: AccessLevel }
/** A toggle action receives the row ID and the requested boolean value as `{ id, value }`. */
export type TableColumn = { key: string; label: string; toggle?: string }
export type Component = {
  type: 'metrics' | 'table' | 'form' | 'logs' | 'text' | 'choices' | 'plugin-manager' | 'schema-form' | 'plugin-config'; title: string
  /** Lowest level that gets this component. It also disappears for callers its query or action refuses. */
  level?: AccessLevel
  /** Shows a form without letting the caller submit it. */
  readonly?: boolean
  /** Page tab this belongs to, see docs/contracts/ui.md §2.8. */
  tab?: string
  /** A form behind a button of its title. */
  dialog?: true
  /** Beside the other components on wide screens, after them on narrow ones. */
  aside?: true
  /** A text that starts closed; neighbours share one card. */
  collapsed?: true
  query?: string; action?: string; text?: string; fields?: Field[]; download?: string; downloadAvailableQuery?: string; binaryDownload?: boolean; result?: boolean
  queryInput?: Input; initial?: Input; fixed?: Input; submitLabel?: string; successHref?: string; sections?: FormSection[]
  preview?: 'theme'
  schema?: SchemaNode; initialValue?: unknown
  items?: { label: string; href: string; description?: string; tag?: string; icon?: string; group?: string; access?: UiRule }[]
  /** A row action with `menu` stays behind 「更多」. */
  columns?: TableColumn[]; rowActions?: { id?: string; href?: string; label: string; result?: boolean; confirm?: string; visibleWhen?: FieldCondition; menu?: true }[]
  /** Action that moves a dragged table row, given `{ id, to }`: row `id` takes the place row `to` has. */
  reorder?: string
}
/** `group` puts the tabs under headings in a navigation at the side. */
export type PageTab = { id: string; label: string; href: string; group?: string }
/** `level` is the lowest level that sees the page, 4 when left out (docs/contracts/access.md). */
export type Page = { id: string; title: string; level?: AccessLevel; icon?: string; themeIcon?: string; description?: string; path?: string; nav?: boolean; parent?: string; parentNavFallback?: true; view?: string; layout?: 'full'; links?: { label: string; href: string; primary?: boolean; external?: boolean }[]; tabs?: PageTab[]; activeTab?: string; components: Component[]
  /** Path to show instead for this caller, for example the only entry of a list. Ignored when they may not open it. */
  open?: (actor: AccessPrincipal) => string | undefined }

/**
 * One thing a plugin opened, for the overview in its details. `level` may change it, `readLevel` sees it.
 * Without `level` a guard decides for each object.
 */
export type LevelEntry = { kind: 'page' | 'config' | 'field' | 'operation'; label: string; detail?: string; level?: AccessLevel; readLevel?: AccessLevel }
type Declared = { ctx: Context; entries: () => LevelEntry[] }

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
type ClientView = { ownerPage?: string; root: string; entry: string; revision: string; access?: UiRule }

export { DownloadFile } from './download.ts'

function record(value: unknown): value is Input {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Downloads take their input as search parameters, as they are plain links in the console. */
function searchParams(input: Input) {
  return new URLSearchParams(Object.entries(input).flatMap(([key, value]) => value === undefined || value === null ? [] : [[key, String(value)]]))
}

/** The requirement a rule stands for. */
function requirementOf(rule: UiRule | undefined): AccessRequirement {
  return typeof rule === 'number' ? { level: rule } : rule ?? {}
}

/** `invoke` refused or did not find an operation. `status` is the HTTP status that says the same. */
export class OperationError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'OperationError'
    this.status = status
  }
}

/** By name, as the registry may come from another bundle than its caller. */
export function operationStatus(error: unknown): number | undefined {
  return error instanceof Error && error.name === 'OperationError' ? (error as OperationError).status : undefined
}

type OperationSink = (actor: AccessPrincipal, entry: Omit<OperationRecord, 'id' | 'at' | 'userId' | 'username' | 'token'>) => Promise<void>
/** `confirmation` is the code from ConfirmationRequired. An aborted `signal` keeps the operation from starting. */
export type InvokeOptions = { confirmation?: string; signal?: AbortSignal }
const secretKey = /pass(?:word|wd)?|secret|token|send-?key|api[-_]?key|authorization|cookie|credential|cdk/iu

type Download = (params: URLSearchParams, actor?: AccessPrincipal) => unknown
type RouteHandler = (request: IncomingMessage, response: ServerResponse, data?: Input, actor?: AccessPrincipal, access?: UiAccess) => Promise<void>

export class UiRegistry {
  pages = new Map<string, Page>()
  queries = new Map<string, Handler>()
  actions = new Map<string, Handler>()
  downloads = new Map<string, Download>()
  panels = new Map<string, Component[]>()
  routes = new Map<string, RouteHandler>()
  private resolvers = new Map<PageResolver, ResolverAccess | undefined>()
  private readonly pageAccess = new Map<string, UiRule>()
  /** Components shown instead of a page to callers the page itself refuses, in registration order. */
  private readonly standIns = new Map<string, { requirement: AccessRequirement; components: Component[] }[]>()
  private readonly queryAccess = new Map<string, UiGuard<Input>>()
  private readonly actionAccess = new Map<string, UiGuard<Input>>()
  private readonly actionForms = new Map<string, FormFields>()
  private readonly downloadAccess = new Map<string, UiGuard<URLSearchParams>>()
  private readonly routeAccess = new Map<string, UiGuard<Input>>()
  /** The page each query and action closes with, by operation ID. */
  private readonly operationPages = new Map<string, string>()
  private readonly delegated = new Map<string, DelegatedRoute>()
  /** What plugins tell about their operations, by operation ID. */
  readonly operationSpecs = new Map<string, OperationSpec>()
  private readonly operationWatchers = new Set<() => void>()
  private readonly confirmations = new Confirmations()
  private operationSink?: OperationSink
  private clients = new Map<string, ClientView>()
  private images = new Map<string, ClientView>()
  private readonly formSources = new Map<string, FormSourceSpec>()
  private readonly secretSources = new Map<string, SecretSourceSpec>()
  private readonly changed: (concerns?: ChangeScope) => void
  private readonly scripts?: () => ScriptManager | undefined
  private readonly optionSources: OptionSources
  /** Who registered what, for `levelsOf`. */
  private readonly declared = new Set<Declared>()

  /** `cacheDir` holds the option cache; `scripts` resolves the scriptId / accountId option queries name; `fetch` is the `mas.network` fetch cloud options use. */
  constructor(changed: (concerns?: ChangeScope) => void = () => {}, options: { cacheDir?: string; scripts?: () => ScriptManager | undefined; fetch?: () => typeof globalThis.fetch | undefined } = {}) {
    this.changed = changed
    this.scripts = options.scripts
    this.optionSources = new OptionSources({
      cacheDir: options.cacheDir,
      script: id => options.scripts?.()?.get(id),
      account: id => options.scripts?.()?.getAccount(id),
      installation: id => options.scripts?.()?.installation(id),
      fetch: (input, init) => (options.fetch?.() ?? globalThis.fetch)(input, init),
    })
  }

  /**
   * Registers the option source `name` (docs/contracts/options.md §2.3) for the lifetime of the scope. It is also the query
   * `name`, taking an OptionQuery and returning an OptionResult. cloud / localFormat / fallback need the matching exception.
   */
  optionSource(ctx: Context, name: string, spec: OptionSourceSpec, exceptions?: readonly ContractException[]) {
    checkOptionSource(name, spec, exceptions)
    // The host hands the named script and account to the source, so the caller must be allowed to use them.
    const guard: UiGuard<Input> = (input, actor) => {
      const values = record(input?.values) ? input.values : {}
      const access = spec.access
      return this.withOwner(typeof access === 'function' ? access(values, actor) : requirementOf(access), values)
    }
    const handler: Handler = (input, actor) => {
      const query = optionQuery(input)
      // Values the caller cannot change come from the stored configuration, not from the request.
      const values = spec.adapter && actor && actor.level < adminLevel
        ? this.scripts?.()?.queryValues(spec.adapter, name, query.values ?? {}, actor.level) : undefined
      return this.optionSources.resolve(name, values ? { ...query, values } : query, actor)
    }
    ctx.effect(() => {
      if (this.queries.has(name)) throw new Error(`重复注册页面或操作: ${name}`)
      const remove = this.optionSources.add(name, spec)
      this.queries.set(name, handler)
      this.queryAccess.set(name, guard)
      const declared: Declared = { ctx, entries: () => [this.operationLevel(name, spec.access)] }
      this.declared.add(declared)
      return () => {
        this.declared.delete(declared)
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
    options: { context?: Readonly<Input>; previous?: Readonly<Input>; keys?: readonly string[]; unread?: 'ignore' } = {}) {
    return this.optionSources.checkSourcedValues(fields, input, options)
  }

  /** Register the browser bundle for a page's view id for this Cordis scope. Without `access` it follows `ownerPage`, or needs level 4. */
  client(ctx: Context, id: string, options: { root: string; entry: string; access?: UiRule; ownerPage?: string }) {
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

  /** Registers the form source `name` for the lifetime of the scope. It is also the query `name`; the host checks what it returns. */
  formSource(ctx: Context, name: string, spec: FormSourceSpec) {
    this.register(ctx, [[this.formSources, name, spec], ...spec.access === undefined ? [] : [[this.queryAccess, name, spec.access] as Registration]], {
      [name]: async (values, actor, isCurrent) => spec.kind === 'form'
        ? checkFieldForm(name, await spec.load(values ?? {}, actor, isCurrent)) : checkFieldList(name, await spec.load(values ?? {}, actor, isCurrent)),
    }, {})
  }

  /** The server-side hooks of a field, from its form source. */
  hooksFor(field: Field): FieldHooks | undefined {
    return field.form ? this.formSources.get(field.form) : undefined
  }

  /** Registers the secret source `name` for the lifetime of the scope. It is no query, so nothing else can call it. */
  secretSource(ctx: Context, name: string, spec: SecretSourceSpec) {
    if ((spec.level ?? adminLevel) < adminLevel) throw new Error(`密文源 ${name} 的等级不能低于 ${adminLevel}`)
    this.register(ctx, [[this.secretSources, name, spec]], {}, {})
  }

  /** The secret source `name` when the caller may use it. Previews show what others see, so they never may. */
  secretSourceFor(access: UiAccess, name: string): SecretSourceSpec | undefined {
    const spec = this.secretSources.get(name)
    return spec && !access.preview && access.actor.level >= (spec.level ?? adminLevel) ? spec : undefined
  }

  hasSecretSource(name: string) {
    return this.secretSources.has(name)
  }

  /** Publish one image owned by a plugin for the lifetime of its scope. */
  image(ctx: Context, id: string, file: string, access: UiRule = 2) {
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

  private allowsClient(client: ClientView, access?: UiAccess) {
    if (!access) return true
    return access.allows(client.access === undefined && client.ownerPage ? this.pageRequirement(client.ownerPage) : requirementOf(client.access))
  }

  /** Whether a link inside the console leads somewhere for the caller. Links that depend on a row are kept. */
  private reachable(href: string, access: UiAccess) {
    if (!href.startsWith('/') || href.startsWith('//') || href.startsWith('/api/') || href.includes('{')) return true
    const path = href.replace(/[?#].*$/u, '').replace(/(?<=.)\/$/u, '')
    for (const page of this.pages.values()) {
      if ((page.path ?? `/${page.id}`) === path || `/${page.id}` === path) {
        return access.allows(this.pageRequirement(page.id)) || this.standInsFor(page.id, access).length > 0
      }
    }
    return [...this.resolvers.values()].some(rules => {
      const rule = rules ? rules.match(path, access.actor) : {}
      return rule !== undefined && access.allows(requirementOf(rule))
    }) || access.actor.level >= adminLevel
  }

  /** A component as the caller gets it, or undefined when its level, query, action or fields leave nothing for them. */
  private componentFor(component: Component, access: UiAccess): Component | undefined {
    if (component.level !== undefined && access.actor.level < component.level) return
    if (component.type === 'plugin-config' && !this.allowsHandler(access, false, 'plugins.detail', component.fixed ?? {})) return
    if (component.query && !this.allowsHandler(access, false, component.query, component.queryInput ?? {})) return
    if (component.action && !this.offersAction(access, component.action, { ...component.initial, ...component.fixed })) return
    const result = { ...component }
    if (component.items) {
      result.items = component.items.flatMap(({ access: rule, ...item }) =>
        (rule === undefined || access.allows(requirementOf(rule))) && this.reachable(item.href, access) ? [item] : [])
      if (component.items.length && !result.items.length) return
    }
    if (component.rowActions) result.rowActions = component.rowActions.filter(action => !action.id || this.offersAction(access, action.id, component.queryInput ?? {}))
    if (component.reorder && !this.offersAction(access, component.reorder, component.queryInput ?? {})) delete result.reorder
    if (component.columns) result.columns = component.columns.map(column => {
      if (!column.toggle || this.offersAction(access, column.toggle, component.queryInput ?? {})) return column
      const { toggle: _toggle, ...plain } = column
      return plain
    })
    if (component.fields) {
      const values = { ...component.initial, ...component.fixed }
      result.fields = fieldsForLevel(component.fields, access.actor.level, {
        values, sections: component.sections, fallback: 1, readonly: component.readonly,
      })
      if (component.fields.length && !result.fields.length) return
      result.fields = result.fields.map(field => {
        if (!field.actions && !field.reveal) return field
        const shown = { ...field }
        if (field.actions) shown.actions = field.readonly ? undefined : field.actions.filter(action => this.offersAction(access, action.id, values))
        if (field.reveal && !this.secretSourceFor(access, field.reveal.source)) delete shown.reveal
        return shown
      })
      const kept = new Set(result.fields.map(field => field.key))
      const removed = new Set(component.fields.filter(field => !kept.has(field.key)).map(field => field.key))
      if (removed.size && component.initial) result.initial = Object.fromEntries(Object.entries(component.initial).filter(([key]) => !removed.has(key)))
      if (component.sections) result.sections = component.sections.filter(section => result.fields!.some(field => field.section === section.title))
    }
    return result
  }

  /** A page with only what the caller may use, or undefined when nothing of it is left. */
  private clip(page: Page, access: UiAccess | undefined): Page | undefined {
    if (!access) return page
    const components = page.components.flatMap(component => this.componentFor(component, access) ?? [])
    const client = page.view ? this.clients.get(page.view) : undefined
    const viewed = !!page.view && (!client || this.allowsClient(client, access))
    if (page.components.length && !components.length && !viewed) return
    if (client && !viewed && !page.components.length) return
    return { ...page, components,
      ...page.links && { links: page.links.filter(link => link.external || this.reachable(link.href, access)) },
      ...page.tabs && { tabs: page.tabs.filter(tab => tab.id === page.activeTab || this.reachable(tab.href, access)) } }
  }

  /** What the browser gets of a page returned by `resolve` or `visiblePages`. */
  describePage(page: Page, access?: UiAccess) {
    const moduleFor = (id: string | undefined) => {
      if (!id) return
      const client = this.clients.get(id)
      if (client && this.allowsClient(client, access)) return `${viewAssetPrefix}${id}/${client.revision}/${client.entry}`
    }
    const { parentNavFallback, open: _open, ...layout } = page
    if (parentNavFallback && page.parent && !this.resolve(page.parent, access)) {
      delete layout.parent
      delete layout.nav
    }
    return { ...layout, viewModule: moduleFor(page.view) }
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
      if (!access.allows({ level: route.level, routeId: route.id })) continue
      const page = this.resolve(route.path, access)
      if (page && !visible.has(page.id)) visible.set(page.id, page)
    }
    return [...visible.values()]
  }

  /** Routes whose visibility can be set per login account: hidden from who sees them, or opened to who does not. */
  delegatedRoutes(): DelegatedRoute[] {
    const opened = new Set<string>()
    for (const guards of [this.queryAccess, this.actionAccess, this.downloadAccess, this.routeAccess]) {
      for (const guard of guards.values()) if (typeof guard === 'object' && guard.routeId) opened.add(guard.routeId)
    }
    return [...[...this.pages.values()].flatMap(page => {
      const { level = defaultLevel, routeId } = this.pageRequirement(page.id)
      if (routeId !== pageGrantId(page.id)) return []
      const standIns = this.standIns.get(page.id) ?? []
      return [{ id: routeId, title: page.title, path: !page.path || page.path === '/' ? `/${page.id}` : page.path,
        level: standIns.reduce((lowest, item) => (item.requirement.level ?? defaultLevel) < lowest ? item.requirement.level! : lowest, level),
        openable: opened.has(routeId) || standIns.length > 0 }]
    }), ...[...this.delegated.values()].map(route => ({ level: defaultLevel, openable: true, ...route }))]
  }

  /**
   * Shows `components` instead of the page `pageId` to callers the page itself refuses. By default an administrator opens
   * the page to them one by one; with `level` everybody from that level on gets it.
   */
  standIn(ctx: Context, pageId: string, components: Component[], level?: AccessLevel) {
    const item = { requirement: { level, routeId: pageGrantId(pageId) }, components }
    ctx.effect(() => {
      this.standIns.set(pageId, [...this.standIns.get(pageId) ?? [], item])
      const declared: Declared = { ctx, entries: () => [{ kind: 'page', label: this.pages.get(pageId)?.title ?? pageId, detail: '替代内容', level: level ?? defaultLevel }] }
      this.declared.add(declared)
      return () => {
        this.declared.delete(declared)
        const rest = (this.standIns.get(pageId) ?? []).filter(other => other !== item)
        if (rest.length) this.standIns.set(pageId, rest)
        else this.standIns.delete(pageId)
      }
    })
  }

  private standInsFor(pageId: string, access: UiAccess) {
    return (this.standIns.get(pageId) ?? []).filter(item => access.allows(item.requirement))
  }

  /** What opening a page asks for. Pages are routes of their own, so they can be hidden or opened per account. */
  private pageRequirement(pageId: string): AccessRequirement {
    return { routeId: pageGrantId(pageId), ...requirementOf(this.pageAccess.get(pageId) ?? this.pages.get(pageId)?.level) }
  }

  private pageFor(page: Page, access?: UiAccess): Page | undefined {
    if (!access) return page
    if (access.allows(this.pageRequirement(page.id))) {
      const own = this.clip(page, access)
      if (own) return own
    }
    const components = this.standInsFor(page.id, access).flatMap(item => item.components)
    if (!components.length) return
    const { id, title, icon, themeIcon, description } = page
    return this.clip({ id, title, icon, themeIcon, description, path: !page.path || page.path === '/' ? `/${id}` : page.path, nav: true, components }, access)
  }

  /** The requirement of a guard for one input, or undefined when it refuses. */
  private evaluate<T>(guard: UiGuard<T> | undefined, input: T, actor: AccessPrincipal): AccessRequirement | undefined {
    const rule = typeof guard === 'function' ? guard(input, actor) : guard ?? {}
    return rule === undefined ? undefined : requirementOf(rule)
  }

  /** Adds the script and account an input names to a requirement, so a guard that forgot them still protects them. */
  private withOwner(rule: UiRule | undefined, input: Readonly<Input>): AccessRequirement | undefined {
    if (rule === undefined) return
    const requirement = { ...requirementOf(rule) }
    for (const key of ['scriptId', 'accountId'] as const) {
      const value = input[key]
      if (key in requirement || value === undefined || value === null || value === '') continue
      requirement[key] = typeof value === 'string' ? value : ''
    }
    return requirement
  }

  allowsHandler(access: UiAccess, mutation: boolean, id: string, input: Input) {
    // Guests only read, and a preview never changes anything.
    if (mutation && (access.actor.level === 1 || access.preview)) return false
    const requirement = this.withOwner(this.evaluate((mutation ? this.actionAccess : this.queryAccess).get(id), input, access.actor), input)
    return !!requirement && access.allows(requirement) && !this.closedWithPage(access, id, requirement)
  }

  /**
   * Whether the page an operation belongs to was taken away from a caller whose level is enough for it. Callers below the
   * declared level never had the page, so what a guard opened to them on purpose stays open.
   */
  private closedWithPage(access: UiAccess, id: string, requirement: AccessRequirement) {
    const pageId = this.operationPages.get(id)
    if (pageId === undefined || requirement.routeId !== undefined || !this.pages.has(pageId)) return false
    const page = this.pageRequirement(pageId)
    return access.actor.level >= (page.level ?? defaultLevel) && !access.allows(page)
  }

  /** Whether the caller may use an operation with this input right now. */
  mayInvoke(access: UiAccess, kind: OperationKind, id: string, input: Input = {}) {
    return kind === 'download' ? this.allowsDownload(access, id, searchParams(input)) : this.allowsHandler(access, kind === 'action', id, input)
  }

  /**
   * Runs an operation for a caller from outside: the console, MCP and other ways in all come through here
   * (docs/contracts/capabilities.md §2.2). Do not call handlers from the maps on behalf of such a caller.
   */
  async invoke(access: UiAccess, kind: OperationKind, id: string, input: Input = {}, options: InvokeOptions = {}): Promise<unknown> {
    // Looked up before running it: the action may remove what the input names.
    const targets = this.targetsOf(input)
    try {
      const result = await this.run(access, kind, id, input, options)
      if (kind === 'action') await this.recordOperation(access, kind, id, input, targets, 'success')
      return result
    } catch (error) {
      const outcome = operationStatus(error) === 403 ? 'denied' : error instanceof ConfirmationRequired ? 'confirmation' : 'error'
      if (kind === 'action' || outcome === 'denied') await this.recordOperation(access, kind, id, input, targets, outcome, error)
      throw error
    }
  }

  /** Hands every action and every refusal to `sink`, for the lifetime of the scope. */
  recordWith(ctx: Context, sink: OperationSink) {
    ctx.effect(() => {
      this.operationSink = sink
      return () => { if (this.operationSink === sink) this.operationSink = undefined }
    })
  }

  /** The script and game account an input names, also when it only has the ID of one of them. */
  private targetsOf(input: Input): { scriptId?: string; accountId?: string } {
    const scripts = this.scripts?.()
    const named = (key: string) => typeof input[key] === 'string' && input[key] ? input[key] : undefined
    const id = named('id')
    const accountId = named('accountId') ?? (id && scripts?.getAccount(id) ? id : undefined)
    const scriptId = named('scriptId') ?? (accountId ? scripts?.getAccount(accountId)?.scriptId : id && scripts?.get(id) ? id : undefined)
    return { ...scriptId && { scriptId }, ...accountId && { accountId } }
  }

  private async recordOperation(access: UiAccess, kind: OperationKind, operation: string, input: Input, targets: { scriptId?: string; accountId?: string },
    result: OperationRecord['result'], error?: unknown) {
    if (!this.operationSink || access.actor.level === 1 || access.preview) return
    let message: string | undefined
    if (result === 'error') {
      const redactor = new Redactor()
      const collect = (value: unknown, secret: boolean) => {
        if (typeof value === 'string') { if (secret) redactor.add(value) }
        else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) collect(item, secret || secretKey.test(key))
      }
      collect(input, false)
      message = redactor.text(error instanceof Error ? error.message : String(error))
    }
    try {
      await this.operationSink(access.actor, { operation: operation.slice(0, 200), kind, ...targets, fields: Object.keys(input), result, ...message && { error: message } })
    } catch { /* The operation itself is over, a record that cannot be saved does not change its result. */ }
  }

  /** What an access token has to confirm before a destructive or host operation runs (docs/contracts/capabilities.md §2.4). */
  private confirm(access: UiAccess, kind: OperationKind, id: string, input: Input, code: string | undefined) {
    const { token } = access.actor
    const spec = this.specOf(kind, id)
    const effect = operationEffect(kind, spec)
    if (!token || effect !== 'destructive' && effect !== 'host') return
    if (code !== undefined) {
      if (this.confirmations.redeem(code, token.id, kind, id, input)) return
      throw new OperationError(409, '确认码无效、已过期，或操作内容已改变。请重新调用并再次向用户确认')
    }
    if (kind === 'action') this.checkedInput(id, input, access.actor)
    const { scriptId, accountId } = this.targetsOf(input)
    const scripts = this.scripts?.()
    const script = scriptId && scripts?.get(scriptId), account = accountId && scripts?.getAccount(accountId)
    const known = new Set([scriptId, accountId])
    throw new ConfirmationRequired({ operation: id, name: spec?.name ?? id, effect, ...spec?.description && { description: spec.description }, targets: [
      ...script ? [{ label: '托管', value: script.name }] : [], ...account ? [{ label: '账号', value: account.name }] : [],
      ...Object.entries(input).flatMap(([key, value]) => ['string', 'number', 'boolean'].includes(typeof value) && !secretKey.test(key) && !known.has(value as string)
        ? [{ label: key, value: String(value).slice(0, 200) }] : [])],
    ...this.confirmations.issue(token.id, kind, id, input) })
  }

  private async run(access: UiAccess, kind: OperationKind, id: string, input: Input, { confirmation, signal }: InvokeOptions): Promise<unknown> {
    const mutation = kind === 'action'
    const handler = kind === 'download' ? this.downloads.get(id) : (mutation ? this.actions : this.queries).get(id)
    if (!handler && access.actor.role === 'admin') throw new OperationError(404, '当前插件未注册此操作')
    if (!handler || !this.mayInvoke(access, kind, id, input)) {
      if (mutation && access.actor.token && this.evaluate(this.actionAccess.get(id), input, access.actor)?.interactive) {
        throw new OperationError(403, '此操作需要本人在网页上完成，不能使用访问令牌')
      }
      throw new OperationError(403, access.preview && mutation ? '预览时不能执行操作' : '无权执行此操作')
    }
    const isCurrent = () => {
      const active = access.current ? access.current() : access
      return !!active && this.mayInvoke(active, kind, id, input)
    }
    this.confirm(access, kind, id, input, confirmation)
    signal?.throwIfAborted()
    // Asked before running it: the guard may look up what the action removes.
    const concerns = mutation ? this.changesOf(access.actor, id, input) : undefined
    const data = kind === 'download' ? await (handler as Download)(searchParams(input), access.actor) : await (handler as Handler)(input, access.actor, isCurrent)
    if (mutation) this.changed(concerns)
    else {
      await access.settled?.()
      if (!isCurrent()) throw new OperationError(403, '访问权限已变更')
    }
    return data
  }

  /**
   * Whom an action concerns once it is done (docs/contracts/access.md §2.10). Ask before running it: the guard may look up
   * what the action removes.
   */
  changesOf(actor: AccessPrincipal, id: string, input: Input): ChangeScope | undefined {
    const requirement = this.withOwner(this.evaluate(this.actionAccess.get(id), input, actor), input)
    if (!requirement) return
    const { level = defaultLevel, scriptId, accountId } = requirement
    // Whoever changes an account, its owner sees the same record.
    if (scriptId || accountId) return { level: 2, ...scriptId ? { scriptId } : {}, ...accountId ? { accountId } : {} }
    if (level >= 3) return level
    return actor.userId === undefined ? undefined : { userId: actor.userId }
  }

  /**
   * Whether to offer an action whose input is only known in part. What the guard needs from the missing part is checked
   * when the action runs, so only refusals that cannot change count here.
   */
  private offersAction(access: UiAccess, id: string, known: Input) {
    if (access.actor.level === 1) return false
    const guard = this.actionAccess.get(id)
    let requirement: AccessRequirement | undefined
    try { requirement = this.withOwner(this.evaluate(guard, known, access.actor), known) } catch { return true }
    if (!requirement) return typeof guard === 'function'
    if (this.closedWithPage(access, id, requirement)) return false
    const { scriptId, accountId, permit, ...rest } = requirement
    return access.allows(scriptId || accountId ? { ...rest, permit, ...scriptId ? { scriptId } : {}, ...accountId ? { accountId } : {} } : rest)
  }

  allowsDownload(access: UiAccess, id: string, params: URLSearchParams) {
    if (access.actor.level === 1) return false
    const requirement = this.withOwner(this.evaluate(this.downloadAccess.get(id), params, access.actor), Object.fromEntries(params))
    return !!requirement && access.allows(requirement)
  }

  allowsRoute(access: UiAccess, path: string, input: Input) {
    if (access.actor.level === 1 || access.preview) return false
    const requirement = this.withOwner(this.evaluate(this.routeAccess.get(path), input, access.actor), input)
    return !!requirement && access.allows(requirement)
  }

  resolve(path: string, access?: UiAccess): Page | undefined {
    for (const page of this.pages.values()) {
      const canonical = page.path ?? `/${page.id}`
      if (canonical === path || `/${page.id}` === path) {
        const target = access && page.open?.(access.actor)
        return (target && target !== path ? this.resolve(target, access) : undefined) ?? this.pageFor(page, access)
      }
    }
    for (const [resolve, rules] of this.resolvers) {
      if (access) {
        const rule = rules ? rules.match(path, access.actor) : {}
        // Paths a resolver does not name in `match` are for administrators.
        if (!access.allows(requirementOf(rule))) continue
      }
      const page = resolve(path, access?.actor)
      if (page) return this.clip(page, access)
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
      const declared: Declared = { ctx, entries: () => routes.length
        ? routes.map(route => ({ kind: 'page', label: route.title, detail: route.path, level: route.level ?? defaultLevel }))
        : [{ kind: 'page', label: '动态页面', level: access ? undefined : defaultLevel }] }
      this.declared.add(declared)
      return () => {
        this.declared.delete(declared)
        this.resolvers.delete(resolve)
        for (const route of routes) this.delegated.delete(route.id)
      }
    })
  }

  route(ctx: Context, path: string, handler: RouteHandler,
    access?: UiGuard<Input>) {
    const entries: Registration[] = [[this.routes, path, handler]]
    if (access !== undefined) entries.push([this.routeAccess, path, access])
    this.register(ctx, entries, {}, {})
  }

  download(ctx: Context, id: string, handler: (params: URLSearchParams, actor?: AccessPrincipal) => unknown, access?: UiGuard<URLSearchParams>, spec?: OperationSpec) {
    const entries: Registration[] = [[this.downloads, id, handler]]
    if (spec) {
      checkOperation(id, spec)
      entries.push([this.operationSpecs, id, spec])
    }
    if (access !== undefined) entries.push([this.downloadAccess, id, access])
    this.register(ctx, entries, {}, {})
  }

  panel(ctx: Context, pluginId: string, components: Component[], queries: Record<string, Handler> = {}, actions: Record<string, Handler> = {}, access?: ScopeAccess) {
    this.register(ctx, [[this.panels, pluginId, components]], {}, {})
    this.scope(ctx, undefined, queries, actions, access)
  }

  scope(ctx: Context, page: Page | undefined, queries: Record<string, Handler> = {}, actions: Record<string, Handler> = {}, access?: ScopeAccess) {
    const entries: Registration[] = page ? [[this.pages, page.id, page]] : []
    if (access?.level !== undefined) {
      const { level } = access
      if (page && access.page === undefined && page.level === undefined) entries.push([this.pageAccess, page.id, level])
      for (const id of Object.keys(queries)) if (!Object.hasOwn(access.queries ?? {}, id)) entries.push([this.queryAccess, id, level])
      for (const id of Object.keys(actions)) if (!Object.hasOwn(access.actions ?? {}, id)) entries.push([this.actionAccess, id, level])
    }
    if (page && access?.page !== undefined) {
      entries.push([this.pageAccess, page.id, access.page])
      const { routeId, level } = requirementOf(access.page)
      if (routeId && routeId !== pageGrantId(page.id)) {
        assertDeclaredRouteId(routeId)
        entries.push([this.delegated, routeId, { id: routeId, path: page.path ?? `/${page.id}`, title: page.title, level }])
      }
    }
    for (const [id, guard] of Object.entries(access?.queries ?? {})) {
      if (Object.hasOwn(queries, id)) entries.push([this.queryAccess, id, guard])
    }
    for (const [id, guard] of Object.entries(access?.actions ?? {})) {
      if (Object.hasOwn(actions, id)) entries.push([this.actionAccess, id, guard])
    }
    for (const id of access?.shared ?? []) {
      if (!Object.hasOwn(queries, id) && !Object.hasOwn(actions, id)) throw new Error(`共用的操作不在此作用域内: ${id}`)
    }
    if (page) for (const id of [...Object.keys(queries), ...Object.keys(actions)]) {
      if (!access?.shared?.includes(id)) entries.push([this.operationPages, id, page.id])
    }
    for (const [id, fields] of Object.entries(access?.forms ?? {})) {
      if (!Object.hasOwn(actions, id)) throw new Error(`表单对应的动作不在此作用域内: ${id}`)
      if (typeof fields !== 'function') checkFields(fields)
      entries.push([this.actionForms, id, fields])
    }
    for (const [id, spec] of Object.entries(access?.operations ?? {})) {
      if (!Object.hasOwn(queries, id) && !Object.hasOwn(actions, id)) throw new Error(`操作说明对应的操作不在此作用域内: ${id}`)
      checkOperation(id, spec)
      entries.push([this.operationSpecs, id, spec])
    }
    this.register(ctx, entries, queries, actions)
  }

  private operationLevel<T>(id: string, guard: UiGuard<T> | undefined): LevelEntry {
    return { kind: 'operation', label: id, level: typeof guard === 'function' ? undefined : requirementOf(guard).level ?? defaultLevel }
  }

  /** Adds entries the registry cannot see itself, such as adapter fields, to the overview of the plugin behind `ctx`. */
  declareLevels(ctx: Context, entries: () => LevelEntry[]) {
    ctx.effect(() => {
      const declared: Declared = { ctx, entries }
      this.declared.add(declared)
      return () => { this.declared.delete(declared) }
    })
  }

  /** Everything opened by the plugin running in `fiber`, including the scopes it started. */
  levelsOf(fiber: Context['fiber']): LevelEntry[] {
    const inside = (ctx: Context) => {
      for (let current: Context['fiber'] | undefined = ctx.fiber; current; ) {
        // Contexts hand out fibers behind proxies, so only the uid tells them apart.
        if (current.uid === fiber.uid) return true
        const next: Context['fiber'] | undefined = current.parent?.fiber
        if (next?.uid === current.uid) return false
        current = next
      }
      return false
    }
    return [...this.declared].filter(item => inside(item.ctx)).flatMap(item => item.entries())
  }

  /** Runs the listener whenever operations with a description come or go. Returns a function that stops it. */
  watchOperations(listener: () => void) {
    this.operationWatchers.add(listener)
    return () => { this.operationWatchers.delete(listener) }
  }

  /** What the caller can reach right now (docs/contracts/capabilities.md §2.1). For finding things only, calls are checked again. */
  capabilities(access: UiAccess): Capabilities {
    const operations: OperationEntry[] = []
    for (const [kind, ids] of [['query', this.queries.keys()], ['action', this.actions.keys()], ['download', this.downloads.keys()]] as const) {
      for (const id of ids) {
        const actual = kind === 'query' && this.optionSources.has(id) ? 'option' : kind
        if (this.lists(access, actual, id)) operations.push(this.describeOperation(access, actual, id))
      }
    }
    return { level: access.actor.level, accounts: this.accountsOf(access), operations,
      pages: this.visiblePages(access).map(({ id, title, path, description }) => ({ id, title, path: path ?? `/${id}`, ...description ? { description } : {} })) }
  }

  private accountsOf(access: UiAccess): Capabilities['accounts'] {
    if (access.actor.level === 1) return []
    // Nobody but callers for all accounts may do this without naming one.
    if (access.allows({ level: 2, permit: 'run' })) return 'all'
    const scripts = this.scripts?.()
    return (scripts?.list() ?? []).flatMap(script => scripts!.listAccounts(script.id).flatMap(account => {
      const owner = { level: 2, scriptId: script.id, accountId: account.id } as const
      return access.allows(owner) ? [{ scriptId: script.id, script: script.name, accountId: account.id, account: account.name,
        edit: access.allows({ ...owner, permit: 'edit' }), run: access.allows({ ...owner, permit: 'run' }) }] : []
    }))
  }

  /** Whether the list of operations includes this one. Guards that need the input decide by the level their plugin names. */
  private lists(access: UiAccess, kind: OperationKind, id: string) {
    if (kind === 'action' || kind === 'download') { if (access.actor.level === 1 || access.preview && kind === 'action') return false }
    const guard = kind === 'option' ? this.optionSources.get(id)?.access
      : (kind === 'action' ? this.actionAccess : kind === 'download' ? this.downloadAccess : this.queryAccess).get(id)
    if (typeof guard === 'function') {
      return access.actor.level >= (this.operationSpecs.get(id)?.listedFrom ?? adminLevel) && !this.closedWithPage(access, id, {})
    }
    const { scriptId: _script, accountId: _account, permit: _permit, ...rest } = requirementOf(guard)
    return access.allows(rest) && !this.closedWithPage(access, id, rest)
  }

  /** The description of an operation. When a query and an action share an ID, it is about the action. */
  private specOf(kind: OperationKind, id: string): OperationSpec | undefined {
    const spec = this.operationSpecs.get(id)
    if (!spec || kind === 'action' || !this.actions.has(id)) return spec
    const { effect: _effect, params: _params, description: _description, ...rest } = spec
    return rest
  }

  private describeOperation(access: UiAccess, kind: OperationKind, id: string): OperationEntry {
    const spec = this.specOf(kind, id)
    const { name, category, description, output } = spec ?? {}
    const params = kind === 'option' ? optionParams : spec?.params ? schemaParams(spec.params) : kind === 'action' ? this.formParams(access, id) : undefined
    return { id, kind, ...name && { name }, ...category && { category }, ...description && { description }, ...output && { output },
      ...params && { params }, effect: operationEffect(kind, spec) }
  }

  private formParams(access: UiAccess, id: string) {
    let form: ReturnType<UiRegistry['formOf']>
    // Forms that depend on the script or account the input names have no fields yet.
    try { form = this.formOf(id, {}, access.actor) } catch { return }
    if (!form?.fields?.length) return
    return fieldParams(fieldsForLevel(form.fields, access.actor.level, { sections: form.sections, fallback: 1 }), form.fixed)
  }

  /**
   * The form that belongs to an action: declared in `forms`, otherwise the only form on the registered pages and panels, or in
   * the adapter's components for the script the input names, that submits to it. An action that rows, switches, buttons or several forms share has none, as its input has no single shape.
   */
  private formOf(id: string, input: Input, actor?: AccessPrincipal): Pick<Component, 'fields' | 'sections' | 'fixed'> | undefined {
    const declared = this.actionForms.get(id)
    if (declared) {
      const fields = typeof declared === 'function' ? declared(input, actor) : declared
      return fields && { fields: [...fields] }
    }
    const components = [...[...this.pages.values()].flatMap(page => page.components), ...[...this.panels.values()].flat(),
      ...[...this.standIns.values()].flat().flatMap(item => item.components),
      ...typeof input.scriptId === 'string' ? this.scripts?.()?.detailComponents(input.scriptId) ?? [] : []]
    let found: Component | undefined
    for (const component of components) {
      if (component.rowActions?.some(action => action.id === id) || component.columns?.some(column => column.toggle === id) || component.reorder === id
        || component.fields?.some(field => field.actions?.some(action => action.id === id))) return
      if (component.action !== id) continue
      if (component.type !== 'form' || !component.fields) return
      // The settings page shows the same form as the plugin's panel.
      if (found && found.fields !== component.fields) return
      found = component
    }
    return found
  }

  /** The title of an action's form or button and its field labels, for records that only keep IDs. */
  formLabels(id: string, input: Input = {}) {
    const components = [...this.pages.values()].flatMap(page => page.components)
    const title = components.find(component => component.type === 'form' && component.action === id)?.title
      ?? components.flatMap(component => component.rowActions ?? []).find(action => action.id === id)?.label
    let fields: readonly Field[] | undefined
    // A form of one script may be gone together with it.
    try { fields = this.formOf(id, input)?.fields } catch { fields = undefined }
    return { title, labels: new Map((fields ?? []).map(field => [field.key, field.label])) }
  }

  private checkedInput(id: string, input: Input, actor?: AccessPrincipal): Input {
    const form = record(input) ? this.formOf(id, input, actor) : undefined
    if (!form?.fields?.length) return input
    const fields = fieldsForLevel(form.fields, actor?.level ?? adminLevel, { values: input, sections: form.sections, fallback: 1 })
    const cleared = Array.isArray(input[clearSecretsKey]) ? input[clearSecretsKey] : []
    return checkForm(fields, input, {
      hooks: field => this.hooksFor(field),
      kept: field => field.kind === 'password' && !!field.saved && !cleared.includes(field.key),
      partial: fields.length < form.fields.length,
    })
  }

  private register(ctx: Context, entries: Registration[], queries: Record<string, Handler>, actions: Record<string, Handler>) {
    ctx.effect(() => {
      const pending = [...entries]
      for (const [id, value] of Object.entries(queries)) pending.push([this.queries, id, value])
      for (const [id, value] of Object.entries(actions)) {
        const checked: Handler = (input, actor, isCurrent) => value(this.checkedInput(id, input, actor), actor, isCurrent)
        pending.push([this.actions, id, checked])
      }
      for (const [map, id] of pending) if (map.has(id)) throw new Error(`重复注册页面或操作: ${id}`)
      for (const [map, id, value] of pending) map.set(id, value)
      const declared: Declared = { ctx, entries: () => pending.flatMap(([map, id]): LevelEntry[] => {
        if (map === this.pages) {
          const page = this.pages.get(id)!
          return [{ kind: 'page', label: page.title, detail: page.path ?? `/${id}`, level: this.pageRequirement(id).level ?? defaultLevel }]
        }
        if (map === this.queries) return [this.operationLevel(id, this.queryAccess.get(id))]
        if (map === this.actions) return [this.operationLevel(id, this.actionAccess.get(id))]
        if (map === this.downloads) return [this.operationLevel(id, this.downloadAccess.get(id))]
        if (map === this.secretSources) return [this.operationLevel(id, this.secretSources.get(id)?.level)]
        if (map === this.routes) return [this.operationLevel(id, this.routeAccess.get(id))]
        return []
      }) }
      this.declared.add(declared)
      const described = pending.some(([map]) => map === this.operationSpecs)
      const announce = () => { if (described) for (const listener of [...this.operationWatchers]) listener() }
      announce()
      return () => {
        this.declared.delete(declared)
        for (const [map, id] of pending) map.delete(id)
        announce()
      }
    })
  }
}
