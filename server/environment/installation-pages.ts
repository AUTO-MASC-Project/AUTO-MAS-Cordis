import { randomUUID } from 'node:crypto'
import type { Context } from 'cordis'
import { optionalText } from '../adapters.ts'
import { clearedSecrets, isSealed, type FieldSecrets } from '../field-secrets.ts'
import type { Runner } from '../execution.ts'
import { mirrorChyanSite, type MirrorChannel } from '../mirrorchyan.ts'
import type { Store } from '../storage.ts'
import type { Component, Field, FieldOption, Input, UiRegistry } from '../ui.ts'
import { sourceLabel, updateFields, type Installation, type InstallationRegistry, type UpdateSource } from './installations.ts'
import { profileAccess } from './pages.ts'

const access = profileAccess
const sources = new Set<UpdateSource>(['none', 'mirrorchyan', 'github'])
const channels = new Set<MirrorChannel>(['stable', 'beta', 'alpha'])

function fields(registry: InstallationRegistry, current?: Installation): Field[] {
  const kinds = registry.kinds()
  const options: FieldOption[] = kinds.map(({ kind, provider }) => ({ label: provider.label, value: kind }))
  if (current && !registry.provider(current.kind)) options.push({ label: `${current.kind}（插件未启用）`, value: current.kind, disabled: true })
  const of = (pathKind: 'file' | 'directory') => kinds.filter(item => item.provider.pathKind === pathKind).map(item => item.kind)
  const files = of('file')
  const directories = of('directory')
  const fields: Field[] = [
    { key: 'name', label: '名称', maxLength: 100, hint: '留空时使用识别出的程序名称。' },
    { key: 'kind', label: '程序类型', kind: 'select', required: true, default: kinds.find(item => item.kind !== 'executable')?.kind ?? 'executable', options,
      hint: '可选类型由已启用的专项插件提供。' },
  ]
  if (directories.length) fields.push({ key: 'directory', label: '安装目录', kind: 'hostpath', directory: true, required: true, visibleWhen: { key: 'kind', in: directories } })
  if (files.length) fields.push({ key: 'file', label: '程序文件', kind: 'hostpath', required: true, visibleWhen: { key: 'kind', in: files } })
  const updatable = kinds.filter(item => item.provider.mirrorchyan || item.provider.github).map(item => item.kind)
  for (const field of updateFields()) {
    const visible = field.visibleWhen ? { and: [{ key: 'kind', in: updatable }, field.visibleWhen] } : { key: 'kind', in: updatable }
    fields.push({ ...field, visibleWhen: visible, ...field.key === 'cdk' && isSealed(current?.update.cdk) ? { saved: true } : {} })
  }
  return fields
}

function initial(registry: InstallationRegistry, current: Installation): Input {
  const pathKey = registry.provider(current.kind)?.pathKind === 'file' ? 'file' : 'directory'
  return { name: current.name, kind: current.kind, [pathKey]: current.path, source: current.update.source, channel: current.update.channel, beforeRun: current.update.beforeRun }
}

export type InstallationRow = {
  id: string; name: string; kind: string; kindLabel: string; path: string; enabled: boolean; version?: string
  source: UpdateSource; sourceLabel: string; channel: MirrorChannel; beforeRun: boolean; updatable: boolean
  lastCheck?: Installation['lastCheck']; progress?: string; actions: { id: string; label: string; confirm?: string }[]
  discoverable: boolean; missingProvider: boolean; scripts: number
}

