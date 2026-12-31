import { initiatorOf } from './access.ts'
import { randomUUID } from 'node:crypto'
import type { Context } from 'cordis'
import type { MasDatabase } from './database.ts'
import type { DesktopSession } from './desktop-session.ts'
import { optionalText, textList, type AdapterCatalog } from './adapters.ts'
import { Runner, type Account, type Script } from './execution.ts'
import { manualScriptQueue, startManualRun } from './manual-run.ts'
import { owned } from './features.ts'
import type { QueueExtensions } from './queue-extensions.ts'
import { queueItems, queueTriggers, readQueueItems, readQueueTriggers, type Queue } from './queue-config.ts'
import { Scheduler, type QueueIssue, type QueueResult, type QueueResultRecord, type RunScope } from './scheduler.ts'
import { accountSelectionId, schedulerTargetId } from './scheduler-target.ts'
import { adminLevel, type AccessLevel } from './access-policy.ts'
import { fieldAccess, levelled, mergeFields } from './fields.ts'
import { UiRegistry, type Component, type Field, type Page } from './ui.ts'

import { Schema } from './schema.ts'
import { textParams } from './operations.ts'

const choices = (items: [string, string][]) => items.map(([value, label]) => ({ value, label }))
const timings = choices([['manual', '手动'], ['daily', '每周指定时段'], ['interval', '按间隔'], ['startup', '服务启动时']])
const resultStatuses: Record<string, string> = { success: '成功', error: '失败', cancelled: '已取消', skipped: '跳过', blocked: '待处理' }
const resultStages: Record<string, string> = { preflight: '预检', start: '启动任务', 'prepare-game': '准备游戏', emulator: '模拟器', game: '游戏',
  'start-script': '启动脚本', 'complete-script': '完成脚本', 'finish-task': '任务收尾', installation: '更新脚本程序' }
const itemLabel = (name: string, index: number) => `${index + 1}. ${name}`

/** The outcome of a queue's last finished run, for the queue list. */
function lastRun(record: QueueResultRecord | undefined) {
  if (!record?.finished || !Array.isArray(record.results)) return {}
  const statuses = new Set(record.results.map(row => row.status))
  const succeeded = statuses.has('success')
  const lastStatus = statuses.has('error') || statuses.has('blocked') ? succeeded ? '部分失败' : '失败'
    : succeeded ? '成功' : statuses.has('cancelled') ? '已取消' : '跳过'
  return { lastStatus, lastRunAt: record.finished }
}

const legacyQueueFields: Field[] = [
  { key: 'name', label: '队列名称', required: true },
  { key: 'scriptIds', label: '托管（按执行顺序）', kind: 'multiselect', source: 'queues.scripts', required: true },
  { key: 'mode', label: '触发方式', kind: 'select', options: timings, default: 'manual' },
  { key: 'time', label: '运行时刻（HH:MM）', hint: '填写多个时刻时用逗号分隔。', visibleWhen: { key: 'mode', equals: 'daily' } },
  { key: 'weekdays', label: '指定星期', kind: 'multiselect', ordered: false, options: choices([['1', '周一'], ['2', '周二'], ['3', '周三'], ['4', '周四'], ['5', '周五'], ['6', '周六'], ['0', '周日']]), visibleWhen: { key: 'mode', equals: 'daily' } },
  { key: 'intervalMinutes', label: '运行间隔（分钟）', kind: 'number', min: 1, max: 10080, step: 1, default: 60, visibleWhen: { key: 'mode', equals: 'interval' } },
  { key: 'anchor', label: '间隔计时起点', kind: 'select', default: 'start', options: choices([['start', '上次开始'], ['finish', '上次结束']]), visibleWhen: { key: 'mode', equals: 'interval' } },
  { key: 'enabled', label: '启用调度', kind: 'boolean', default: true },
]

/** What `runSelection` reads: the target of a manual run and the part of it to run. */
const runTarget = Schema.object({
  kind: Schema.union([Schema.const('queue').description('队列'), Schema.const('script').description('托管'), Schema.const('selection').description('多个托管')]).default('queue').description('目标类型'),
  targetId: Schema.string().description('队列或托管 ID，selection 时不填'), accountId: Schema.string().description('只运行这个账号'),
  itemIds: Schema.array(Schema.string()).description('只运行这些队列项；selection 时填托管 ID'), scriptIds: Schema.array(Schema.string()).description('只运行这些托管'),
  startAtItemId: Schema.string().description('从这一项开始'),
})

