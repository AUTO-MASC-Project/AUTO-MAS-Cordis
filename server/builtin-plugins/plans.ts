import { randomUUID } from 'node:crypto'
import type { Context } from 'cordis'
import type { AdapterCatalog, AdapterSpec } from '../adapters.ts'
import type { Script } from '../execution.ts'
import { database as databaseOf, text, ui } from '../features.ts'
import type { Feature } from '../features.ts'
import { adminLevel, operatorLevel, type AccessLevel } from '../access-policy.ts'
import type { AccessPrincipal, AccessService } from '../access.ts'
import { fieldAccess, fieldIssue, levelled, parseFields, type Field } from '../fields.ts'
import { gameDay, gameDays, type GameDay } from '../game-clock.ts'
import { mergePlan, ownPlanAvailable, planFields, planForLevel } from '../plan-access.ts'
import { cycleKeyOf, cycleSummary, planSlots, slotEmpty, weekdayLabel, type Plan, type PlanBody, type PlanFields, type PlanService, type PlanSlot } from '../plans.ts'
import type { ScriptManager } from '../script-manager.ts'
import type { Input, UiRule } from '../ui.ts'
import { textParams } from '../operations.ts'
import { Schema } from '../schema.ts'

function record(value: unknown): value is Input {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** A value as the plan editor and the preview show it: option labels for selects, short JSON for objects. */
function display(field: Field | undefined, value: unknown): string {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value === 'boolean') return value ? '是' : '否'
  const label = (item: unknown) => field?.options?.find(option => option.value === item)?.label ?? String(item)
  if (Array.isArray(value)) return value.map(label).join('、')
  if (record(value)) {
    const json = JSON.stringify(value)
    return json.length > 60 ? `${json.slice(0, 57)}…` : json
  }
  const shown = label(value)
  return shown.length > 60 ? `${shown.slice(0, 57)}…` : shown
}

function hasPlannable(spec: AdapterSpec) {
  return [...spec.scriptFields, ...spec.accountFields ?? []].some(field => field.plannable)
}

