import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { Context } from 'cordis'
import { optionalText, textList } from '../adapters.ts'
import type { DatabaseTransaction, MasDatabase } from '../database.ts'
import type { Runner } from '../execution.ts'
import type { Component, Field, FieldExtra, FieldOption, FormFields, Handler, Input, UiRegistry } from '../ui.ts'
import { androidActivity, androidPackage } from './android.ts'
import { checkedAdb } from './connection.ts'
import { adbKind, emulatorKey, managedEmulator, type EmulatorProfile, type EmulatorRegistry, type TargetProfile } from './emulators.ts'
import { instanceIndex } from './managed-instance.ts'
import type { GameProfile, GameRegistry } from './games.ts'
import { acceptsGame, detectedIdentity, parseIdentity } from './game-catalog.ts'
import { launchUrl } from './host.ts'
import { starwardGames, starwardSettings } from './starward.ts'

type Section = {
  id: 'emulators' | 'games'
  name: string
  description: string
  /** Script and account field that references a profile of this section. */
  reference: 'emulatorId' | 'gameId'
  /** Synchronous reads of the section's profiles. */
  profiles: { get(id: string): TargetProfile | undefined; list(): TargetProfile[] }
  fields(current?: TargetProfile): Field[]
  save(input: Input, current?: TargetProfile): TargetProfile
  /** Form values of a stored profile. */
  initial(current: TargetProfile, fields: Field[]): Input
  /** Extra writes in the same transaction as a save. */
  saved?(tx: DatabaseTransaction, previous: TargetProfile | undefined, next: TargetProfile): Promise<void>
  row(profile: TargetProfile): Input | Promise<Input>
  /** Why the option source leaves a profile out for this form, from the values the form passes along. */
  rejects?(profile: TargetProfile, values: Readonly<Input>): string | undefined
}

const makeField = (key: string, label: string, extra: FieldExtra = {}): Field => ({ key, label, ...extra })
const when = (kind: string) => ({ visibleWhen: { key: 'kind', equals: kind } })
const basics = [makeField('name', '配置名称', { required: true, maxLength: 100 })]
const addressField = makeField('address', 'ADB 设备地址', { hint: '支持 ADB 参数的专项会继承此地址。使用上游设备配置的启动器需要选择同一设备。' })
const adbPathField = makeField('adbPath', 'ADB 可执行文件（可使用 PATH）', { kind: 'hostpath' })
const programFields = [
  makeField('command', '前台可执行文件', { kind: 'hostpath', hint: '进程需要保持运行，供本轮确认和收尾。' }),
  makeField('args', '启动参数（JSON 数组）', { kind: 'textarea' }), makeField('cwd', '工作目录', { kind: 'hostpath', directory: true,
    hint: '留空时使用数据目录内该配置的专属目录。启动程序需要从指定位置读取相对路径时，请选择该位置。' }),
]
const timeoutField = makeField('timeoutSeconds', '就绪超时（秒）', { kind: 'number', min: 1, max: 300, step: 1, default: 90 })

function profile(input: Input, existing?: TargetProfile): TargetProfile {
  const name = optionalText(input.name)
  if (!name || name.length > 100) throw new Error('请输入 1 至 100 字符的配置名称')
  const seconds = Number(input.timeoutSeconds ?? 90)
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300) throw new Error('就绪超时必须介于 1 至 300 秒')
  const address = optionalText(input.address)
  const command = optionalText(input.command)
  const cwd = optionalText(input.cwd)
  if (command && !isAbsolute(command) || cwd && !isAbsolute(cwd)) throw new Error('请选择主机上的绝对可执行文件和工作目录')
  return { id: existing?.id ?? randomUUID(), name, enabled: existing?.enabled !== false, timeoutSeconds: seconds,
    address: address ? checkedAdb(address) : undefined, adbPath: optionalText(input.adbPath) || undefined,
    command: command || undefined, args: textList(input.args), cwd: cwd || undefined }
}

function plainInitial(current: TargetProfile, fields: Field[]) {
  return Object.fromEntries(fields.map(field => [field.key, field.key === 'args' ? JSON.stringify(current.args ?? []) : current[field.key] ?? field.default]))
}