/** Registers the installations page, its editor routes and option source, and returns its panel part. */
export function installationSection(ctx: Context, store: Store, registry: InstallationRegistry) {
  const ui = ctx.get('mas.ui') as UiRegistry
  const secrets = () => ctx.get('mas.field-secrets') as FieldSecrets | undefined
  const chosen = (input: Input) => {
    const current = registry.get(optionalText(input.id))
    if (!current) throw new Error('脚本程序不存在')
    return current
  }
  const rows = (): InstallationRow[] => {
    const scripts = store.list('scripts')
    return registry.list().map(item => {
      const provider = registry.provider(item.kind)
      return {
        id: item.id, name: item.name, kind: item.kind, kindLabel: provider?.label ?? `${item.kind}（插件未启用）`, path: item.path, enabled: item.enabled !== false,
        version: item.version, source: item.update.source, sourceLabel: sourceLabel(item.update.source), channel: item.update.channel, beforeRun: item.update.beforeRun,
        updatable: !!provider && item.update.source !== 'none' && !!(provider.mirrorchyan || provider.github), lastCheck: item.lastCheck,
        progress: registry.progress(item.id), actions: (provider?.actions ?? []).map(({ id, label, confirm }) => ({ id, label, confirm })),
        discoverable: !!provider?.discover, missingProvider: !provider, scripts: scripts.filter(script => script.installationId === item.id).length,
      }
    })
  }
  const components: Component[] = [
    { type: 'table', title: '脚本程序列表', query: 'installations.list', columns: [
      { key: 'name', label: '名称' }, { key: 'kindLabel', label: '类型' }, { key: 'version', label: '版本' }, { key: 'path', label: '路径' },
      { key: 'enabled', label: '启用', toggle: 'installations.toggle' },
    ], rowActions: [{ href: '/installations/{id}/edit', label: '编辑' }, { id: 'installations.check', label: '检查更新', result: true },
      { id: 'installations.update', label: '更新' }] },
  ]
  ui.scope(ctx, {
    id: 'installations', path: '/installations', view: 'builtin:installations', title: '脚本程序', icon: 'installations',
    description: '登记已安装的脚本程序，检查并安装更新。托管选择脚本程序后，运行前可自动更新。',
    links: [{ label: '登记脚本程序', href: '/installations/new', primary: true }, { label: '获取 Mirror酱 CDK', href: mirrorChyanSite, external: true }], components,
  }, {
    'installations.kinds': () => registry.kinds().map(({ kind, provider }) => ({ kind, label: provider.label, discover: !!provider.discover })),
  }, {
    'installations.discover': input => registry.discover(optionalText(input.kind)),
    'installations.action': input => registry.runAction(input.id, input.action),
  }, access)
  ui.optionSource(ctx, 'installations.options', { cache: false, access, resolve(context) {
    // `kinds` is a list or a comma separated string of the kinds an adapter accepts.
    const raw = context.values.kinds
    const accepted = raw === undefined || raw === '' ? undefined : new Set(Array.isArray(raw) ? raw.map(String) : String(raw).split(','))
    const all = registry.list()
    const options: FieldOption[] = all.filter(item => item.enabled !== false && (!accepted || accepted.has(item.kind)))
      .map(item => ({ label: item.name, value: item.id, description: [registry.label(item.kind), item.version].filter(Boolean).join(' · ') }))
    for (const selected of context.selected ?? []) {
      if (typeof selected !== 'string' || !selected || options.some(option => option.value === selected)) continue
      const row = all.find(item => item.id === selected)
      const reason = !row ? '脚本程序已删除' : row.enabled === false ? '已停用' : '类型不受支持'
      options.push({ label: row ? row.name : selected, value: selected, description: reason, disabled: true })
    }
    return options
  } })
  const editorPath = /^\/installations\/([^/]+)\/edit$/u
  ui.pageRoutes(ctx, path => {
    if (path === '/installations/new') {
      return { id: 'installations-new', path, parent: '/installations', nav: false, title: '登记脚本程序', icon: 'installations',
        components: [{ type: 'form', title: '登记脚本程序', action: 'installations.save', fields: fields(registry), submitLabel: '保存', successHref: '/installations' }] }
    }
    const match = editorPath.exec(path)
    if (!match) return undefined
    let id: string
    try { id = decodeURIComponent(match[1]) } catch { return undefined }
    const current = registry.get(id)
    if (!current) return undefined
    return { id: 'installations-edit', path, parent: '/installations', nav: false, title: '编辑脚本程序', icon: 'installations', description: current.name,
      components: [{ type: 'form', title: '编辑脚本程序', action: 'installations.save', fields: fields(registry, current), initial: initial(registry, current),
        fixed: { id: current.id }, submitLabel: '保存', successHref: '/installations' }] }
  }, { match: () => access })

  async function save(input: Input) {
    const current = optionalText(input.id) ? chosen(input) : undefined
    const kind = optionalText(input.kind) || current?.kind || ''
    const provider = registry.requireProvider(kind)
    const path = optionalText(provider.pathKind === 'file' ? input.file : input.directory)
    if (!path) throw new Error(provider.pathKind === 'file' ? '请选择程序文件' : '请选择安装目录')
    let detected: { version?: string; name?: string }
    try { detected = await registry.inspect(kind, path) }
    catch (error) { throw new Error(`无法识别为${provider.label}：${error instanceof Error ? error.message : String(error)}`) }
    const name = optionalText(input.name) || detected.name || provider.label
    if (name.length > 100) throw new Error('名称不能超过 100 字符')
    const updatable = !!(provider.mirrorchyan || provider.github)
    let source = updatable ? optionalText(input.source) || 'none' : 'none'
    if (!sources.has(source as UpdateSource)) throw new Error('请选择更新源')
    // The form defaults to Mirror酱; programs only released on GitHub use that instead.
    if (source === 'mirrorchyan' && !provider.mirrorchyan) source = 'github'
    if (source === 'github' && !provider.github) throw new Error(`${provider.label}没有 GitHub 更新源`)
    const channel = optionalText(input.channel) || 'stable'
    if (!channels.has(channel as MirrorChannel)) throw new Error('请选择更新通道')
    const id = current?.id ?? randomUUID()
    const cdkField: Field[] = [{ key: 'cdk', label: 'Mirror酱 CDK', kind: 'password' }]
    const box = secrets()
    const sealed = box && source === 'mirrorchyan'
      ? await box.seal(cdkField, { cdk: input.cdk }, { cdk: current?.update.cdk }, { kind: 'installation', id }, clearedSecrets(input))
      : {}
    if (!box && optionalText(input.cdk)) throw new Error('凭据服务不可用，无法保存 CDK')
    const update = { source: source as UpdateSource, channel: channel as MirrorChannel, beforeRun: source !== 'none' && input.beforeRun === true,
      ...isSealed(sealed.cdk) ? { cdk: sealed.cdk } : {} }
    const pathChanged = current && (current.path !== path || current.kind !== kind)
    const next: Installation = { ...current, id, name, kind, path, enabled: current?.enabled !== false, version: detected.version, update,
      lastCheck: pathChanged ? undefined : current?.lastCheck }
    const saved = store.put<Installation>('installations', next)
    return { id: saved.id, name: saved.name, version: saved.version }
  }

  return {
    components,
    queries: { 'installations.list': rows },
    actions: {
      'installations.save': save,
      'installations.toggle': (input: Input) => {
        const current = chosen(input)
        const { value } = input
        if (value !== undefined && typeof value !== 'boolean') throw new Error('启用状态必须为布尔值')
        return { enabled: store.put<Installation>('installations', { ...current, enabled: value ?? (current.enabled === false) }).enabled }
      },
      'installations.check': async (input: Input) => {
        const result = await registry.check(chosen(input).id)
        if (result.available) return `发现新版本 ${result.to}（当前 ${result.from ?? '未知'}）${result.cdkProblem ? `。Mirror酱 CDK：${result.cdkProblem}` : ''}`
        return result.reason ?? `已是最新版本 ${result.to ?? ''}`
      },
      'installations.update': (input: Input) => registry.startUpdate(chosen(input).id),
      'installations.remove': (input: Input) => {
        if (input.confirmed !== true) throw new Error('请确认删除脚本程序')
        const current = chosen(input)
        if (registry.progress(current.id)) throw new Error('该脚本程序正在更新')
        const runner = ctx.get('mas.runner') as Runner | undefined
        if (runner?.busy()) throw new Error('请在当前任务结束后删除脚本程序')
        return store.transaction(() => {
          let detached = 0
          for (const script of store.list('scripts').filter(row => row.installationId === current.id)) {
            store.put('scripts', { ...script, installationId: undefined })
            detached++
          }
          store.remove('installations', current.id)
          return { detached }
        })
      },
    },
  }
}
