import { randomUUID } from 'node:crypto'
import type { Context } from 'cordis'
import { optionalText } from '../adapters.ts'
import { clearedSecrets, isSealed, type FieldSecrets } from '../field-secrets.ts'
import type { Runner } from '../execution.ts'
import { mirrorChyanSite, type MirrorChannel } from '../mirrorchyan.ts'
import type { MasDatabase } from '../database.ts'
import type { Component, Field, FieldOption, Input, UiRegistry } from '../ui.ts'
import { channelOptions, sourceLabel, updateFields, updateSourceOptions, type Installation, type InstallationRegistry } from './installations.ts'
import type { UpdateSource } from './release-updater.ts'
import type { MirrorChyan } from '../mirrorchyan.ts'
import { editorAccess, profileAccess } from './pages.ts'
import { textParams } from '../operations.ts'

const channels = new Set<MirrorChannel>(['stable', 'beta', 'alpha'])
/** Sources whose updates may use a Mirror酱 CDK. */
const cdkSources = new Set<string>(['mirrorchyan', 'program'])
/** Where the environment page lists script programs. */
export const installationsHref = '/environment?tab=installations'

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
  const updatable = kinds.filter(item => item.provider.updater).map(item => item.kind)
  for (const field of updateFields(kinds.flatMap(item => item.provider.updater?.sources ?? []))) {
    const visible = field.visibleWhen ? { and: [{ key: 'kind', in: updatable }, field.visibleWhen] } : { key: 'kind', in: updatable }
    fields.push(field.kind === 'password' && isSealed(current?.update.cdk)
      ? { ...field, visibleWhen: visible, saved: true, reveal: { source: 'installations.secret', input: { id: current!.id } } }
      : { ...field, visibleWhen: visible })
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

/** Registers the script program queries, actions, editor and install routes and option source, and returns its panel part. */
export function installationSection(ctx: Context, database: MasDatabase, registry: InstallationRegistry) {
  const ui = ctx.get('mas.ui') as UiRegistry
  const secrets = () => ctx.get('mas.field-secrets') as FieldSecrets | undefined
  const chosen = (input: Input) => {
    const current = registry.get(optionalText(input.id))
    if (!current) throw new Error('脚本程序不存在')
    return current
  }
  const rows = async (): Promise<InstallationRow[]> => {
    const scripts = await database.list('scripts', { where: { installationId: { in: registry.list().map(item => item.id) } }, fields: ['id', 'installationId'] })
    return registry.list().map(item => {
      const provider = registry.provider(item.kind)
      return {
        id: item.id, name: item.name, kind: item.kind, kindLabel: provider?.label ?? `${item.kind}（插件未启用）`, path: item.path, enabled: item.enabled !== false,
        version: item.version, source: item.update.source, sourceLabel: sourceLabel(item.update.source), channel: item.update.channel, beforeRun: item.update.beforeRun,
        updatable: !!provider?.updater && item.update.source !== 'none', lastCheck: item.lastCheck,
        progress: registry.progress(item.id), actions: (provider?.actions ?? []).map(({ id, label, confirm }) => ({ id, label, confirm })),
        discoverable: !!provider?.discover, missingProvider: !provider, scripts: scripts.filter(script => script.installationId === item.id).length,
      }
    })
  }
  const components: Component[] = [
    { type: 'table', title: '脚本程序列表', query: 'installations.list', columns: [
      { key: 'name', label: '名称' }, { key: 'kindLabel', label: '类型' }, { key: 'version', label: '版本' }, { key: 'path', label: '路径' },
      { key: 'enabled', label: '启用', toggle: 'installations.toggle' },
    ], rowActions: [{ href: '/environment/installations/{id}/edit', label: '编辑' }, { id: 'installations.check', label: '检查更新', result: true },
      { id: 'installations.update', label: '更新' }] },
  ]
  const mirror = () => ctx.get('mas.mirrorchyan') as MirrorChyan | undefined
  const catalog = () => registry.kinds().flatMap(({ kind, provider }) => (provider.catalog ?? []).map(entry => ({
    kind, kindLabel: provider.label, entry: entry.id, label: entry.label, description: entry.description,
    mirrorchyan: !!entry.mirrorchyan, github: !!entry.github, setup: entry.setup, updatable: !!provider.updater,
  })))
  ui.scope(ctx, undefined, {
    'installations.kinds': () => registry.kinds().map(({ kind, provider }) => ({ kind, label: provider.label, discover: !!provider.discover })),
    'installations.catalog': catalog,
    'installations.pending': () => registry.pendingInstalls(),
    'installations.mirrorchyan': () => {
      const service = mirror()
      if (!service) return { enabled: false, site: mirrorChyanSite }
      return { enabled: true, site: mirrorChyanSite, hasGlobalCdk: service.hasGlobalCdk(), ...service.cdkStatus() }
    },
  }, {
    'installations.discover': input => registry.discover(optionalText(input.kind)),
    'installations.action': input => registry.runAction(input.id, input.action),
    'installations.preview': input => {
      const channel = optionalText(input.channel) || 'stable'
      if (!channels.has(channel as MirrorChannel)) throw new Error('请选择更新通道')
      return registry.preview(optionalText(input.kind), optionalText(input.entry), channel as MirrorChannel)
    },
    'installations.verify-cdk': () => registry.verifyGlobalCdk(),
    'installations.dismiss': input => registry.dismissInstall(optionalText(input.id)),
    'installations.open-setup': input => registry.openSetup(optionalText(input.id)),
  }, { level: profileAccess, actions: { 'installations.discover': editorAccess, 'installations.action': editorAccess, 'installations.preview': editorAccess,
    'installations.verify-cdk': editorAccess, 'installations.dismiss': editorAccess, 'installations.open-setup': editorAccess }, operations: {
    'installations.kinds': { name: '列出脚本程序类型' }, 'installations.catalog': { name: '列出可安装的程序' },
    'installations.pending': { name: '查看正在安装的程序' }, 'installations.mirrorchyan': { name: '查看 Mirror酱状态' },
    'installations.discover': { name: '搜索已安装的程序', params: textParams({ kind: '程序类型' }) },
    'installations.preview': { name: '查询可安装的版本', description: '不消耗下载次数。', params: textParams({ kind: '程序类型', entry: '安装来源' }, { channel: 'stable、beta 或 alpha' }), effect: 'read' },
    'installations.action': { name: '执行脚本程序的维护操作', description: '由专项提供的操作，例如安装依赖，会在主机上运行程序。', params: textParams({ id: '脚本程序 ID', action: '操作 ID' }), effect: 'host' },
    'installations.verify-cdk': { name: '验证全局 CDK', effect: 'read' },
    'installations.open-setup': { name: '打开安装程序', description: '在主机桌面上打开已下载的安装程序，由用户在图形界面里完成安装。', params: textParams({ id: '安装 ID' }), effect: 'host' },
    'installations.dismiss': { name: '关闭安装结果', params: textParams({ id: '安装 ID' }) },
  } })
  ui.secretSource(ctx, 'installations.secret', { reveal(input) {
    const current = chosen(input)
    return secrets()?.reveal(current.update.cdk, { kind: 'installation', id: current.id }, 'cdk')
  } })
  ui.optionSource(ctx, 'installations.options', { cache: false, access: profileAccess, resolve(context) {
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
  const editorPath = /^\/environment\/installations\/([^/]+)\/edit$/u
  const finishPath = /^\/environment\/installations\/finish\/([\da-f-]{36})$/u
  const finishFields = (hint?: string): Field[] => [{ key: 'directory', label: '安装目录', kind: 'hostpath', directory: true, required: true,
    hint: `请先在安装程序中完成安装，再选择安装时所选的目录。${hint ?? ''}` }]
  const installPath = /^\/environment\/installations\/install(?:\/([a-z][a-z\d-]{0,47})\/([^/]+))?$/u
  ui.pageRoutes(ctx, path => {
    if (path === '/environment/installations/new') {
      return { id: 'installations-new', path, parent: '/environment', nav: false, title: '登记脚本程序', icon: 'environment',
        description: '登记本机已经安装好的程序。',
        components: [{ type: 'form', title: '登记脚本程序', action: 'installations.save', fields: fields(registry), submitLabel: '保存', successHref: installationsHref }] }
    }
    const install = installPath.exec(path)
    if (install) {
      let preset: string | undefined
      try { preset = install[1] ? `${install[1]}:${decodeURIComponent(install[2])}` : undefined } catch { return undefined }
      return { id: 'installations-install', path, parent: '/environment', nav: false, title: '安装脚本程序', icon: 'environment',
        description: '从 Mirror酱或 GitHub 下载完整包，安装到所选目录并登记为脚本程序。查询版本不消耗下载次数，下载一次计一次。',
        components: [{ type: 'form', title: '安装脚本程序', action: 'installations.install', fields: installFields(), initial: preset ? { entry: preset } : {},
          submitLabel: '开始安装', successHref: installationsHref }] }
    }
    const finish = finishPath.exec(path)
    if (finish) {
      const waiting = registry.pendingInstalls().find(item => item.id === finish[1] && item.waiting)
      if (!waiting) return undefined
      return { id: 'installations-finish', path, parent: '/environment', nav: false, title: '完成安装', icon: 'environment', description: waiting.name,
        components: [{ type: 'form', title: '填写安装目录', action: 'installations.finish', fields: finishFields(registry.provider(waiting.kind)?.pathHint),
          initial: waiting.path ? { directory: waiting.path } : {}, fixed: { id: waiting.id }, submitLabel: '登记', successHref: installationsHref }] }
    }
    const match = editorPath.exec(path)
    if (!match) return undefined
    let id: string
    try { id = decodeURIComponent(match[1]) } catch { return undefined }
    const current = registry.get(id)
    if (!current) return undefined
    return { id: 'installations-edit', path, parent: '/environment', nav: false, title: '编辑脚本程序', icon: 'environment', description: current.name,
      components: [{ type: 'form', title: '编辑脚本程序', action: 'installations.save', fields: fields(registry, current), initial: initial(registry, current),
        fixed: { id: current.id }, submitLabel: '保存', successHref: installationsHref }] }
  }, { match: path => path.startsWith('/environment/installations/') ? editorAccess : undefined })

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
    const offered: readonly string[] = provider.updater?.sources ?? []
    let source = offered.length ? optionalText(input.source) || 'none' : 'none'
    // The form defaults to Mirror酱; programs not published there use their own default instead.
    if (source === 'mirrorchyan' && !offered.includes(source)) source = registry.defaultSource(provider)
    if (source !== 'none' && !offered.includes(source)) throw new Error(`${provider.label}不支持所选的更新源`)
    const channel = optionalText(input.channel) || 'stable'
    if (!channels.has(channel as MirrorChannel)) throw new Error('请选择更新通道')
    const id = current?.id ?? randomUUID()
    const cdkField: Field[] = [{ key: 'cdk', label: 'Mirror酱 CDK', kind: 'password' }]
    const box = secrets()
    const sealed = box && cdkSources.has(source)
      ? await box.seal(cdkField, { cdk: input.cdk }, { cdk: current?.update.cdk }, { kind: 'installation', id }, clearedSecrets(input))
      : {}
    if (!box && optionalText(input.cdk)) throw new Error('凭据服务不可用，无法保存 CDK')
    const update = { source: source as UpdateSource, channel: channel as MirrorChannel, beforeRun: source !== 'none' && input.beforeRun !== false,
      ...isSealed(sealed.cdk) ? { cdk: sealed.cdk } : {} }
    const pathChanged = current && (current.path !== path || current.kind !== kind)
    const next: Installation = { ...current, id, name, kind, path, enabled: current?.enabled !== false, version: detected.version, update,
      lastCheck: pathChanged ? undefined : current?.lastCheck }
    const saved = await database.put('installations', next)
    return { id: saved.id, name: saved.name, version: saved.version }
  }

  /** Fields of the install page: the catalog entry, an empty directory and the update settings. */
  function installFields(): Field[] {
    const entries: FieldOption[] = catalog().map(item => ({ value: `${item.kind}:${item.entry}`, label: `${item.label}（${item.kindLabel}）`, group: item.kindLabel,
      description: [item.description, item.setup && '需要在打开的窗口中手动完成安装', [item.mirrorchyan && 'Mirror酱', item.github && 'GitHub'].filter(Boolean).join(' / ')].filter(Boolean).join(' · ') }))
    const idsOf = (test: (item: ReturnType<typeof catalog>[number]) => boolean) => catalog().filter(test).map(item => `${item.kind}:${item.entry}`)
    const extracted = idsOf(item => !item.setup || !!item.setup.program)
    return [
      { key: 'entry', label: '安装来源', kind: 'select', required: true, options: entries, hint: '由已启用的专项插件提供。' },
      { key: 'directory', label: '安装目录', kind: 'hostpath', directory: true, required: true, visibleWhen: { key: 'entry', in: extracted },
        hint: '选择不存在或空的目录，程序会安装在这里。程序独立于 MASuzuran，不能放在 MASuzuran 的数据目录内。' },
      { key: 'name', label: '名称', maxLength: 100, hint: '留空时使用来源名称。' },
      { key: 'source', label: '下载来源', kind: 'select', default: 'mirrorchyan', options: updateSourceOptions(['mirrorchyan', 'github']), section: '更新',
        hint: '没有 Mirror酱 CDK 或该来源不在 Mirror酱 时改用 GitHub。' },
      { key: 'channel', label: '更新通道', kind: 'select', default: 'stable', options: channelOptions, section: '更新' },
      { key: 'cdk', label: 'Mirror酱 CDK（可选）', kind: 'password', section: '更新', visibleWhen: { key: 'source', equals: 'mirrorchyan' },
        hint: '留空使用 Mirror酱插件中的全局 CDK。安装会消耗一次下载次数。' },
      { key: 'beforeRun', label: '运行前更新', kind: 'boolean', default: true, section: '更新', visibleWhen: { key: 'entry', in: idsOf(item => item.updatable) } },
    ]
  }

  async function install(input: Input) {
    const [kind, ...rest] = optionalText(input.entry).split(':')
    const entry = rest.join(':')
    const provider = registry.requireProvider(kind)
    const listed = provider.catalog?.find(item => item.id === entry)
    if (!listed) throw new Error('请选择安装来源')
    let source = optionalText(input.source) || 'mirrorchyan'
    if (source !== 'mirrorchyan' && source !== 'github') throw new Error('请选择下载来源')
    if (source === 'mirrorchyan' && !listed.mirrorchyan) source = 'github'
    if (source === 'github' && !listed.github) throw new Error(`${listed.label}没有 GitHub 发行版`)
    const channel = optionalText(input.channel) || 'stable'
    if (!channels.has(channel as MirrorChannel)) throw new Error('请选择更新通道')
    const id = randomUUID()
    const box = secrets()
    if (!box && optionalText(input.cdk)) throw new Error('凭据服务不可用，无法保存 CDK')
    const sealed = box && cdkSources.has(source)
      ? await box.seal([{ key: 'cdk', label: 'Mirror酱 CDK', kind: 'password' }], { cdk: input.cdk }, {}, { kind: 'installation', id })
      : {}
    return registry.startInstall({ id, kind, entry, directory: optionalText(input.directory), name: optionalText(input.name), update: {
      source: source as UpdateSource, channel: channel as MirrorChannel, beforeRun: input.beforeRun !== false,
      ...isSealed(sealed.cdk) ? { cdk: sealed.cdk } : {},
    } })
  }

  return {
    components,
    queries: { 'installations.list': rows },
    forms: {
      'installations.save': (input: Input) => fields(registry, registry.get(optionalText(input.id))),
      'installations.install': () => installFields(),
      'installations.finish': () => finishFields(),
    },
    actions: {
      'installations.save': save,
      'installations.install': install,
      'installations.finish': (input: Input) => registry.finishInstall(optionalText(input.id), optionalText(input.directory)),
      'installations.toggle': async (input: Input) => {
        const current = chosen(input)
        const { value } = input
        if (value !== undefined && typeof value !== 'boolean') throw new Error('启用状态必须为布尔值')
        return { enabled: (await database.put('installations', { ...current, enabled: value ?? (current.enabled === false) })).enabled }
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
        // The database detaches the scripts that use the program; the count is reported to the user.
        return database.transaction(async tx => {
          const detached = (await tx.list('scripts', { where: { installationId: current.id }, fields: ['id'] })).length
          await tx.remove('installations', current.id)
          return { detached }
        })
      },
    },
  }
}
