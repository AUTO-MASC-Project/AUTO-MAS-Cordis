import type { Context } from 'cordis'
import { fileURLToPath } from 'node:url'
import type { Feature } from './features.ts'
import type { TaskLogParser } from './run-lifecycle.ts'
import { Runner, runProcess, type Adapter, type Script } from './execution.ts'
import { generalResultRules, withGeneralResult } from './general-result.ts'
import type { Component, Field, Input, UiRegistry } from './ui.ts'

export type AccountTag = { text: string; tone?: 'info' | 'primary' | 'success' | 'warning' }

export type AdapterSpec = {
  id: string; title: string; description: string; group?: string; icon?: string
  scriptFields: Field[]; accountFields?: Field[]; usesPlan?: boolean; run: Adapter
  hostedScriptFields?: readonly string[]
  hostedAccountFields?: readonly string[]
  /** Public display labels for the account list. Omit credentials and private configuration. */
  accountTags?: (config: Input, account: Input) => AccountTag[] | Promise<AccountTag[]>
  parseTaskLog?: TaskLogParser
  prepare?: (input: Input, previous?: Input) => Input | Promise<Input>
  prepareAccount?: (script: Script, input: Input, previous?: Input) => Promise<Input>
  validateAccount?: (script: Script, config: Input) => void | Promise<void>
  /** Use the linked emulator or Android game instead of the hosting script's static ADB settings. */
  usesAccountAdbTarget?: (account: Input) => boolean
  validateRun?: (script: Script, signal?: AbortSignal) => void | Promise<void>
  detailComponents?: (script: Script) => Component[]
  supports?: () => string | undefined
}

export function optionalText(value: unknown) { return typeof value === 'string' ? value.trim() : '' }

export function textList(value: unknown): string[] {
  if (!value) return []
  const list = typeof value === 'string'
    ? value.trim().startsWith('[') ? JSON.parse(value) : value.split(/[\n,]+/).map(x => x.trim()).filter(Boolean)
    : value
  if (!Array.isArray(list) || list.some(item => typeof item !== 'string')) throw new Error('请输入有效的字符串列表')
  return list
}

export class AdapterCatalog {
  private entries = new Map<string, AdapterSpec>()

  get(id: string) { return this.entries.get(id) }

  list() { return [...this.entries.values()] }

  register(spec: AdapterSpec) {
    if (this.entries.has(spec.id)) throw new Error(`专项已登记: ${spec.id}`)
    this.entries.set(spec.id, spec)
    return () => this.entries.delete(spec.id)
  }
}

export function adapterFeature(spec: AdapterSpec, options?: { inject?: string[]; provide?: string[]; apply?(ctx: Context): void; icon?: URL }): Feature {
  return { id: spec.id, name: spec.title, description: spec.description, adapter: true, component: {
    inject: ['mas.runner', 'mas.adapters', ...options?.inject ?? []],
    provide: options?.provide,
    apply(ctx: Context) {
      const catalog = ctx.get('mas.adapters') as AdapterCatalog
      const runner = ctx.get('mas.runner') as Runner
      const file = options?.icon
      let icon: string | undefined
      ctx.effect(() => {
        const deregister = catalog.register(file ? { ...spec, get icon() { return icon ?? spec.icon } } : spec)
        const removeRunner = runner.register(spec.id, (script, options) => {
          const unavailable = spec.supports?.()
          if (unavailable) throw new Error(unavailable)
          return spec.run(script, options)
        })
        return () => { removeRunner(); deregister() }
      })
      if (file) ctx.inject(['mas.ui'], scope => {
        const ui = scope.get('mas.ui') as UiRegistry
        if (!ui.image) return
        const url = ui.image(scope, `adapter-${spec.id}-icon`, fileURLToPath(file))
        scope.effect(() => {
          icon = url
          return () => { icon = undefined }
        })
      })
      options?.apply?.(ctx)
    },
  } }
}

const general: AdapterSpec = {
  id: 'general', title: '通用脚本', description: '运行本机程序或命令行脚本，可为每个账号补充参数。', group: '通用',
  hostedScriptFields: ['command', 'cwd', 'startupTimeout'],
  scriptFields: [
    { key: 'command', label: '可执行文件', kind: 'hostpath', required: true },
    { key: 'args', label: '启动参数（JSON 数组）', kind: 'textarea', hint: '每个参数是独立项。带空格的路径请使用 JSON 字符串。' },
    { key: 'cwd', label: '工作目录', kind: 'hostpath', directory: true, hint: '留空时在数据目录内为该托管或账号保留工作文件。命令参数使用的相对路径以此为准。' },
    { key: 'startupText', label: '启动确认日志（可选）', hint: '匹配一行中的固定文本后标记已启动。' },
    { key: 'startupTimeout', label: '启动确认时限（秒）', kind: 'number', default: 30, hint: '填写启动确认日志后生效。' },
    { key: 'successText', label: '成功日志（可选）', hint: '退出码为 0 且本轮日志包含该文本才算成功。' },
    { key: 'failureText', label: '失败日志（可选）', hint: '本轮日志出现该文本即终止并记录失败。' },
  ],
  accountFields: [{ key: 'args', label: '账号额外参数', kind: 'textarea', hint: '附加到托管的启动参数之后。' }],
  prepare: input => ({ command: optionalText(input.command), args: textList(input.args), cwd: optionalText(input.cwd), ...generalResultRules(input) }),
  run: (script, options) => withGeneralResult(script, options, runProcess),
}

export const runtimeAdapters: AdapterSpec[] = [general]
