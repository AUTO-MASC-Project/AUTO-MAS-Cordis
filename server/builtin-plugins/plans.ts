import { randomUUID } from 'node:crypto'
import type { Context } from 'cordis'
import type { AdapterCatalog, AdapterSpec } from '../adapters.ts'
import type { MasDatabase } from '../database.ts'
import type { Account, Script } from '../execution.ts'
import { store, text, ui } from '../features.ts'
import type { Feature, FeatureRuntime } from '../features.ts'
import { fieldIssue, parseFields, type Field } from '../fields.ts'
import { gameDay, gameDays, type GameDay } from '../game-clock.ts'
import { cycleKeyOf, cycleSummary, planSlots, slotEmpty, weekdayLabel, type Plan, type PlanBody, type PlanFields, type PlanService, type PlanSlot } from '../plans.ts'
import type { ScriptManager } from '../script-manager.ts'
import type { Input } from '../ui.ts'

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

export default function createFeature({ orm }: FeatureRuntime): Feature {
  return { id: 'plans', name: '计划', description: '按游戏日覆盖托管和账号设置的计划表', component: {
    inject: ['mas.ui', 'mas.database', 'mas.storage-core', 'mas.adapters', 'mas.scripts', 'mas.plans'], apply(ctx: Context) {
      const data = store(ctx)
      const registry = ui(ctx)
      const adapters = ctx.get('mas.adapters') as AdapterCatalog
      const scripts = ctx.get('mas.scripts') as ScriptManager
      const plans = ctx.get('mas.plans') as PlanService
      const database = orm as MasDatabase

      const requirePlan = (id: string) => {
        const plan = plans.get(id)
        if (!plan) throw new Error('计划不存在')
        return plan
      }
      const planDay = (plan: Plan, now = new Date()) => gameDay(plans.adapterClock(plan.adapter, plans.referenceScript(plan)), now)
      const todayLabel = (plan: Plan) => {
        if (!plan.cycle) return '旧版计划，请重新创建'
        const used = planSlots(plan, planDay(plan)).filter(entry => !slotEmpty(entry.slot)).map(entry => entry.label)
        return used.length ? used.join(' + ') : '没有覆盖'
      }
      const bindingNames = (id: string) => {
        const { accounts, scripts: bound, queues } = plans.bindings(id)
        const scriptName = (scriptId: string) => data.get<Script>('scripts', scriptId)?.name ?? scriptId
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

      const save = async (id: string, values: PlanFields, previous?: Plan) => database.transaction(async tx => {
        const current = await tx.get<Plan>('plans', id)
        if (previous && JSON.stringify(current) !== JSON.stringify(previous)) throw new Error('计划已被修改，请重新加载后保存')
        if (!previous && current) throw new Error('计划已存在')
        return tx.put<Plan>('plans', { id, ...values })
      })

      registry.optionSource(ctx, 'plans.options', { cache: false, access: { capability: 'workspace.manage' }, resolve: ({ values, script }) => {
        const adapter = script?.adapter ?? (typeof values.adapter === 'string' ? values.adapter : undefined)
        if (!adapter) return null
        return data.list<Plan>('plans').filter(plan => plan.adapter === adapter)
          .map(plan => ({ label: plan.name, value: plan.id, description: `${cycleSummary(plan.cycle)} · 今天：${todayLabel(plan)}` }))
      } })

      registry.scope(ctx, { id: 'plans', view: 'builtin:plans', layout: 'full', title: '计划', icon: 'plans',
        description: '按游戏日覆盖托管和账号的设置，绑定到账号、托管或队列后在运行时生效。', components: [] }, {
        'plans.list': () => {
          const all = data.list<Plan>('plans')
          const groups = new Map<string, { adapter: string; title: string; icon?: string; clock?: string; plans: unknown[] }>()
          for (const plan of all) {
            const spec = plan.adapter ? adapters.get(plan.adapter) : undefined
            const key = spec ? spec.id : plan.adapter ?? ''
            if (!groups.has(key)) groups.set(key, { adapter: key, title: spec?.title ?? (plan.adapter ? `${plan.adapter}（专项未启用）` : '旧版计划'), icon: spec?.icon,
              clock: spec ? plans.adapterClock(spec.id).label : undefined, plans: [] })
            const bindings = plans.bindings(plan.id)
            groups.get(key)!.plans.push({ id: plan.id, name: plan.name, description: plan.description,
              cycle: plan.cycle ? cycleSummary(plan.cycle) : '—', today: todayLabel(plan),
              accounts: bindings.accounts.length, scripts: bindings.scripts.length, queues: bindings.queues.length })
          }
          return [...groups.values()]
        },
        'plans.adapters': () => adapters.list().filter(hasPlannable).map(spec => ({ id: spec.id, title: spec.title, icon: spec.icon,
          description: spec.description, clock: plans.adapterClock(spec.id).label })),
        'plans.get': input => {
          const plan = requirePlan(text(input, 'id', '计划'))
          const spec = adapters.get(plan.adapter)
          if (!spec) throw new Error('计划所属的专项未启用')
          const reference = plans.referenceScript(plan)
          const day = planDay(plan)
          return { plan, adapter: { id: spec.id, title: spec.title, icon: spec.icon }, fields: fieldsOf(plan.adapter),
            clock: day.clock.label, today: day, todayKey: plan.cycle ? cycleKeyOf(plan.cycle, day) ?? null : null,
            referenceScriptId: reference?.id ?? null,
            scripts: data.list<Script>('scripts').filter(script => script.adapter === plan.adapter).map(script => ({ id: script.id, name: script.name })),
            accounts: data.list<Account>('accounts').filter(account => data.get<Script>('scripts', account.scriptId)?.adapter === plan.adapter)
              .map(account => ({ id: account.id, scriptId: account.scriptId, name: `${data.get<Script>('scripts', account.scriptId)?.name ?? ''} · ${account.name}`,
                bound: account.planId === plan.id })),
            bindings: bindingNames(plan.id),
            importers: (spec.plans?.importers ?? []).map(({ id, label, description, fields }) => ({ id, label, description, fields: fields ?? [] })) }
        },
        // The reference script and the saved values the plannable fields' sources depend on.
        'plans.context': input => {
          const plan = requirePlan(text(input, 'planId', '计划'))
          const scriptId = text(input, 'scriptId', '托管', false)
          const chosen = scriptId ? data.get<Script>('scripts', scriptId) : undefined
          // `automatic`: the editor cleared the reference script but has not saved yet.
          const script = chosen?.adapter === plan.adapter ? chosen
            : plans.referenceScript(input.automatic === true ? { ...plan, referenceScriptId: undefined } : plan)
          if (!script) return { scriptId: null, values: {} }
          const accountId = text(input, 'accountId', '账号', false)
          const account = accountId ? data.get<Account>('accounts', accountId) : undefined
          const { script: scriptFields, account: accountFields } = fieldsOf(plan.adapter)
          const keys = new Set([...scriptFields, ...accountFields].flatMap(field => [field.sourceBy, ...field.sourceInputs ?? []]).filter((key): key is string => !!key))
          const all = [...adapters.get(plan.adapter)?.scriptFields ?? [], ...adapters.get(plan.adapter)?.accountFields ?? []]
          const saved: Input = { ...record(script.adapterConfig) ? script.adapterConfig : {},
            ...account?.scriptId === script.id && record(account.accountConfig) ? account.accountConfig : {} }
          const values = Object.fromEntries([...keys].flatMap(key => {
            const value = saved[key]
            if (all.find(field => field.key === key)?.kind === 'password' || value === undefined || value === null) return []
            return [[key, value]]
          }))
          return { scriptId: script.id, ...account?.scriptId === script.id ? { accountId: account.id } : {}, values }
        },
        'plans.preview': input => {
          const plan = requirePlan(text(input, 'planId', '计划'))
          const days = Math.min(31, Math.max(1, Number(input.days) || 7))
          const accountId = text(input, 'accountId', '账号', false)
          const scriptId = text(input, 'scriptId', '托管', false)
          const account = accountId ? data.get<Account>('accounts', accountId) : undefined
          const script = data.get<Script>('scripts', account?.scriptId ?? scriptId)
          const fields = fieldsOf(plan.adapter)
          const label = (part: 'script' | 'account', key: string) => fields[part].find(field => field.key === key)?.label ?? key
          const row = (day: GameDay, merged: { script: Input; account: Input; run: boolean }, origin: (part: string, key: string) => string) => ({
            date: day.date, weekday: weekdayLabel(day.weekday), run: merged.run,
            values: (['script', 'account'] as const).flatMap(part => Object.entries(merged[part]).map(([key, value]) => ({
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
                return origin ? `${origin.plan.name} · ${origin.label}` : ''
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
        'plans.save': async input => {
          const id = text(input, 'id', '计划', false)
          const existing = id ? requirePlan(id) : undefined
          const loaded = record(input.loaded) ? input.loaded : undefined
          if (existing && loaded && JSON.stringify(existing) !== JSON.stringify(loaded)) throw new Error('计划已被修改，请重新加载后保存')
          // The editor submits the whole plan, so an optional key it leaves out (a cleared reference script) is removed.
          const values = await plans.normalize(input, existing)
          const saved = await save(existing?.id ?? randomUUID(), values, existing)
          return { id: saved.id, name: saved.name }
        },
        'plans.copy': async input => {
          const plan = requirePlan(text(input, 'id', '计划'))
          const { id: _id, ...rest } = structuredClone(plan)
          const copy = await save(randomUUID(), { ...rest, name: `${plan.name} 副本`.slice(0, 60) })
          return { id: copy.id }
        },
        'plans.delete': async input => {
          const plan = requirePlan(text(input, 'id', '计划'))
          const { accounts, scripts: bound, queues } = bindingNames(plan.id)
          const users = [...accounts.map(item => `账号「${item.name}」`), ...bound.map(item => `托管「${item.name}」`), ...queues.map(item => `队列「${item.name}」`)]
          if (users.length) throw new Error(`计划「${plan.name}」仍被使用：${users.join('、')}。请先改选其他计划`)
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
          // The import dialog submits the importer's fields next to the fixed values; `input` is accepted as well.
          const raw = record(input.input) ? input.input : Object.fromEntries((importer.fields ?? []).flatMap(field => Object.hasOwn(input, field.key) ? [[field.key, input[field.key]]] : []))
          const values = parseFields(importer.fields ?? [], raw, { context: { scriptId: script.id, ...account ? { accountId: account.id } : {} } })
          const body = await importer.read({ script, account, input: values, signal: AbortSignal.timeout(60_000) })
          if (!record(body)) throw new Error('导入器没有返回计划内容')
          const { body: cleaned, dropped } = sanitize(spec.id, body)
          const normalized = await plans.normalize({ name: existing?.name ?? body.name ?? importer.label, description: existing?.description ?? body.description,
            adapter: spec.id, referenceScriptId: existing?.referenceScriptId ?? script.id, ...cleaned }, existing)
          const id = existing?.id ?? randomUUID()
          await database.transaction(async tx => {
            const current = await tx.get<Plan>('plans', id)
            if (existing && JSON.stringify(current) !== JSON.stringify(existing)) throw new Error('计划已被修改，请重新加载后导入')
            await tx.put<Plan>('plans', { id, ...normalized })
            if (bind === 'script') {
              const row = await tx.get<Script>('scripts', script.id)
              if (row) await tx.put('scripts', { ...row, planId: id })
            } else if (bind === 'account' && account) {
              const row = await tx.get<Account>('accounts', account.id)
              if (row) await tx.put('accounts', { ...row, planId: id })
            }
          })
          return { id, dropped }
        },
      }, { capability: 'workspace.manage' })

      registry.pageRoutes(ctx, path => {
        const match = /^\/plans\/([\w-]+)$/u.exec(path)
        if (!match) return undefined
        const plan = plans.get(match[1])
        if (!plan?.adapter || !adapters.get(plan.adapter)) return undefined
        const { script, account } = fieldsOf(plan.adapter)
        // The forms are not rendered: the editor reads the fields from them, with their editor modules filled in.
        return { id: 'plan-editor', path, view: 'builtin:plan-editor', layout: 'full', nav: false, parent: '/plans', title: plan.name,
          components: [{ type: 'form', title: '托管设置', fields: script }, { type: 'form', title: '账号设置', fields: account }] }
      }, { match: () => ({ capability: 'workspace.manage' }) })
    } } }
}