export function emulatorSection(registry: EmulatorRegistry): Section {
  return {
    id: 'emulators', name: '模拟器', reference: 'emulatorId', profiles: registry,
    description: '管理 ADB 设备和模拟器的启动配置。多开管理由已启用的模拟器驱动插件提供。',
    fields(current) {
      const drivers = registry.kinds()
      const options = drivers.map(({ kind, driver }) => ({ label: driver.label, value: kind }))
      if (managedEmulator(current?.kind) && !options.some(option => option.value === current.kind)) {
        options.push({ label: `${registry.label(current.kind)}（驱动未启用）`, value: current.kind })
      }
      options.push({ label: '通用模拟器（ADB / 原始）', value: adbKind })
      const fields = [...basics, makeField('kind', '管理方式', { kind: 'select', required: true, default: drivers[0]?.kind ?? adbKind, options }),
        { ...addressField, ...when(adbKind), required: true }, { ...adbPathField, ...when(adbKind) }]
      for (const { kind, driver } of drivers) {
        fields.push(makeField(`${kind}:command`, driver.commandField.label, { ...when(kind), kind: 'hostpath', required: true, hint: driver.commandField.hint }),
          // One profile is one instance: hosted scripts and accounts that pick this profile run exactly this instance.
          makeField(`${kind}:instance`, '模拟器实例', { ...when(kind), kind: 'select', required: true, source: 'emulators.form-instances',
            sourceBy: `${kind}:command`, hint: `托管和账号选择此配置时启动这个实例。没有需要的实例时，可在列表的「管理实例」中新建。` }))
        for (const field of driver.fields ?? []) fields.push({ ...field, ...when(kind), key: `${kind}:${field.key}` })
      }
      fields.push(makeField('command', '启动程序', { ...when(adbKind), kind: 'hostpath', hint: '可选择保持运行的前台程序。' }),
        ...programFields.slice(1).map(field => ({ ...field, ...when(adbKind) })), timeoutField)
      return fields
    },
    initial(current, fields) {
      const emulator = current as EmulatorProfile
      if (!managedEmulator(emulator.kind)) return plainInitial(current, fields)
      const prefix = `${emulator.kind}:`
      return Object.fromEntries(fields.flatMap(field => {
        if (field.key === 'kind') return [[field.key, emulator.kind]]
        if (field.key === `${prefix}command`) return [[field.key, emulator.command]]
        if (field.key === `${prefix}instance`) return emulator.instanceIndex === undefined ? [] : [[field.key, String(emulator.instanceIndex)]]
        if (field.key.startsWith(prefix)) return [[field.key, emulator.options?.[field.key.slice(prefix.length)] ?? field.default]]
        if (['name', 'timeoutSeconds'].includes(field.key)) return [[field.key, current[field.key] ?? field.default]]
        return []
      }))
    },
    save(input, current) {
      const previous = current as EmulatorProfile | undefined
      const kind = optionalText(input.kind) || previous?.kind || adbKind
      if (!managedEmulator(kind)) {
        const config = profile(input, current)
        if (!config.address) throw new Error('请输入模拟器的唯一 ADB 地址')
        return { ...config, kind, instanceIndex: undefined, options: undefined } satisfies EmulatorProfile
      }
      const driver = registry.requireDriver(kind)
      const command = driver.command(optionalText(input[`${kind}:command`]) || undefined)
      const config = profile({ name: input.name, timeoutSeconds: input.timeoutSeconds }, current)
      const options = Object.fromEntries((driver.fields ?? []).flatMap(field => {
        const value = input[`${kind}:${field.key}`]
        return value === undefined ? [] : [[field.key, value]]
      }))
      const instance = instanceIndex(input[`${kind}:instance`])
      if (instance === undefined) throw new Error('请选择模拟器实例')
      const next = { ...config, kind, command, instanceIndex: Number(instance) }
      const owner = registry.list().find(item => item.id !== next.id && emulatorKey(item) === emulatorKey(next))
      if (owner) throw new Error(`实例 ${instance} 已用于模拟器配置「${owner.name}」`)
      const same = previous?.kind === kind && previous.command === command && previous.instanceIndex === next.instanceIndex
      return { ...next, args: undefined, options, address: same ? previous.address : undefined, adbPath: same ? previous.adbPath : undefined } satisfies EmulatorProfile
    },
    async row(item) {
      const emulator = item as EmulatorProfile
      const managed = managedEmulator(emulator.kind)
      const driver = registry.driver(emulator.kind)
      const address = managed ? undefined : emulator.address
      return { kind: emulator.kind, driverLabel: managed ? registry.label(emulator.kind) : undefined, managed,
        managesInstances: !!driver?.maintenance, instanceIndex: emulator.instanceIndex, address, command: emulator.command,
        target: address || emulator.command, version: await registry.version(emulator).catch(() => undefined) }
    },
  }
}