export default function createFeature(): Feature {
  return { id: 'plans', name: '计划', description: '按游戏日覆盖托管和账号设置的计划表', component: {
    inject: ['mas.ui', 'mas.database', 'mas.adapters', 'mas.scripts', 'mas.plans'], want: ['mas.access'], apply(ctx: Context) {
      const registry = ui(ctx)
      const adapters = ctx.get('mas.adapters') as AdapterCatalog
      const scripts = ctx.get('mas.scripts') as ScriptManager
      const plans = ctx.get('mas.plans') as PlanService
      const database = databaseOf(ctx)

      const requirePlan = (id: string) => {
        const plan = plans.get(id)
        if (!plan) throw new Error('计划不存在')
        return plan
      }
      const levelOf = (actor?: AccessPrincipal): AccessLevel => actor?.level ?? 5
      /** Shared plans are for operators, the plan of an account also for its owner. Other input cannot widen this. */
      const planRule = (id: unknown, permit?: 'edit'): UiRule => {
        const plan = typeof id === 'string' ? plans.get(id) : undefined
        const account = plan?.accountId ? scripts.getAccount(plan.accountId) : undefined
        return account ? { level: 2, scriptId: account.scriptId, accountId: account.id, permit } : operatorLevel
      }
      const planDay = (plan: Plan, now = new Date()) => gameDay(plans.adapterClock(plan.adapter, plans.referenceScript(plan)), now)
      const todayLabel = (plan: Plan) => {
        if (!plan.cycle) return '旧版计划，请重新创建'
        const used = planSlots(plan, planDay(plan)).filter(entry => !slotEmpty(entry.slot)).map(entry => entry.label)
        return used.length ? used.join(' + ') : '没有覆盖'
      }
      const bindingNames = (id: string) => {
        const { accounts, scripts: bound, queues } = plans.bindings(id)
        const scriptName = (scriptId: string) => scripts.get(scriptId)?.name ?? scriptId
        return {
          accounts: accounts.map(account => ({ id: account.id, name: `${scriptName(account.scriptId)} · ${account.name}`, href: `/scripts/${account.scriptId}/accounts/${account.id}/edit` })),
          scripts: bound.map(script => ({ id: script.id, name: script.name, href: `/scripts/${script.id}/edit` })),
          queues: queues.map(queue => ({ id: queue.id, name: queue.name, href: `/queues/${queue.id}/edit` })),
        }
      }
      const fieldsOf = (adapter: string) => plans.fields(adapter)
      const fieldOf = (adapter: string, part: 'script' | 'account', key: string) => fieldsOf(adapter)[part].find(field => field.key === key)

      /** Keeps only plannable keys with valid values, listing what was dropped. */
      const sanitize = (adapter: string, body: PlanBody) => {
        const dropped: { key: string; reason: string }[] = []
        const clean = (slot: unknown): PlanSlot | undefined => {
          if (!record(slot)) return undefined
          const result: PlanSlot = {}
          for (const part of ['script', 'account'] as const) {
            if (!record(slot[part])) continue
            const values: Input = {}
            for (const [key, value] of Object.entries(slot[part])) {
              const field = fieldOf(adapter, part, key)
              const issue = field ? fieldIssue(field, value) : '不能在计划中设置'
              if (issue) dropped.push({ key, reason: issue })
              else values[key] = value
            }
            if (Object.keys(values).length) result[part] = values
          }
          if (typeof slot.run === 'boolean') result.run = slot.run
          if (typeof slot.note === 'string') result.note = slot.note.slice(0, 200)
          return result
        }
        const map = (slots: unknown) => Object.fromEntries(Object.entries(record(slots) ? slots : {}).flatMap(([key, slot]) => {
          const value = clean(slot)
          return value ? [[key, value]] : []
        }))
        return { body: { cycle: body.cycle, base: clean(body.base) ?? {}, days: map(body.days), dates: map(body.dates) }, dropped }
      }

      const save = async (id: string, values: PlanFields, previous?: Plan, isCurrent?: () => boolean) => database.transaction(async tx => {
        if (isCurrent?.() === false) throw new Error('访问权限已变更，请重新加载')
        const current = await tx.get('plans', id)
        if (previous && JSON.stringify(current) !== JSON.stringify(previous)) throw new Error('计划已被修改，请重新加载后保存')
        if (!previous && current) throw new Error('计划已存在')
        return tx.put('plans', { id, ...values })
      })

      registry.optionSource(ctx, 'plans.options', { cache: false, access: 3, resolve: ({ values, script, account }) => {
        const adapter = script?.adapter ?? (typeof values.adapter === 'string' ? values.adapter : undefined)
        if (!adapter) return null
        const owner = account?.id ?? values.id
        return plans.list().filter(plan => plan.adapter === adapter && (!plan.accountId || plan.accountId === owner))
          .map(plan => ({ label: plan.accountId ? `${plan.name}（专属）` : plan.name, value: plan.id, description: `${cycleSummary(plan.cycle)} · 今天：${todayLabel(plan)}` }))
      } })

      registry.scope(ctx, { id: 'plans', view: 'builtin:plans', layout: 'full', title: '计划', icon: 'plans',
        description: '按游戏日覆盖托管和账号的设置，绑定到账号、托管或队列后在运行时生效。', components: [] }, {
        'plans.list': () => {
          const all = plans.list()
          const groups = new Map<string, { adapter: string; title: string; icon?: string; clock?: string; plans: unknown[] }>()
          for (const plan of all) {
            const spec = plan.adapter ? adapters.get(plan.adapter) : undefined
            const key = spec ? spec.id : plan.adapter ?? ''
            if (!groups.has(key)) groups.set(key, { adapter: key, title: spec?.title ?? (plan.adapter ? `${plan.adapter}（专项未启用）` : '旧版计划'), icon: spec?.icon,
              clock: spec ? plans.adapterClock(spec.id).label : undefined, plans: [] })
            const bindings = plans.bindings(plan.id)
            groups.get(key)!.plans.push({ id: plan.id, name: plan.name, description: plan.description,
              owner: plan.accountId ? scripts.getAccount(plan.accountId)?.name : undefined, cycle: plan.cycle ? cycleSummary(plan.cycle) : '—', today: todayLabel(plan),
              accounts: bindings.accounts.length, scripts: bindings.scripts.length, queues: bindings.queues.length })
          }
          return [...groups.values()]
        },
        'plans.adapters': () => adapters.list().filter(hasPlannable).map(spec => ({ id: spec.id, title: spec.title, icon: spec.icon,
          description: spec.description, clock: plans.adapterClock(spec.id).label })),
        'plans.get': (input, actor) => {
          const level = levelOf(actor)
          const plan = requirePlan(text(input, 'id', '计划'))
          const spec = adapters.get(plan.adapter)
          if (!spec) throw new Error('计划所属的专项未启用')
          const reference = plans.referenceScript(plan)
          const day = planDay(plan)
          const owner = plan.accountId ? scripts.getAccount(plan.accountId) : undefined
          // The owner of an account learns nothing about other accounts, 托管 or queues.
          const own = level < operatorLevel
          const usable = own ? owner ? [owner] : [] : scripts.listAccounts().filter(account => !owner || account.id === owner.id)
          const rule = planRule(plan.id, 'edit')
          const editable = !actor || ((ctx.get('mas.access') as AccessService | undefined)?.allows(actor, typeof rule === 'number' ? { level: rule } : rule) ?? actor.role === 'admin')
          return { plan: planForLevel(plans, plan, level), own, editable, owner: owner && { id: owner.id, scriptId: owner.scriptId, name: owner.name },
            adapter: { id: spec.id, title: spec.title, icon: spec.icon }, fields: planFields(plans, plan.adapter, level),
            clock: day.clock.label, today: day, todayKey: plan.cycle ? cycleKeyOf(plan.cycle, day) ?? null : null,
            referenceScriptId: own ? null : reference?.id ?? null,
            scripts: own ? [] : scripts.list().filter(script => script.adapter === plan.adapter).map(script => ({ id: script.id, name: script.name })),
            accounts: usable.filter(account => scripts.get(account.scriptId)?.adapter === plan.adapter)
              .map(account => ({ id: account.id, scriptId: account.scriptId, name: own ? account.name : `${scripts.get(account.scriptId)?.name ?? ''} · ${account.name}`,
                bound: account.planId === plan.id })),
            bindings: own ? { accounts: [], scripts: [], queues: [] } : bindingNames(plan.id),
            importers: level < adminLevel ? [] : (spec.plans?.importers ?? []).map(({ id, label, description, fields }) => ({ id, label, description, fields: fields ?? [] })) }
        },
        // The reference script and the saved values the plannable fields' sources depend on.
        'plans.context': (input, actor) => {
          const plan = requirePlan(text(input, 'planId', '计划'))
          const owner = plan.accountId ? scripts.getAccount(plan.accountId) : undefined
          const scriptId = owner?.scriptId ?? text(input, 'scriptId', '托管', false)
          const chosen = scriptId ? scripts.get(scriptId) : undefined
          // `automatic`: the editor cleared the reference script but has not saved yet.
          const script = chosen?.adapter === plan.adapter ? chosen
            : plans.referenceScript(input.automatic === true ? { ...plan, referenceScriptId: undefined } : plan)
          if (!script) return { scriptId: null, values: {} }
          const accountId = text(input, 'accountId', '账号', false)
          const account = owner ?? (accountId ? scripts.getAccount(accountId) : undefined)
          const { script: scriptFields, account: accountFields } = fieldsOf(plan.adapter)
          const keys = new Set([...scriptFields, ...accountFields].flatMap(field => [field.sourceBy, ...field.sourceInputs ?? []]).filter((key): key is string => !!key))
          const spec = adapters.get(plan.adapter)
          const all = [...levelled(spec?.scriptFields ?? [], spec?.scriptSections), ...levelled(spec?.accountFields ?? [], spec?.accountSections)]
          const saved: Input = { ...record(script.adapterConfig) ? script.adapterConfig : {},
            ...account?.scriptId === script.id && record(account.accountConfig) ? account.accountConfig : {} }
          const values = Object.fromEntries([...keys].flatMap(key => {
            const value = saved[key]
            const field = all.find(item => item.key === key)
            // What the caller may not see is filled in by the host when it queries the source.
            if (!field || field.kind === 'password' || fieldAccess(field, levelOf(actor)) === 'hidden' || value === undefined || value === null) return []
            return [[key, value]]
          }))
          return { scriptId: script.id, ...account?.scriptId === script.id ? { accountId: account.id } : {}, values }
        },
        'plans.preview': (input, actor) => {
          const level = levelOf(actor)
          const stored = requirePlan(text(input, 'planId', '计划'))
          const plan = planForLevel(plans, stored, level)
          const days = Math.min(31, Math.max(1, Number(input.days) || 7))
          const accountId = text(input, 'accountId', '账号', false)
          const scriptId = text(input, 'scriptId', '托管', false)
          const owner = plan.accountId ? scripts.getAccount(plan.accountId) : undefined
          const account = owner ?? (accountId ? scripts.getAccount(accountId) : undefined)
          const script = scripts.get(account?.scriptId ?? scriptId)
          const fields = fieldsOf(plan.adapter)
          const shown = planFields(plans, plan.adapter, level)
          const visible = level >= adminLevel ? undefined : { script: new Set(shown.script.map(field => field.key)), account: new Set(shown.account.map(field => field.key)) }
          const label = (part: 'script' | 'account', key: string) => fields[part].find(field => field.key === key)?.label ?? key
          const row = (day: GameDay, merged: { script: Input; account: Input; run: boolean }, origin: (part: string, key: string) => string) => ({
            date: day.date, weekday: weekdayLabel(day.weekday), run: merged.run,
            values: (['script', 'account'] as const).flatMap(part => Object.entries(merged[part]).filter(([key]) => !visible || visible[part].has(key)).map(([key, value]) => ({
              part, key, label: label(part, key), value: display(fieldOf(plan.adapter, part, key), value), source: origin(part, key) }))),
          })
          if (script && script.adapter === plan.adapter) {
            // Disabled or expired accounts are previewed too: the plan's effect on them is still well defined.
            const target: Script = account && account.scriptId === script.id
              ? { ...script, name: `${script.name} · ${account.name}`, accountId: account.id, accountConfig: account.accountConfig } : script
            const clock = plans.clockFor(target)
            return gameDays(clock, new Date(), days).map(day => {
              const resolution = plans.resolve(target, new Date(day.start), day)
              return row(day, resolution, (part, key) => {
                const origin = resolution.origins.get(`${part}.${key}`)
                if (!origin) return ''
                // The owner of an account does not learn which shared plans and queues the host uses.
                return level < operatorLevel && origin.plan.id !== plan.id ? '管理员的设置' : `${origin.plan.name} · ${origin.label}`
              })
            })
          }
          // Without a target the plan is previewed on its own.
          return gameDays(planDay(plan).clock, new Date(), days).map(day => {
            const merged = { script: {} as Input, account: {} as Input, run: true }
            const origins = new Map<string, string>()
            for (const { label: slot, slot: content } of planSlots(plan, day)) {
              for (const part of ['script', 'account'] as const) for (const [key, value] of Object.entries(content[part] ?? {})) {
                merged[part][key] = value
                origins.set(`${part}.${key}`, slot)
              }
              if (content.run !== undefined) merged.run = content.run
            }
            return row(day, merged, (part, key) => origins.get(`${part}.${key}`) ?? '')
          })
        },
      }, {
        // Gives an account a plan of its own that starts from the plan it uses now.
        'plans.own.create': async (input, actor, isCurrent) => {
          const accountId = text(input, 'accountId', '账号')
          const scriptId = text(input, 'scriptId', '托管')
          const script = scripts.get(scriptId)
          if (!script || !ownPlanAvailable(plans, script.adapter, levelOf(actor))) throw new Error('该专项没有可以在计划中调整的账号设置')
          return database.transaction(async tx => {
            if (isCurrent?.() === false) throw new Error('访问权限已变更，请重新加载')
            const account = await tx.get('accounts', accountId)
            if (!account || account.scriptId !== scriptId) throw new Error('账号不存在')
            const bound = account.planId ? await tx.get('plans', account.planId) : undefined
            if (bound?.accountId === account.id) return { id: bound.id }
            await scripts.assertEditable(scriptId, account.id, tx)
            const found = plans.own(account.id)
            const own = found && await tx.get('plans', found.id)
            const { id: _id, ...content } = structuredClone(bound?.adapter === script.adapter ? bound
              : { id: '', name: '', adapter: script.adapter, cycle: { kind: 'weekly' } as const, base: {}, days: {}, dates: {} } satisfies Plan)
            const plan = own ?? await tx.put('plans', { ...content, id: randomUUID(), name: `${account.name.slice(0, 50)}的计划`, accountId: account.id })
            await tx.put('accounts', { ...account, planId: plan.id })
            return { id: plan.id }
          })
        },
        'plans.save': async (input, actor, isCurrent) => {
          const level = levelOf(actor)
          const id = text(input, 'id', '计划', false)
          const existing = id ? requirePlan(id) : undefined
          const loaded = record(input.loaded) ? input.loaded : undefined
          if (existing && loaded && JSON.stringify(planForLevel(plans, existing, level)) !== JSON.stringify(loaded)) throw new Error('计划已被修改，请重新加载后保存')
          // The editor submits the whole plan, so an optional key it leaves out (a cleared reference script) is removed.
          const adapter = existing?.adapter ?? text(input, 'adapter', '专项')
          const values = await plans.normalize(mergePlan(plans, input, existing, adapter, level), existing)
          const saved = await save(existing?.id ?? randomUUID(), values, existing, isCurrent)
          return { id: saved.id, name: saved.name }
        },
        'plans.copy': async input => {
          const plan = requirePlan(text(input, 'id', '计划'))
          // The copy is a shared plan.
          const { id: _id, accountId: _accountId, ...rest } = structuredClone(plan)
          const copy = await save(randomUUID(), { ...rest, name: `${plan.name} 副本`.slice(0, 60) })
          return { id: copy.id }
        },
        'plans.delete': async input => {
          const plan = requirePlan(text(input, 'id', '计划'))
          if (input.force !== true) {
            const { accounts, scripts: bound, queues } = bindingNames(plan.id)
            const users = [['账号', accounts], ['托管', bound], ['队列', queues]] as const
            const named = users.flatMap(([label, list]) => list.length ? [`${label}：${list.map(item => item.name).join('、')}`] : [])
            if (named.length) throw new Error(`计划「${plan.name}」正在使用（${named.join('；')}），仍要删除请确认`)
          }
          // The database takes the plan off every account, script and queue that still uses it.
          await database.transaction(async tx => {
            if (!await tx.get('plans', plan.id)) throw new Error('计划不存在')
            await tx.remove('plans', plan.id)
          })
        },
        'plans.import': async input => {
          const importerId = text(input, 'importer', '导入方式')
          const spec = adapters.list().find(item => item.plans?.importers?.some(importer => importer.id === importerId))
          const importer = spec?.plans?.importers?.find(item => item.id === importerId)
          if (!spec || !importer) throw new Error('导入方式不可用')
          const script = scripts.get(text(input, 'scriptId', '托管'))
          if (!script || script.adapter !== spec.id) throw new Error('托管不存在或不属于该专项')
          const accountId = text(input, 'accountId', '账号', false)
          const account = accountId ? scripts.getAccount(accountId) : undefined
          if (accountId && (!account || account.scriptId !== script.id)) throw new Error('账号不属于该托管')
          const target = text(input, 'target', '导入目标')
          const existing = target === 'new' ? undefined : requirePlan(target)
          if (existing && existing.adapter !== spec.id) throw new Error('计划不属于该专项')
          const bind = input.bind === 'account' || input.bind === 'script' ? input.bind : undefined
          if (bind === 'account' && !account) throw new Error('请选择要绑定的账号')
          if (existing?.accountId && (bind === 'script' || (bind === 'account' && account?.id !== existing.accountId))) throw new Error('专属计划只能用于所属的账号')
          // The import dialog submits the importer's fields next to the fixed values; `input` is accepted as well.
          const raw = record(input.input) ? input.input : Object.fromEntries((importer.fields ?? []).flatMap(field => Object.hasOwn(input, field.key) ? [[field.key, input[field.key]]] : []))
          const values = parseFields(importer.fields ?? [], raw, { context: { scriptId: script.id, ...account ? { accountId: account.id } : {} } })
          const installation = script.installationId ? scripts.installation(script.installationId) : undefined
          const body = await importer.read({ script: installation ? { ...script, installation } : script, account, input: values, signal: AbortSignal.timeout(60_000) })
          if (!record(body)) throw new Error('导入器没有返回计划内容')
          const { body: cleaned, dropped } = sanitize(spec.id, body)
          const normalized = await plans.normalize({ name: existing?.name ?? body.name ?? importer.label, description: existing?.description ?? body.description,
            adapter: spec.id, referenceScriptId: existing?.referenceScriptId ?? script.id, ...cleaned }, existing)
          const id = existing?.id ?? randomUUID()
          await database.transaction(async tx => {
            const current = await tx.get('plans', id)
            if (existing && JSON.stringify(current) !== JSON.stringify(existing)) throw new Error('计划已被修改，请重新加载后导入')
            await tx.put('plans', { id, ...normalized })
            if (bind) await scripts.assertEditable(script.id, bind === 'account' ? account?.id : undefined, tx)
            if (bind === 'script') {
              const row = await tx.get('scripts', script.id)
              if (row) await tx.put('scripts', { ...row, planId: id })
            } else if (bind === 'account' && account) {
              const row = await tx.get('accounts', account.id)
              if (row) await tx.put('accounts', { ...row, planId: id })
            }
          })
          return { id, dropped }
        },
      }, { level: 3,
        queries: { 'plans.get': input => planRule(input.id), 'plans.context': input => planRule(input.planId), 'plans.preview': input => planRule(input.planId) },
        actions: { 'plans.save': input => planRule(input.id, 'edit'), 'plans.copy': 3, 'plans.delete': 3, 'plans.import': 4,
          'plans.own.create': input => ({ level: 2, scriptId: String(input.scriptId ?? ''), accountId: String(input.accountId ?? ''), permit: 'edit' }) },
        operations: {
          'plans.list': { name: '列出计划', output: '计划列表' },
          'plans.adapters': { name: '列出支持计划的专项' },
          'plans.get': { name: '读取计划', description: '读出计划的内容和可以安排的字段。修改计划前先读取。', params: textParams({ id: '计划 ID' }), listedFrom: 2 },
          'plans.context': { name: '读取计划的参考账号', description: '计划里的选项依赖的托管、账号和已保存的值。', params: textParams({ planId: '计划 ID' }, { scriptId: '托管 ID', accountId: '账号 ID' }), listedFrom: 2 },
          'plans.preview': { name: '预览计划', description: '列出接下来几天实际生效的设置，以及哪几天不运行。', listedFrom: 2,
            params: Schema.object({ planId: Schema.string().required().description('计划 ID'), days: Schema.natural().min(1).max(31).default(7).description('天数'),
              scriptId: Schema.string().description('托管 ID'), accountId: Schema.string().description('账号 ID') }) },
          'plans.save': { name: '保存计划', description: '新建或整份覆盖一个计划。先用「读取计划」取得内容，修改后整份交回，没有交回的安排会被移除。loaded 填读取时的内容，可以避免盖掉别人的修改。', listedFrom: 2,
            params: Schema.object({ id: Schema.string().description('计划 ID，留空新建'), adapter: Schema.string().description('专项 ID，新建时必填'), name: Schema.string().required().description('计划名称'),
              description: Schema.string().description('说明'), cycle: Schema.any().description('周期'), base: Schema.any().description('每天的设置'),
              days: Schema.any().description('按周期日的设置'), dates: Schema.any().description('指定日期的设置'), loaded: Schema.any().description('读取时的计划内容') }) },
          'plans.own.create': { name: '建立我的计划', description: '为一个账号建立专属计划，以它现在使用的计划为起点。', params: textParams({ scriptId: '托管 ID', accountId: '账号 ID' }), output: '计划 ID', listedFrom: 2 },
          'plans.copy': { name: '复制计划', params: textParams({ id: '计划 ID' }), output: '新计划的 ID' },
          'plans.delete': { name: '删除计划', description: '删除计划，不能恢复。使用它的账号、托管和队列会改回没有计划，这时需要 force。', effect: 'destructive',
            params: Schema.object({ id: Schema.string().required().description('计划 ID'), force: Schema.boolean().description('正在使用时仍然删除') }) },
          'plans.import': { name: '从脚本导入计划', description: '用专项提供的导入方式生成计划。target 填已有计划时会覆盖它的内容。', effect: 'destructive',
            params: textParams({ importer: '导入方式 ID', scriptId: '托管 ID', target: '计划 ID，新建填 new' }, { accountId: '账号 ID', bind: '导入后绑定到 account 或 script' }) },
        } })

      registry.pageRoutes(ctx, (path, actor) => {
        const match = /^\/plans\/([\w-]+)$/u.exec(path)
        if (!match) return undefined
        const plan = plans.get(match[1])
        if (!plan?.adapter || !adapters.get(plan.adapter)) return undefined
        const { script, account } = planFields(plans, plan.adapter, levelOf(actor))
        const parent = plan.accountId && levelOf(actor) < operatorLevel ? `/my-hosted/${plan.accountId}` : '/plans'
        // The forms are not rendered: the editor reads the fields from them, with their editor modules filled in.
        return { id: 'plan-editor', path, view: 'builtin:plan-editor', layout: 'full', nav: false, parent, title: plan.name,
          components: [{ type: 'form', title: '托管设置', fields: script }, { type: 'form', title: '账号设置', fields: account }] }
      }, { match: path => planRule(/^\/plans\/([\w-]+)$/u.exec(path)?.[1]) })
    } } }
}