/** Loads the mirrors the page routes read synchronously; they are released when `ctx` is disposed. */
export async function runPages(ctx: Context, engine: Scheduler) {
  const ui = ctx.get('mas.ui') as UiRegistry
  const database = ctx.get('mas.database') as MasDatabase
  const open = <K extends 'scripts' | 'queues' | 'accounts' | 'emulators' | 'games'>(collection: K) =>
    owned(ctx, () => database.mirror(collection), mirror => mirror.dispose())
  const data = { scripts: await open('scripts'), queues: await open('queues'), accounts: await open('accounts'),
    emulators: await open('emulators'), games: await open('games') }
  const runner = ctx.get('mas.runner') as Runner
  const desktop = () => ctx.get('mas.desktop-session') as DesktopSession | undefined
  const extensions = () => ctx.get('mas.queue-extensions') as QueueExtensions | undefined
  const getScript = (id: string) => data.scripts.get(id)
  const getQueue = (id: string) => data.queues.get(id)
  function editLink(script: Script, issue?: QueueIssue) {
    const detail = `/scripts/${script.id}`
    if (!issue) return detail
    if (issue.kind === 'adapter' && !runner.adapters().includes(script.adapter)) {
      return script.adapter === 'legacy' ? `${detail}/reconfigure` : `/plugins?plugin=${encodeURIComponent(script.adapter)}`
    }
    if (issue.kind === 'emulator' || issue.kind === 'game') {
      const collection = issue.kind === 'emulator' ? 'emulators' : 'games'
      if (issue.targetId && data[collection].has(issue.targetId)) return `/environment/${collection}/${encodeURIComponent(issue.targetId)}/edit`
    }
    return `${detail}/edit`
  }
  const runnable = (script: Script | undefined): script is Script => !!script && !engine.configurationIssues(script).length

  async function runSelection(input: Record<string, unknown>): Promise<{ queue: Queue; scope: RunScope }> {
    const id = optionalText(input.targetId ?? input.id)
    const itemIds = input.itemIds === undefined ? undefined : textList(input.itemIds)
    const script = input.kind === 'script' ? await database.get('scripts', id) : undefined
    const queue: Queue | undefined = input.kind === 'selection'
      ? { id: accountSelectionId, name: '托管与账号', items: [...new Set(itemIds)].map(scriptId => ({ id: scriptId, scriptId })) }
      : script ? manualScriptQueue(script)
      : input.kind === undefined || input.kind === 'queue' ? await database.get('queues', id) : undefined
    if (!queue) throw new Error('执行目标不存在')
    const scriptIds = input.scriptIds === undefined ? undefined : textList(input.scriptIds)
    if (input.kind === 'selection' && (!itemIds?.length || input.itemId || input.accountId)) throw new Error('请选择本次运行的托管或账号')
    const accounts = new Map<string, string[]>()
    const accountsByItem = new Map<string, string[]>()
    const items = queueItems(queue)
    for (const [key, value] of Object.entries(input)) {
      if (key.startsWith('itemAccounts.')) {
        const itemId = key.slice('itemAccounts.'.length)
        if (!items.some(item => item.id === itemId)) throw new Error('所选账号对应的队列项已不存在')
        accountsByItem.set(itemId, textList(value))
      } else if (key.startsWith('accounts.')) accounts.set(key.slice('accounts.'.length), textList(value))
    }
    const itemId = optionalText(input.itemId)
    const accountId = optionalText(input.accountId)
    let target = queue
    if (itemId || accountId) {
      const item = items.find(entry => entry.id === (itemId || script?.id))
      if (!item) throw new Error('所选托管已不属于此目标')
      if (accountId) {
        const account = await database.get('accounts', accountId)
        if (!account || account.scriptId !== item.scriptId) throw new Error('所选账号已不属于此托管')
        const chosen = accountsByItem.get(item.id) ?? accounts.get(item.scriptId)
        accountsByItem.set(item.id, !chosen || chosen.includes(accountId) ? [accountId] : [])
      }
      target = { ...queue, id: schedulerTargetId({ kind: script ? 'script' : 'queue', targetId: id, itemId, accountId }), items: [item] }
    }
    const { executionTarget } = input
    if (executionTarget !== undefined && executionTarget !== null && executionTarget !== 'desktop-session') throw new Error('任务执行位置无效')
    return { queue: executionTarget === undefined ? target : { ...target, executionTarget: executionTarget ?? undefined },
      scope: { startAtItemId: optionalText(input.startAtItemId), itemIds, accountsByItem,
      startAt: optionalText(input.startAt), scriptIds, accounts } }
  }

  /** The extension fields of the queue editor by plugin, for callers who may not change all of them (docs/contracts/access.md). */
  function extensionValues(input: unknown, stored: Queue['extensions'], level: AccessLevel): unknown {
    const registry = extensions()
    if (!registry || level >= adminLevel || !input || typeof input !== 'object') return input
    const values = registry.read(stored)
    return Object.fromEntries(Object.entries(input).map(([plugin, submitted]) => [plugin, submitted && typeof submitted === 'object'
      ? mergeFields(levelled(registry.fields().filter(field => field.plugin === plugin)), submitted as Record<string, unknown>, values[plugin] ?? {}, level) : submitted]))
  }

  /** What the queue editor needs to offer one plan per adapter: script adapters, adapter titles and plans. */
  async function planChoices() {
    const [scripts, plans] = await Promise.all([database.list('scripts', { fields: ['adapter'] }), database.list('plans', { fields: ['name', 'adapter', 'accountId'] })])
    const adapters = ctx.get('mas.adapters') as AdapterCatalog | undefined
    return { scriptAdapters: Object.fromEntries(scripts.map(script => [script.id, script.adapter])),
      planAdapters: [...new Set(scripts.map(script => script.adapter))].flatMap(id => {
        const spec = adapters?.get(id)
        return spec && [...spec.scriptFields, ...spec.accountFields ?? []].some(field => field.plannable) ? [{ id, title: spec.title }] : []
      }),
      plans: plans.filter(plan => typeof plan.adapter === 'string' && !plan.accountId).map(plan => ({ id: plan.id, name: String(plan.name ?? plan.id), adapter: plan.adapter })) }
  }

  /** A queue's plans: at most one per adapter, each for an adapter of a script in the queue. */
  async function readPlanIds(tx: Pick<MasDatabase, 'get'>, value: unknown, scriptIds: string[]) {
    const ids = [...new Set(textList(value))]
    const adapters = new Set<string>()
    for (const scriptId of new Set(scriptIds)) {
      const script = await tx.get('scripts', scriptId)
      if (script) adapters.add(script.adapter)
    }
    const used = new Set<string>()
    for (const planId of ids) {
      const plan = await tx.get('plans', planId)
      if (!plan || typeof plan.adapter !== 'string' || !adapters.has(plan.adapter)) throw new Error('队列计划不存在或不属于队列中的专项')
      if (plan.accountId) throw new Error('账号的专属计划不能用于队列')
      if (used.has(plan.adapter)) throw new Error('每个专项只能选择一个队列计划')
      used.add(plan.adapter)
    }
    return ids
  }

  const columns = [{ key: 'name', label: '托管' }, { key: 'status', label: '状态' }, { key: 'started', label: '开始时间' }, { key: 'error', label: '结果详情' }]
  const observation = { level: 1, routeId: 'page:queues' } as const
  ui.standIn(ctx, 'queues', [{ type: 'metrics', title: '当前调度', query: 'scheduler.observation' }], 1)
  ui.scope(ctx, undefined, { 'scheduler.observation': () => {
    const active = engine.activeIds()
    const progress = active.map((id, index) => {
      const { rows } = engine.progress(id)
      const completed = rows.filter(row => row.status !== 'pending' && row.status !== 'running').length
      return { label: `队列 ${index + 1} · 已处理`, value: `${completed} / ${rows.length}` }
    })
    return [{ label: '运行中的队列', value: active.length }, { label: '调度状态',
      value: engine.pauseState ? '暂停中' : active.length ? '运行中' : '空闲' }, ...progress]
  } }, {}, { queries: { 'scheduler.observation': observation },
    operations: { 'scheduler.observation': { name: '查看调度概况', description: '运行中的队列数和进度，不包含队列和账号名称。' } } })
  ui.scope(ctx, { id: 'queues', path: '/scheduler', view: 'builtin:scheduler', title: '调度中心', icon: 'queues', themeIcon: 'scheduler', description: '选择本次运行的范围，查看任务进度和日志。',
    links: [{ label: '新建任务', href: '/queues/new-run', primary: true }, { label: '调度队列', href: '/queues/manage' }, { label: '工作流', href: '/workflows' }], components: [
      { type: 'table', title: '运行中的任务', query: 'runs.active', columns, rowActions: [{ href: '/history/run/{id}', label: '查看' }, { id: 'runs.stop', label: '停止' }] },
      { type: 'logs', title: '实时日志', query: 'runs.logs' },
    ] }, {
    'queues.list': async () => {
      const upcoming = await engine.upcoming()
      return Promise.all((await database.list('queues')).map(async queue => {
        const { startup, daily, interval } = queueTriggers(queue)
        const modes = [startup !== 'never' && (startup === 'daily-first' ? '每日首次启动' : '服务启动时'),
          daily.enabled && '每周指定时段', interval.enabled && '按间隔'].filter(Boolean)
        return { id: queue.id, name: queue.name, enabled: queue.enabled !== false, mode: modes.join('、') || '手动',
          time: daily.enabled ? daily.slots.filter(slot => slot.enabled).map(slot => slot.time).join('，') : undefined,
          count: queueItems(queue).length, next: upcoming.find(entry => entry.queueId === queue.id)?.at,
          ...lastRun(await database.get('queue-results', queue.id)),
          nextInterval: await engine.nextInterval(queue), running: engine.running(queue.id) }
      }))
    },
    'queues.config': async (input, actor) => {
      const level = actor?.level ?? 5
      // Commands that run on the host are left out below level 4, so the editor does not offer them.
      const trusted = level >= adminLevel
      const extensionFields = (extensions()?.fields() ?? []).filter(field => trusted || fieldAccess(field, level) === 'edit')
      const shown = new Set(extensionFields.map(field => `${field.plugin}\n${field.key}`))
      const id = optionalText(input.id)
      const queue = id ? await database.get('queues', id) : undefined
      if (id && !queue) throw new Error('队列不存在')
      return { id, name: queue?.name ?? '', enabled: queue?.enabled !== false, items: queue ? queueItems(queue) : [],
        executionTarget: queue?.executionTarget ?? null, desktopEnabled: process.platform === 'win32' && !!desktop(),
        ...trusted ? { scriptBefore: queue?.scriptBefore ?? '', scriptAfter: queue?.scriptAfter ?? '' } : {},
        extensionFields, extensions: Object.fromEntries(Object.entries(extensions()?.read(queue?.extensions) ?? {}).map(([plugin, values]) =>
          [plugin, Object.fromEntries(Object.entries(values).filter(([key]) => shown.has(`${plugin}\n${key}`)))])),
        triggers: queueTriggers(queue ?? { id: '', name: '' }), running: queue ? engine.running(id) : false,
        nextInterval: queue ? await engine.nextInterval(queue) : undefined, planIds: queue?.planIds ?? [], ...await planChoices() }
    },
    'runs.active': async () => (await runner.summaryAsync()).filter(run => run.status === 'running'),
    'scheduler.targets': async () => {
      const [accounts, queues, scripts] = await Promise.all([database.list('accounts'),
        database.list('queues'), database.list('scripts')])
      return {
        running: engine.activeIds(), pause: engine.pauseState,
        desktopEnabled: process.platform === 'win32' && !!desktop(),
        queues: queues.map(queue => ({ id: queue.id, name: queue.name, mode: queue.mode, enabled: queue.enabled,
          items: queueItems(queue), scriptIds: queueItems(queue).map(item => item.scriptId) })),
        scripts: scripts.map(({ id, name, adapter, enabled }) => ({
          id, name, adapter, enabled, accounts: accounts.filter(account => account.scriptId === id)
            .map(({ id, name, enabled }) => ({ id, name, enabled })),
        })),
      }
    },
    'scheduler.run-state': async input => {
      const id = input.kind === 'selection' ? accountSelectionId : (await runSelection(input)).queue.id
      const progress = await engine.readProgress(id)
      const rows = await Promise.all(progress.rows.map(async row => ({
        ...row, name: (await database.get('scripts', row.scriptId))?.name ?? row.scriptId,
        accountName: row.accountId ? (await database.get('accounts', row.accountId))?.name : undefined,
      })))
      const pausableRunId = rows.find(row => row.status === 'running' && row.id && runner.canPause?.(row.id))?.id
      return { ...progress, pausableRunId, connecting: desktop()?.waiting(id) ?? false, rows }
    },
    'queues.preflight': async input => {
      const { queue, scope } = await runSelection(input)
      return engine.preflight(queue, scope)
    },
    'queues.results': async input => {
      const result = await database.get('queue-results', optionalText(input.id))
      const rows = Array.isArray(result?.results) ? result.results : []
      return Promise.all(rows.map(async ({ scriptId, accountId, status, id, stage, error }) => ({
        id, name: (await database.get('scripts', scriptId))?.name ?? scriptId,
        accountName: accountId ? (await database.get('accounts', accountId))?.name : undefined,
        status: resultStatuses[status] ?? status, stage: stage && (resultStages[stage] ?? stage), error, hasRun: typeof id === 'string',
      })))
    },
  }, {
    'queues.run': async (input, actor) => {
      const queue = await database.get('queues', optionalText(input.id))
      if (!queue) throw new Error('队列不存在')
      return engine.start(queue, { initiator: initiatorOf(actor) })
    },
    'queues.pause': input => engine.pause(optionalText(input.id), optionalText(input.runId)),
    'queues.resume': input => runner.resumeScript(optionalText(input.id), optionalText(input.runId)),
    'queues.stop': input => {
      const id = optionalText(input.id)
      if (!engine.running(id) && desktop()?.cancelWaiting(id)) return
      engine.stop(id)
    },
    'queues.connect-desktop': input => {
      const id = optionalText(input.id)
      const session = desktop()
      if (!session?.waiting(id)) throw new Error('此队列没有等待桌面分身登录的任务')
      return session.connect()
    },
    'queues.toggle': input => database.transaction(async tx => {
      const queue = await tx.get('queues', optionalText(input.id))
      if (!queue) throw new Error('队列不存在')
      const enabled = typeof input.value === 'boolean' ? input.value : queue.enabled === false
      return tx.put('queues', { ...queue, enabled })
    }),
    'queues.delete': input => {
      const id = optionalText(input.id)
      return engine.remove(id, () => desktop()?.waiting(id) ?? false)
    },
    'queues.reset-interval': async input => {
      const queue = await database.get('queues', optionalText(input.id))
      if (!queue) throw new Error('队列不存在')
      await engine.resetInterval(queue)
    },
    'queues.save': (input, actor) => database.transaction(async tx => {
      const level = actor?.level ?? 5
      const id = optionalText(input.id) || randomUUID()
      const existing = input.id ? await tx.get('queues', id) : undefined
      if (input.id && !existing) throw new Error('队列不存在')
      const name = optionalText(input.name)
      if (!name) throw new Error('请填写队列名称')
      if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new Error('队列的启用状态无效')
      const enabled = input.enabled === undefined ? existing?.enabled ?? true : input.enabled !== false
      if (input.executionTarget !== undefined && input.executionTarget !== null && input.executionTarget !== 'desktop-session') {
        throw new Error('队列执行位置无效')
      }
      const executionTarget = input.executionTarget === undefined ? existing?.executionTarget : input.executionTarget ?? undefined
      const script = (value: unknown, label: string, prior: string | undefined) => {
        if (value === undefined) return prior
        if (typeof value !== 'string' || value.length > 1000) throw new Error(`${label}必须是不超过 1000 字的路径`)
        const next = value.trim() || undefined
        if (level < adminLevel && next !== prior) throw new Error(`没有权限修改${label}`)
        return next
      }
      const scriptBefore = script(input.scriptBefore, '任务前脚本', existing?.scriptBefore)
      const scriptAfter = script(input.scriptAfter, '任务后脚本', existing?.scriptAfter)
      const registry = extensions()
      const ext = registry ? registry.write(extensionValues(input.extensions, existing?.extensions, level), existing?.extensions) : existing?.extensions
      if (input.items !== undefined || input.triggers !== undefined) {
        const items = readQueueItems(input.items)
        const prior = new Map(existing ? queueItems(existing).map(item => [item.id, item.scriptId]) : [])
        if ((await Promise.all([...new Set(items.map(item => item.scriptId))].map(id => tx.get('scripts', id)))).some(script => !script)) throw new Error('请选择有效托管')
        if (items.some(item => prior.has(item.id) && prior.get(item.id) !== item.scriptId)) throw new Error('更换托管时需新建队列项')
        const triggers = readQueueTriggers(input.triggers)
        const planIds = input.planIds === undefined ? existing?.planIds ?? [] : await readPlanIds(tx, input.planIds, items.map(item => item.scriptId))
        return tx.put('queues', { ...existing, id, name, enabled, items, triggers, executionTarget, scriptBefore, scriptAfter, extensions: ext,
          planIds: planIds.length ? planIds : undefined })
      }
      if (existing?.items || existing?.triggers) throw new Error('请刷新页面后编辑此队列')
      const scriptIds = [...new Set(textList(input.scriptIds))]
      if (!scriptIds.length || (await Promise.all(scriptIds.map(id => tx.get('scripts', id)))).some(script => !script)) throw new Error('请选择有效托管')
      const mode = (optionalText(input.mode) || 'manual') as Queue['mode']
      if (!timings.some(option => option.value === mode)) throw new Error('未知触发方式')
      const rawTimes = input.times ?? input.time
      const times = mode === 'daily' ? [...new Set(typeof rawTimes === 'string' ? rawTimes.trim().split(/[\s,，、]+/u).filter(Boolean) : textList(rawTimes))] : []
      if (mode === 'daily' && (!times.length || times.some(time => !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)))) throw new Error('时间必须为 HH:MM')
      const time = mode === 'daily' ? times[0] : optionalText(input.time)
      const intervalMinutes = Number(input.intervalMinutes || 60)
      if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 10080) throw new Error('间隔必须介于 1 至 10080 分钟')
      const weekdays = textList(input.weekdays).map(Number)
      if (weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) throw new Error('星期范围无效')
      return tx.put('queues', { ...existing, id, name, mode, time, times: times.length > 1 ? times : undefined, intervalMinutes, weekdays,
        anchor: input.anchor === 'finish' ? 'finish' : 'start', scriptIds, enabled, executionTarget })
    }),
    'runs.start': async (input, actor) => {
      const { queue, scope } = await runSelection(input)
      return startManualRun(ctx, engine, queue, { ...scope, initiator: initiatorOf(actor) })
    },
  }, { level: 3, operations: {
    'runs.active': { name: '列出运行中的任务', output: '运行记录列表' },
    'scheduler.targets': { name: '列出可运行的目标', description: '全部队列、托管和账号，以及当前正在运行和暂停的队列。启动任务前先用它查 ID。' },
    'scheduler.run-state': { name: '读取运行进度', description: '读出一个运行目标的进度，每个托管和账号一行。', params: runTarget, output: '进度' },
    'queues.config': { name: '读取队列配置', description: '读出队列的队列项、触发时间和计划。不填 ID 时返回新建队列用的默认值。修改队列前先读取，再把整份内容交给「保存队列」。', params: textParams({}, { id: '队列 ID' }) },
    'queues.preflight': { name: '检查能否运行', description: '检查运行范围里的托管、账号和设备是否就绪，不启动任务。', params: runTarget, output: '问题列表' },
    'queues.results': { name: '读取队列上次结果', params: textParams({ id: '队列 ID' }), output: '每个账号的结果' },
    'queues.save': { name: '保存队列', description: '新建或整份覆盖一个队列。items、triggers 的形状与「读取队列配置」返回的相同，没有交回来的队列项会被移除。',
      params: Schema.object({ id: Schema.string().description('队列 ID，留空新建'), name: Schema.string().required().description('队列名称'),
        enabled: Schema.boolean().description('启用调度'), items: Schema.array(Schema.any()).description('队列项'), triggers: Schema.any().description('触发时间'),
        planIds: Schema.array(Schema.string()).description('计划 ID，每个专项最多一个'), executionTarget: Schema.string().description('填 desktop-session 时在桌面分身里运行'),
        extensions: Schema.any().description('插件追加的设置') }) },
    'queues.toggle': { name: '启停队列调度', description: '启用或停用队列的定时触发，不影响正在运行的任务。', params: Schema.object({ id: Schema.string().required().description('队列 ID'), value: Schema.boolean().description('启用') }) },
    'queues.delete': { name: '删除队列', description: '删除队列和它的触发规则，不能恢复。托管和账号不受影响。', params: textParams({ id: '队列 ID' }), effect: 'destructive' },
    'queues.pause': { name: '暂停运行', description: '暂停一个正在运行的队列。', params: textParams({ id: '队列 ID', runId: '运行 ID' }), effect: 'run' },
    'queues.resume': { name: '继续运行', description: '继续一个暂停的队列。', params: textParams({ id: '队列 ID', runId: '运行 ID' }), effect: 'run' },
    'queues.reset-interval': { name: '重置间隔计时', description: '从现在起重新计算按间隔触发的下次时间。', params: textParams({ id: '队列 ID' }) },
    'queues.connect-desktop': { name: '登录桌面分身', description: '为等待中的队列连接桌面分身。', params: textParams({ id: '队列 ID' }), effect: 'run' },
    'runs.start': { name: '启动任务', description: '立即运行选定的队列、托管或账号，会占用设备。', params: runTarget, output: '启动结果', effect: 'run' },
    'queues.list': { workflow: true, name: '列出队列', category: '宿主数据', description: '列出调度队列和它们当前的状态。', output: '队列列表' },
    'queues.run': { workflow: true, effect: 'run', name: '启动队列', category: '宿主数据', description: '立即启动一个调度队列，不等它结束。',
      params: Schema.object({ id: Schema.string().default('').description('队列 ID') }), output: '启动结果' },
    'queues.stop': { workflow: true, effect: 'run', name: '停止队列', category: '宿主数据', description: '停止一个正在运行的调度队列。',
      params: Schema.object({ id: Schema.string().default('').description('队列 ID') }), output: '停止结果' },
  } })

  ui.optionSource(ctx, 'queues.scripts', { cache: false, access: 3,
    resolve: async () => (await database.list('scripts', { fields: ['name'] })).map(script => ({ label: script.name, value: script.id })) })

  ui.pageRoutes(ctx, path => {
    if (path === '/queues/manage') return { id: 'queue-manager', path, nav: false, parent: '/scheduler', title: '调度队列', description: '管理可反复运行的队列与触发规则。',
      links: [{ label: '新建队列', href: '/queues/new', primary: true }], components: [{ type: 'table', title: '队列列表', query: 'queues.list',
        columns: [{ key: 'name', label: '队列名称' }, { key: 'count', label: '托管数' }, { key: 'mode', label: '触发方式' }, { key: 'time', label: '时刻' },
          { key: 'next', label: '下次触发' }, { key: 'lastStatus', label: '上次结果' }, { key: 'lastRunAt', label: '上次运行' },
          { key: 'enabled', label: '启用调度', toggle: 'queues.toggle' }],
        rowActions: [{ label: '编辑', href: '/queues/{id}/edit' }, { label: '运行', href: '/queues/new-run/queue/{id}', visibleWhen: { key: 'running', equals: false } }, { id: 'queues.stop', label: '停止队列', visibleWhen: { key: 'running', equals: true } }],
      }] }
    const edit = /^\/queues\/([\w-]+)\/edit$/.exec(path)
    if (path === '/queues/new' || edit) {
      const queue = edit ? getQueue(edit[1]) : undefined
      if (edit && !queue) return undefined
      // Older page API consumers can keep using the original descriptors for legacy queues.
      const components: Component[] = queue?.items || queue?.triggers ? [] : [{
        type: 'form', title: '队列配置', action: 'queues.save', fields: legacyQueueFields, fixed: queue ? { id: queue.id } : {},
        initial: queue ? { name: queue.name, mode: queue.mode, scriptIds: queue.scriptIds, weekdays: queue.weekdays?.map(String),
          time: queue.mode === 'daily' ? queueTriggers(queue).daily.slots.map(slot => slot.time).join('，') : queue.time,
          intervalMinutes: queue.intervalMinutes, anchor: queue.anchor, enabled: queue.enabled !== false } : { name: '新调度队列' },
        submitLabel: '保存队列', successHref: '/queues/manage',
      }]
      return { id: 'queue-editor', path, view: 'builtin:queue-editor', nav: false, parent: '/queues/manage',
        title: queue ? '编辑调度队列' : '新建调度队列', components }
    }
    if (path === '/queues/new-run') return {
      id: 'run-target', path, nav: false, parent: '/scheduler', title: '新建任务', description: '先选择要运行的托管或队列，再确定本次账号范围。',
      components: [
        { type: 'choices', title: '按队列运行', items: data.queues.list().map(queue => ({ label: queue.name, href: `/queues/new-run/queue/${queue.id}`, tag: `${queueItems(queue).length} 项` })) },
        { type: 'choices', title: '按托管运行', items: data.scripts.list().filter(runnable).map(script => ({ label: script.name,
          icon: (ctx.get('mas.adapters') as AdapterCatalog | undefined)?.get(script.adapter)?.icon, href: `/queues/new-run/script/${script.id}` })) },
      ],
    }
    const target = /^\/queues\/new-run\/(script|queue)\/([\w-]+)$/.exec(path)
    if (!target) return undefined
    const [, kind, id] = target
    const script = kind === 'script' ? getScript(id) : undefined
    const queue = kind === 'queue' ? getQueue(id) : undefined
    if (!queue && !script) return undefined
    const items = queue ? queueItems(queue) : script ? [{ id: script.id, scriptId: script.id }] : []
    const fields: Field[] = []
    const initial: Record<string, string[]> = {}
    const legacyScope = !queue?.items
    const selectionKey = legacyScope ? 'scriptIds' : 'itemIds'
    const readyItems: Array<{ id: string; label: string }> = []
    const blocked: NonNullable<Component['items']> = []
    const savedAccounts = data.accounts.list()
    for (const [index, entry] of items.entries()) {
      const item = getScript(entry.scriptId)
      if (!item) {
        blocked.push({ label: itemLabel(entry.scriptId, index), href: `/queues/${id}/edit`, description: '托管已不存在，请编辑队列。' })
        continue
      }
      const label = queue && !legacyScope ? itemLabel(item.name, index) : item.name
      const accounts = savedAccounts.filter(account => account.scriptId === item.id)
      const available = accounts.filter(account => account.enabled !== false)
      const issues = engine.configurationIssues(item)
      const accountIssue = accounts.length && !available.length ? '当前没有启用的账号。请在托管详情中启用参与调度的账号。' : ''
      if (issues.length || accountIssue) {
        const description = [...issues.map(issue => issue.message), accountIssue].filter(Boolean).join(' ')
        blocked.push({ label, href: editLink(item, issues[0]), description })
        continue
      }
      readyItems.push({ id: legacyScope ? item.id : entry.id, label })
      if (accounts.length) {
        const key = legacyScope ? 'accounts.' + item.id : 'itemAccounts.' + entry.id
        fields.push({ key, label: queue ? `${label} · 账号` : '本次执行的账号', kind: 'multiselect', ordered: false, options: available.map(account => ({ value: account.id, label: account.name })),
          hint: '清空会跳过此托管。' })
        initial[key] = available.map(account => account.id)
      }
    }
    if (queue && readyItems.length) {
      const options = readyItems.map(item => ({ value: item.id, label: item.label }))
      fields.unshift({ key: legacyScope ? 'startAt' : 'startAtItemId', label: '从指定托管开始', kind: 'select', options },
        { key: selectionKey, label: '本次执行的托管', kind: 'multiselect', ordered: false, options, required: true, hint: '实际顺序沿用队列。' })
      initial[selectionKey] = readyItems.map(item => item.id)
    }
    const components: Component[] = readyItems.length
      ? [{ type: 'form', title: '本次执行范围', action: 'runs.start', fields, initial, fixed: { kind, targetId: id }, submitLabel: '开始执行', successHref: '/scheduler' }]
      : [{ type: 'text', title: queue ? '当前队列没有可用托管' : '当前托管无法执行',
        text: blocked.length ? '请处理下列配置，再确认执行范围。' : '请编辑队列并添加可执行托管。' }]
    if (blocked.length) components.push({ type: 'choices', title: '待处理的托管', items: blocked })
    if (readyItems.length) components.push({ type: 'table', aside: true, title: '已保存配置预检', query: 'queues.preflight',
      queryInput: { kind, targetId: id, [selectionKey]: readyItems.map(item => item.id) }, columns: [
        { key: 'name', label: '托管' }, { key: 'accountName', label: '账号' }, { key: 'statusLabel', label: '预检' }, { key: 'reason', label: '检查详情' },
      ], rowActions: [{ label: '查看托管', href: '/scripts/{scriptId}', visibleWhen: { key: 'status', equals: 'blocked' } }] })
    // The last result is stored per queue and read by the table's query, which is empty before the first run.
    if (queue) components.push({ type: 'table', aside: true, title: '最近一次队列结果', query: 'queues.results',
      queryInput: { id: queue.id }, columns: [
        { key: 'name', label: '托管' }, { key: 'accountName', label: '账号' }, { key: 'status', label: '状态' },
        { key: 'stage', label: '失败阶段' }, { key: 'error', label: '详情' },
      ], rowActions: [{ label: '查看运行', href: '/history/run/{id}', visibleWhen: { key: 'hasRun', equals: true } }] })
    return { id: 'run-scope', path, nav: false, parent: '/queues/new-run', title: '确认执行范围', description: queue?.name ?? script?.name,
      links: queue && !items.length ? [{ label: '编辑队列', href: `/queues/${id}/edit` }] : undefined, components,
    } satisfies Page
  }, { match: () => 3 })
}