const androidOnly = { visibleWhen: { key: 'platform', equals: 'android' } } as const
const pcOnly = { visibleWhen: { key: 'platform', equals: 'pc' } } as const
const exeOnly = { visibleWhen: { and: [{ key: 'platform', equals: 'pc' }, { key: 'launcher', equals: 'exe' }] } } as const
const starwardOnly = { visibleWhen: { and: [{ key: 'platform', equals: 'pc' }, { key: 'launcher', equals: 'starward' }] } } as const
const urlOnly = { visibleWhen: { and: [{ key: 'platform', equals: 'pc' }, { key: 'launcher', equals: 'url' }] } } as const
const cloudOnly = { visibleWhen: { key: 'platform', equals: 'cloud' } } as const

function gameExecutableName(value: unknown) {
  const text = optionalText(value)
  if (!text) return undefined
  if (text.length > 1000 || /[\u0000-\u001f"<>|*?]/u.test(text)) throw new Error('请输入有效的游戏进程')
  if (!isAbsolute(text) && /[\\/]/u.test(text)) throw new Error('游戏进程请填写绝对路径，或只填文件名')
  return text
}

/** A list, or a comma separated string as forms pass it. Undefined when the form does not restrict anything. */
function listed(value: unknown) {
  return value === undefined || value === '' ? undefined : Array.isArray(value) ? value.map(String) : String(value).split(',')
}

/** The game the user chose, refused when the program or package belongs to another one. */
function chosenIdentity(value: unknown, game: GameProfile, stored: string | undefined, games: GameRegistry) {
  const text = optionalText(value)
  if (!text) return undefined
  const chosen = parseIdentity(text)
  if (!chosen || text !== stored && !games.identityOptions().some(option => option.value === text)) throw new Error('请选择列表中的游戏与区服')
  const found = detectedIdentity(game, games.catalog())
  if (found && (found.game !== chosen.game || found.server && chosen.server && found.server !== chosen.server)) {
    throw new Error(`所填的程序或包名属于「${games.identityLabel(found)}」，与选择的「${games.identityLabel(chosen)}」不一致`)
  }
  return text
}

function gameProfile(input: Input, current: TargetProfile | undefined, games: GameRegistry): GameProfile {
  const config = profile({ name: input.name, timeoutSeconds: input.timeoutSeconds }, current)
  const settle = input.settleSeconds == null || input.settleSeconds === '' ? 0 : Number(input.settleSeconds)
  if (!Number.isInteger(settle) || settle < 0 || settle > 300) throw new Error('就绪后等待必须介于 0 至 300 秒')
  // Every platform field is listed so that saving under another platform drops the previous one's values.
  const base: GameProfile = { id: config.id, name: config.name, enabled: config.enabled, timeoutSeconds: config.timeoutSeconds, platform: 'android',
    settleSeconds: settle || undefined, packageName: undefined, activity: undefined, address: undefined, adbPath: undefined,
    launcher: undefined, command: undefined, args: undefined, cwd: undefined, windowExecutable: undefined, waitForWindow: undefined,
    desktopSession: undefined, gameBiz: undefined, installPath: undefined, url: undefined, identity: undefined, service: undefined }
  const stored = current as GameProfile | undefined
  const identified = (game: GameProfile) => ({ ...game, identity: chosenIdentity(Object.hasOwn(input, 'identity') ? input.identity : stored?.identity, game, stored?.identity, games) })
  if (input.platform === 'android') {
    const android = profile({ name: input.name, timeoutSeconds: input.timeoutSeconds, address: input.address, adbPath: input.adbPath }, current)
    const packageName = androidPackage(input.packageName)
    return identified({ ...base, platform: 'android', address: android.address, adbPath: android.adbPath, packageName,
      activity: packageName ? androidActivity(input.activity) : undefined })
  }
  if (input.platform === 'cloud') {
    const service = optionalText(input.service)
    if (!games.cloudOptions().some(item => item.value === service)) throw new Error('请选择云游戏服务')
    return { ...base, platform: 'cloud', service }
  }
  if (input.platform !== 'pc') throw new Error('请选择游戏平台')
  const windowExecutable = gameExecutableName(input.windowExecutable)
  const waitForWindow = input.waitForWindow === true || undefined
  // Windows only. Elsewhere the option can be turned off but not on, and a save that does not mention it keeps the stored value.
  const inDesktop = stored?.desktopSession === true
  const desktopSession = (process.platform === 'win32' ? input.desktopSession === true : inDesktop && input.desktopSession !== false) || undefined
  if (input.launcher === 'starward') {
    if (process.platform !== 'win32') throw new Error('Starward 游戏启动仅适用于 Windows')
    return { ...base, platform: 'pc', launcher: 'starward', ...starwardSettings(input.gameBiz, input.installPath), windowExecutable, waitForWindow, desktopSession }
  }
  if (input.launcher === 'url') {
    if (process.platform !== 'win32') throw new Error('通过启动链接启动游戏仅适用于 Windows')
    if (!windowExecutable) throw new Error('通过启动链接启动时，请填写游戏进程')
    return identified({ ...base, platform: 'pc', launcher: 'url', url: launchUrl(input.url).url, windowExecutable, waitForWindow, desktopSession })
  }
  if (input.launcher !== undefined && input.launcher !== 'exe') throw new Error('请选择桌面游戏的启动方式')
  const program = profile({ name: input.name, timeoutSeconds: input.timeoutSeconds, command: input.command, args: input.args, cwd: input.cwd }, current)
  if (!program.command) throw new Error('请选择桌面游戏的启动程序')
  return identified({ ...base, platform: 'pc', launcher: 'exe', command: program.command, args: program.args, cwd: program.cwd, windowExecutable, waitForWindow, desktopSession })
}

export function gameSection(games: GameRegistry): Section {
  return {
    id: 'games', name: '游戏', reference: 'gameId', profiles: games, description: '管理安卓应用、桌面游戏和云游戏的启动配置。',
    // Scripts and accounts pass what their adapter supports.
    rejects(item, values) {
      const game = item as GameProfile
      const platforms = listed(values.platforms)
      if (platforms && !platforms.includes(game.platform)) return '平台不受支持'
      return acceptsGame(listed(values.games), games.identity(game)) ? undefined : '不是该专项的游戏'
    },
    fields: current => [...basics, makeField('platform', '平台', { kind: 'select', required: true, default: 'android', options: [
      { label: '安卓', value: 'android' }, { label: '桌面', value: 'pc' }, { label: '云游戏', value: 'cloud' },
    ] }),
    makeField('identity', '游戏与区服（可选）', { kind: 'select', options: games.identityOptions(),
      visibleWhen: { or: [{ key: 'platform', equals: 'android' }, { and: [{ key: 'platform', equals: 'pc' }, { not: { key: 'launcher', equals: 'starward' } }] }] },
      hint: '专项据此只列出自己支持的游戏。留空时按程序文件名或包名识别。' }),
    { ...addressField, ...androidOnly }, { ...adbPathField, ...androidOnly },
    makeField('packageName', '安卓应用包名', { ...androidOnly, hint: '留空时由脚本启动游戏。' }),
    makeField('activity', '安卓启动活动（可选）', { ...androidOnly, hint: '填写应用包名后生效。' }),
    makeField('launcher', '启动方式', { ...pcOnly, kind: 'select', default: 'exe', options: [
      { label: '直接启动', value: 'exe' }, { label: 'Starward', value: 'starward' }, { label: '启动链接', value: 'url' },
    ] }),
    makeField('command', '启动程序', { ...exeOnly, kind: 'hostpath', required: true, hint: '游戏本体，或经启动器拉起时的启动器。' }),
    makeField('args', '启动参数（JSON 数组）', { ...exeOnly, kind: 'textarea' }),
    makeField('cwd', '工作目录', { ...exeOnly, kind: 'hostpath', directory: true,
      hint: '留空时使用数据目录内该配置的专属目录。启动程序需要从指定位置读取相对路径时，请选择该位置。' }),
    makeField('url', '启动链接', { ...urlOnly, required: true, maxLength: 2000,
      hint: '例如 steam://rungameid/123。对应的平台须已安装，仅适用于 Windows。' }),
    makeField('gameBiz', '游戏及区服', { ...starwardOnly, kind: 'select', required: true, options: starwardGames,
      hint: '在 Starward 的设置中启用 URL 协议。' }),
    makeField('installPath', '游戏安装目录（可选）', { ...starwardOnly, kind: 'hostpath', directory: true,
      hint: '选择游戏可执行文件所在的目录。留空使用 Starward 的配置。' }),
    makeField('windowExecutable', '游戏进程', { ...pcOnly, maxLength: 1000,
      hint: '使用启动链接时必填；经启动器或 Steam 等平台拉起时也要填写，否则会把启动器当作游戏关闭。填绝对路径，或只填文件名（如 HTGame.exe）按进程名匹配。' }),
    makeField('waitForWindow', '等待主窗口', { ...pcOnly, kind: 'boolean', hint: '游戏出现主窗口后才交给脚本，仅适用于 Windows。' }),
    ...process.platform === 'win32' ? [makeField('desktopSession', '在桌面分身中运行', { ...pcOnly, kind: 'boolean',
      hint: '游戏和使用它的脚本都在桌面分身中运行，不占用主桌面的鼠标、键盘和焦点。需先在「桌面分身」插件中完成开通，且专项支持桌面分身。' })]
      // A profile set up on Windows keeps the option. It stays visible here, because runs fail until it is turned off.
      : (current as GameProfile | undefined)?.desktopSession === true ? [makeField('desktopSession', '在桌面分身中运行', { ...pcOnly, kind: 'boolean',
        hint: '桌面分身仅支持 Windows，在当前系统上运行会报错。关闭并保存后在主桌面运行，且只能在 Windows 上重新打开。' })] : [],
    makeField('service', '云游戏服务', { ...cloudOnly, kind: 'select', required: true, options: games.cloudOptions() }),
    makeField('settleSeconds', '就绪后等待（秒）', { kind: 'number', min: 0, max: 300, step: 1, default: 0, hint: '宿主启动游戏后再等待的时间。' }),
    timeoutField],
    initial: plainInitial,
    save: (input, current) => gameProfile(input, current, games),
    async row(item) {
      const game = item as GameProfile
      const target = game.platform === 'cloud' ? games.cloudLabel(game.service)
        : game.platform === 'pc' && game.launcher === 'starward' ? starwardGames.find(entry => entry.value === game.gameBiz)?.label ?? game.gameBiz
          : game.platform === 'pc' ? game.launcher === 'url' ? game.url : game.command : game.address || game.packageName
      const identity = games.identity(game)
      return { platform: game.platform, identity: identity && games.identityLabel(identity), launcher: game.platform === 'pc' ? game.launcher ?? 'exe' : undefined, service: game.service,
        address: game.address, packageName: game.packageName, command: game.command, windowExecutable: game.windowExecutable, gameBiz: game.gameBiz, target,
        desktopSession: game.platform === 'pc' && game.desktopSession === true || undefined,
        version: await games.version(game).catch(() => undefined), versionAt: game.platform === 'android' ? game.versionAt : undefined }
    },
  }
}

export type ProfilePanel = { components: Component[]; queries: Record<string, Handler>; actions: Record<string, Handler>; forms: Record<string, FormFields> }

/**
 * Stewards see the environment page and switch entries on and off. Saving an entry names a program, command or address on
 * this host, so the editors and the actions behind them need level 4.
 */
export const profileAccess = 3
export const editorAccess = 4

/**
 * Registers the page and editor routes of one profile section and returns its plugin panel, which the plugin
 * registers together with its other sections.
 */
export function profileSection(ctx: Context, database: MasDatabase, section: Section): ProfilePanel {
  const ui = ctx.get('mas.ui') as UiRegistry
  const { id, name } = section
  const defaultName = `新${name}配置`
  const chosen = (input: Input) => {
    const current = section.profiles.get(optionalText(input.id))
    if (!current) throw new Error(`${name}配置不存在`)
    return current
  }
  const write = (tx: Pick<MasDatabase, 'put'>, row: TargetProfile) => tx.put(id, row as EmulatorProfile & GameProfile)
  const components: Component[] = [
    { type: 'table', title: `${name}配置列表`, query: `${id}.list`, columns: [
      { key: 'name', label: '配置' }, { key: 'target', label: '目标' }, { key: 'enabled', label: '启用', toggle: `${id}.toggle` }, { key: 'id', label: '配置 ID' },
    ], rowActions: [{ href: `/environment/${id}/{id}/edit`, label: '编辑' }, { id: `${id}.toggle`, label: '切换启用' }] },
    { type: 'form', title: `删除${name}配置`, action: `${id}.remove`, fields: [
      makeField('id', '配置 ID', { required: true }), makeField('confirmed', '确认删除', { kind: 'boolean' }),
    ] },
  ]
  ui.optionSource(ctx, `${id}.options`, { cache: false, access: profileAccess, resolve(context) {
    const all = section.profiles.list()
    const options: FieldOption[] = all.filter(row => row.enabled !== false && !section.rejects?.(row, context.values))
      .map(row => ({ label: row.name, value: row.id }))
    // A stored selection that is no longer offered stays listed with the reason, so the editor never shows a bare id.
    for (const selected of context.selected ?? []) {
      if (typeof selected !== 'string' || !selected || options.some(option => option.value === selected)) continue
      const row = all.find(item => item.id === selected)
      const reason = !row ? '配置已删除' : row.enabled === false ? '已停用' : section.rejects?.(row, context.values)
      options.push({ label: row ? row.name : selected, value: selected, description: reason, disabled: true })
    }
    return options
  } })
  const editorPath = new RegExp(`^/environment/${id}/([^/]+)/edit$`)
  const listHref = `/environment?tab=${id}`
  ui.pageRoutes(ctx, path => {
    if (path === `/environment/${id}/new`) {
      const title = `新建${name}配置`
      return { id: `${id}-new`, path, parent: '/environment', nav: false, title, icon: 'environment', description: section.description,
        components: [{ type: 'form', title, action: `${id}.save`, fields: section.fields(), initial: { name: defaultName }, submitLabel: '保存配置', successHref: listHref }] }
    }
    const match = editorPath.exec(path)
    if (!match) return undefined
    let profileId: string
    try { profileId = decodeURIComponent(match[1]) } catch { return undefined }
    const current = section.profiles.get(profileId)
    if (!current) return undefined
    const fields = section.fields(current)
    const title = `编辑${name}配置`
    return {
      id: `${id}-edit`, path, parent: '/environment', nav: false, title, icon: 'environment', description: current.name,
      components: [{ type: 'form', title, action: `${id}.save`, fields, initial: section.initial(current, fields), fixed: { id: current.id },
        submitLabel: '保存配置', successHref: listHref }],
    }
  }, { match: path => path === `/environment/${id}/new` || editorPath.test(path) ? editorAccess : undefined })
  return { components, queries: {
    [`${id}.list`]: () => Promise.all(section.profiles.list().map(async item => ({ id: item.id, name: item.name, enabled: item.enabled !== false, ...await section.row(item) }))),
  }, forms: { [`${id}.save`]: input => section.fields(section.profiles.get(optionalText(input.id))) }, actions: {
    [`${id}.save`]: input => {
      const current = optionalText(input.id) ? chosen(input) : undefined
      // Fields the form does not manage, such as imported `legacy` settings, stay on the profile.
      const updated = { ...current, ...section.save(input, current) }
      return database.transaction(async tx => {
        await section.saved?.(tx, current, updated)
        const result = await write(tx, updated)
        return { id: result.id, name: result.name }
      })
    },
    [`${id}.toggle`]: async input => {
      const current = chosen(input)
      const { value } = input
      if (value !== undefined && typeof value !== 'boolean') throw new Error('启用状态必须为布尔值')
      return { enabled: (await write(database, { ...current, enabled: value ?? (current.enabled === false) })).enabled }
    },
    [`${id}.remove`]: input => {
      if (input.confirmed !== true) throw new Error(`请确认删除${name}配置`)
      const current = chosen(input)
      const runner = ctx.get('mas.runner') as Runner | undefined
      if (runner?.busy()) throw new Error('请在当前任务结束后删除设备配置')
      const where = { [section.reference]: current.id }
      // The database detaches the scripts and accounts that use the profile; the count is reported to the user.
      return database.transaction(async tx => {
        const detached = (await tx.list('scripts', { where, fields: ['id'] })).length + (await tx.list('accounts', { where, fields: ['id'] })).length
        await tx.remove(id, current.id)
        return { detached }
      })
    },
  } }
}
