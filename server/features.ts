import type { ChangeScope } from './access.ts'
import type { MasFiles } from './files.ts'
import type { Component as CordisComponent, Context } from 'cordis'
import type { WebAuth } from './auth.ts'
import type { Runner } from './execution.ts'
import type { DesktopHost } from './desktop-host.ts'
import type { MasDatabase, StorageDrivers } from './database.ts'
import type { RunStorageQueries } from './storage.ts'
import type { StorageStatus } from './storage-bootstrap.ts'
import type { Field, FieldExtra, Input, UiRegistry } from './ui.ts'

/** 可选依赖的接线函数。`ctx` 是这项依赖自己的作用域，`state` 是 `apply` 的返回值。返回函数时按清理函数处理。 */
export type Wire<S = any> = (ctx: Context, state: S) => unknown

/** 可选依赖（docs/contracts/dependencies.md）：数组只做声明；对象里给了函数的，服务出现时运行、消失时撤掉。 */
export type Want<S = any> = readonly string[] | Readonly<Record<string, Wire<S> | true>>

export const wantedServices = (want: Want | undefined): string[] =>
  !want ? [] : Array.isArray(want) ? [...want] : Object.keys(want)

export type PluginDefinition<C = any, S = any> = Omit<CordisComponent.Object<C>, 'apply'> & {
  want?: Want<S>
  apply(ctx: Context, config: C): S | Promise<S>
}

const disposer = (value: unknown) => typeof value === 'function' ? value as () => void : undefined

/** 带可选依赖的插件定义。只按接线函数挂 `ctx.inject`，挂上和撤掉仍由 Cordis 管。 */
export function definePlugin<C = any, S = any>(plugin: PluginDefinition<C, S>): CordisComponent.Object<C> & { want?: Want<S> } {
  const wires = Object.entries(Array.isArray(plugin.want) ? {} : plugin.want ?? {})
    .filter((entry): entry is [string, Wire<S>] => typeof entry[1] === 'function')
  if (!wires.length) return plugin
  const { apply } = plugin
  return { ...plugin, apply(ctx: Context, config: C) {
    const connect = (state: unknown) => {
      // 启动途中插件已经停用时不再挂接。
      if (ctx.fiber.uid !== null) for (const [name, wire] of wires) ctx.inject([name], scope => {
        const result = wire(scope, state as S)
        return result instanceof Promise ? result.then(disposer) : disposer(result)
      })
      return disposer(state)
    }
    const result: unknown = apply.call(plugin, ctx, config)
    return result instanceof Promise ? result.then(connect) : connect(result)
  } }
}

export type Feature = {
  id: string; name: string; packageName?: string; description: string; component: CordisComponent & { want?: Want }; required?: boolean; adapter?: boolean
}

export type FeatureRuntime = {
  files: MasFiles
  version: string
  dataDir: string
  database: MasDatabase
  storageStatus: StorageStatus
  storageDrivers: StorageDrivers
  historyQueries: RunStorageQueries
  auth: WebAuth
  desktopHost?: DesktopHost
  /** Tells open consoles to refresh. Without a scope only level 4 and above hear about it (docs/contracts/access.md §2.10). */
  publish: (concerns?: ChangeScope) => void
  publishLogs: () => void
  consumeSchedulerStartup: () => boolean
  consumeCommunityStartup?: () => boolean
  isReloading: () => boolean
  listener?: () => { address: string; port: number; source?: string } | undefined
}

export const ui = (ctx: Context) => ctx.get('mas.ui') as UiRegistry
export const database = (ctx: Context) => ctx.get('mas.database') as MasDatabase
export const runner = (ctx: Context) => ctx.get('mas.runner') as Runner

/**
 * 打开一项用完要释放的资源。释放动作在打开之前就登记到 `ctx`，启动途中停用插件时资源照样归还。
 * `apply` 里要等待才能拿到、停用时又要释放的东西都经由这里。
 */
export function owned<T>(ctx: Context, open: () => Promise<T>, release: (resource: T) => unknown): Promise<T> {
  let opening: Promise<T> | undefined
  // 打开失败时没有东西可释放，错误交给等待结果的一方。
  ctx.effect(() => async () => { await opening?.then(release, () => {}) })
  return opening = open()
}

export function text(input: Input, key: string, label: string, required = true): string {
  const value = input[key]
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (required) throw new Error(`请输入${label}`)
  return ''
}

export function strings(value: unknown): string[] {
  if (!value) return []
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value
  if (typeof value === 'string') {
    if (value.trim().startsWith('[')) {
      const parsed: unknown = JSON.parse(value)
      if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) return parsed
      throw new Error('JSON 必须是字符串数组')
    }
    return value.split(/[\n,]+/).map(item => item.trim()).filter(Boolean)
  }
  throw new Error('请输入字符串列表')
}

export const field = (key: string, label: string, extra: FieldExtra = {}): Field => ({ key, label, ...extra })
export const columns = (...pairs: [string, string][]) => pairs.map(([key, label]) => ({ key, label }))
export const action = (id: string, label: string) => ({ id, label })
export const runColumns = columns(['name', '托管'], ['status', '状态'], ['started', '开始时间'], ['finished', '结束时间'], ['error', '结果详情'])
