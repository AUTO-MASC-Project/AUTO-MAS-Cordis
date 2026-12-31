import { randomUUID } from 'node:crypto'
import type { Context } from 'cordis'
import { adminLevel } from './access-policy.ts'
import type { AccessPrincipal } from './access.ts'
import type { MasDatabase } from './database.ts'
import { field, ui } from './features.ts'
import type { OperationKind } from './operations.ts'
import { Schema } from './schema.ts'
import type { Component, Page } from './ui.ts'

// Who did what (docs/contracts/capabilities.md §2.5). Never what was written: only the names of the fields.

export type OperationResult = 'success' | 'error' | 'denied' | 'confirmation'
export type OperationRecord = {
  id: string
  at: string
  /** Absent for the tokens of the host itself, shown as 本机管理员. */
  userId?: string
  username?: string
  token?: { id: string; name: string }
  operation: string
  kind: OperationKind
  scriptId?: string
  accountId?: string
  fields: string[]
  result: OperationResult
  error?: string
}
const collection = 'operation-records' as const

declare module './database.ts' {
  interface MasTables { 'operation-records': OperationRecord }
}

const maxFields = 50
const maxError = 500
const repeatWindow = 60_000
const recordsPath = '/my-tokens/records'
const results: Record<OperationResult, string> = { success: '成功', error: '失败', denied: '已拒绝', confirmation: '等待确认' }
/** Field keys many actions share; a form's own label comes first. */
const commonLabels = new Map(Object.entries({ id: '对象', value: '开关', name: '名称', userId: '登录账号', scriptId: '托管', accountId: '游戏账号', enabled: '启用', config: '配置', level: '等级', workspace: '画布', options: '选项' }))

/** Shown on the records page and as a tab of the account management page. */
export const recordComponents: Component[] = [
  { type: 'table', title: '最近的操作', query: 'operation-records.list', submitLabel: '筛选',
    fields: [field('result', '结果', { kind: 'select', options: Object.entries(results).map(([value, label]) => ({ value, label })) })], columns: [
      { key: 'at', label: '时间' }, { key: 'who', label: '登录账号' }, { key: 'token', label: '访问令牌' }, { key: 'name', label: '操作' },
      { key: 'target', label: '对象' }, { key: 'fields', label: '涉及的字段' }, { key: 'result', label: '结果' }, { key: 'error', label: '错误' }] },
  { type: 'form', title: '清空操作记录', action: 'operation-records.clear', submitLabel: '清空', result: true, level: 5, dialog: true,
    text: '操作记录不会自动清理。', fields: [field('confirmed', '确认清空，不能恢复', { kind: 'boolean', default: false })] },
]

export class OperationRecords {
  private readonly database: MasDatabase
  private readonly now: () => number
  /** When each caller was last refused an operation, so that a program retrying in a loop does not fill the database. */
  private readonly refused = new Map<string, number>()

  constructor(database: MasDatabase, now: () => number = Date.now) {
    this.database = database
    this.now = now
  }

  async add(actor: AccessPrincipal, entry: Pick<OperationRecord, 'operation' | 'kind' | 'scriptId' | 'accountId' | 'fields' | 'result' | 'error'>) {
    const now = this.now()
    if (entry.result === 'denied') {
      for (const [key, at] of this.refused) if (now - at >= repeatWindow) this.refused.delete(key)
      const key = JSON.stringify([actor.userId, actor.token?.id, entry.kind, entry.operation])
      if (this.refused.has(key)) return
      this.refused.set(key, now)
    }
    const { userId, username, token } = actor
    await this.database.put(collection, { id: randomUUID(), at: new Date(now).toISOString(), ...userId && { userId }, ...username && { username },
      ...token && { token: { id: token.id, name: token.name } }, ...entry, fields: entry.fields.slice(0, maxFields).map(key => key.slice(0, 100)),
      ...entry.error && { error: entry.error.slice(0, maxError) } })
  }

  /** The newest records, of one login account or of everybody. */
  list({ userId, result, offset = 0, limit = 100 }: { userId?: string; result?: OperationResult; offset?: number; limit?: number }) {
    return this.database.list(collection, { where: { ...userId !== undefined && { userId }, ...result && { result } }, orderBy: { at: 'desc' }, offset, limit })
  }

  async clear() {
    return this.database.transaction(async tx => {
      const rows = await tx.list(collection)
      for (const { id } of rows) await tx.remove(collection, id)
      return rows.length
    })
  }
}

/** Records every operation that `invoke` runs or refuses and shows the records. */
export async function registerOperationRecords(ctx: Context, database: MasDatabase) {
  const registry = ui(ctx)
  const records = new OperationRecords(database)
  registry.recordWith(ctx, (actor, entry) => records.add(actor, entry))
  const page: Page = { id: 'operation-records', path: recordsPath, title: '操作记录', icon: 'history', level: 2, nav: false, parent: '/my-tokens',
    description: '网页和访问令牌做过的操作。只记录改了哪些字段，不记录内容。', components: recordComponents }
  registry.scope(ctx, page, {
    'operation-records.list': async (input, actor) => {
      // An unset filter arrives as an empty string.
      const result = input.result || undefined
      const { offset = 0, limit = 100 } = input
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('分页参数无效')
      if (result !== undefined && !Object.hasOwn(results, String(result))) throw new Error('结果筛选无效')
      const everybody = (actor?.level ?? 5) >= adminLevel
      if (!everybody && !actor?.userId) return []
      const rows = await records.list({ ...!everybody && { userId: actor!.userId }, result: result as OperationResult | undefined, offset, limit })
      const scripts = ctx.get('mas.scripts') as { get(id: string): { name: string } | undefined; getAccount(id: string): { name: string } | undefined } | undefined
      return rows.map(row => {
        const form = registry.formLabels(row.operation, { scriptId: row.scriptId })
        return { id: row.id, at: new Date(row.at).toLocaleString('zh-CN', { hour12: false }), who: row.username ?? '本机管理员', token: row.token?.name ?? '',
        operation: row.operation, name: registry.operationSpecs.get(row.operation)?.name ?? form.title ?? row.operation,
        target: [row.scriptId && (scripts?.get(row.scriptId)?.name ?? row.scriptId), row.accountId && (scripts?.getAccount(row.accountId)?.name ?? row.accountId)].filter(Boolean).join(' · '),
        fields: row.fields.map(key => form.labels.get(key) ?? commonLabels.get(key) ?? key).join('、'), result: results[row.result] ?? row.result, error: row.error ?? '' }
      })
    },
  }, {
    'operation-records.clear': async input => {
      if (input.confirmed !== true) throw new Error('请确认清空操作记录')
      return { 已清空: await records.clear() }
    },
  }, { level: 2, actions: { 'operation-records.clear': { level: 5, interactive: true } }, operations: {
    'operation-records.list': { name: '查看操作记录', description: '最近做过的操作和结果，最新的在前。4 级起能看到所有账号的。', output: '操作记录',
      params: Schema.object({ result: Schema.union([Schema.const('success').description('成功'), Schema.const('error').description('失败'), Schema.const('denied').description('已拒绝'), Schema.const('confirmation').description('等待确认')]).description('只看这种结果'),
        offset: Schema.natural().default(0).description('跳过条数'), limit: Schema.natural().min(1).max(200).default(100).description('返回条数') }) },
    'operation-records.clear': { name: '清空操作记录', effect: 'destructive' },
  } })
}
