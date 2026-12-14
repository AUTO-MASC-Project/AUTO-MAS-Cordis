import type { Row } from './storage.ts'

export const workflowCollections = ['workflows', 'workflow-runs', 'workflow-steps'] as const
export const workflowProgramRevision = 1

/** Initial limits. Saving and running both enforce them. */
export const workflowLimits = {
  blocks: 300, threads: 16, variables: 100, depth: 24, valueBytes: 64 * 1024, workspaceBytes: 1024 * 1024,
  steps: 2000, budget: 100_000, queued: 20, logLines: 200, nodeTimeoutMs: 60_000,
} as const

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type WorkflowVariableType = 'number' | 'string' | 'boolean' | 'json'
export type WorkflowVariable = { id: string; name: string; type: WorkflowVariableType; initial: Json }

export type WorkflowValue =
  | { kind: 'literal'; value: Json }
  | { kind: 'variable'; id: string }
  | { kind: 'payload' }
  | { kind: 'now' }
  | { kind: 'path'; base: WorkflowValue; path: string[] }
  | { kind: 'object'; base: WorkflowValue; key: string; value: WorkflowValue }
  | { kind: 'array'; items: WorkflowValue[] }
  | { kind: 'text'; parts: WorkflowValue[] }
  | { kind: 'math'; op: 'ADD' | 'MINUS' | 'MULTIPLY' | 'DIVIDE' | 'POWER'; left: WorkflowValue; right: WorkflowValue }
  | { kind: 'compare'; op: 'EQ' | 'NEQ' | 'LT' | 'LTE' | 'GT' | 'GTE'; left: WorkflowValue; right: WorkflowValue }
  | { kind: 'logic'; op: 'AND' | 'OR'; left: WorkflowValue; right: WorkflowValue }
  | { kind: 'not'; value: WorkflowValue }
  /** True while the local wall clock is inside the window. A window may cross midnight. */
  | { kind: 'time-window'; from: string; to: string; weekdays?: number[] }

export type WorkflowTrigger =
  | { kind: 'manual' }
  | { kind: 'schedule'; times: string[]; weekdays: number[] }
  | { kind: 'http'; name: string }
  | { kind: 'run-finished'; scriptId?: string; status?: 'success' | 'error' }
  | { kind: 'queue-finished'; queueId?: string }
  | { kind: 'scheduler-idle' }
  | { kind: 'plugin'; trigger: string; config?: Json }

export type WorkflowWait =
  /** `from: 'run-start'` counts from the start of the run and continues at once when that moment has passed. */
  | { mode: 'duration'; seconds: WorkflowValue; from?: 'arrival' | 'run-start' }
  /** `at` yields "HH:MM" (next occurrence), an ISO date-time, or epoch milliseconds. */
  | { mode: 'until'; at: WorkflowValue }
  | { mode: 'event'; trigger: Exclude<WorkflowTrigger, { kind: 'manual' | 'schedule' | 'http' }>; timeoutSeconds: number; onTimeout?: 'continue' | 'fail'; output?: string }

export type WorkflowStatement = { id: string } & (
  | { kind: 'run-script'; scriptId: string; accountId?: string; input?: WorkflowValue; output?: string; busyWaitSeconds?: number }
  | { kind: 'call-node'; nodeId: string; version: number; input?: WorkflowValue; output?: string; busyWaitSeconds?: number }
  | { kind: 'plugin'; node: string; config?: Json; input?: WorkflowValue; output?: string }
  | { kind: 'set-variable'; variable: string; value: WorkflowValue }
  | { kind: 'if'; condition: WorkflowValue; then: WorkflowStatement[]; else?: WorkflowStatement[] }
  | { kind: 'repeat'; times: WorkflowValue; body: WorkflowStatement[] }
  | { kind: 'for-each'; list: WorkflowValue; variable: string; body: WorkflowStatement[] }
  | { kind: 'while'; condition: WorkflowValue; body: WorkflowStatement[] }
  | { kind: 'wait'; wait: WorkflowWait; overdue?: 'continue' | 'fail' | 'pause' }
  | { kind: 'try'; body: WorkflowStatement[]; handler: WorkflowStatement[]; errorVariable?: string }
  | { kind: 'end' }
  | { kind: 'log' | 'fail'; message: WorkflowValue }
)

export type WorkflowThread = { id: string; label?: string; trigger: WorkflowTrigger; body: WorkflowStatement[] }
export type WorkflowProgram = { revision: 1; variables: WorkflowVariable[]; threads: WorkflowThread[] }
export type WorkflowOptions = { stopOnThreadFailure?: boolean; retrigger?: 'skip' | 'queue' }

export type Workflow = Row & {
  name: string; revision: number; enabled: boolean; program: WorkflowProgram; options?: WorkflowOptions
  /** Editor state. The host stores it and never interprets it. */
  workspace?: Json
}

export type WorkflowContext = { workflowId: string; workflowRunId: string; workflowNodeId: string; workflowThreadId?: string }

/** One level of the execution position. `at` indexes the statement list selected by `branch` of the parent frame's statement. */
export type WorkflowFrame = {
  at: number; branch?: 'then' | 'else' | 'body' | 'handler'
  /** Loop bookkeeping: finished iterations, fixed total, and the list snapshot of a for-each. */
  count?: number; total?: number; items?: Json[]
}
export type WorkflowThreadStatus = 'running' | 'waiting' | 'success' | 'error' | 'cancelled' | 'interrupted'
export type WorkflowThreadState = {
  id: string; label?: string; trigger: WorkflowTrigger['kind']; status: WorkflowThreadStatus; frames: WorkflowFrame[]; payload?: Json
  wait?: { statementId: string; step: number; arrived: string; until?: number; event?: boolean; overdue?: boolean }
  error?: string; logs?: string[]
}
export type WorkflowRunStatus = 'queued' | 'running' | 'waiting' | 'success' | 'error' | 'cancelled' | 'interrupted' | 'skipped' | 'blocked'
export type WorkflowRun = Row & {
  workflowId: string; revision: number; name: string; trigger: WorkflowTrigger['kind']
  status: WorkflowRunStatus; started: string; finished?: string; error?: string
  threads: WorkflowThreadState[]; variables: Record<string, Json>; executed: number; stepCount: number
  definition: Workflow
}
export type WorkflowStep = Row & {
  runId: string; seq: number; threadId: string; statementId: string; kind: WorkflowStatement['kind']; label: string
  status: 'running' | 'success' | 'error' | 'cancelled' | 'interrupted'
  taskId?: string; started: string; finished?: string; input?: Json; output?: Json; error?: string; warning?: string; logs?: string[]
}

export const activeRunStatuses: WorkflowRunStatus[] = ['running', 'waiting']

export function interruptWorkflowRun(run: WorkflowRun, error: string): WorkflowRun {
  return { ...run, status: 'interrupted', error,
    threads: run.threads.map(thread => thread.status === 'running' ? { ...thread, status: 'interrupted' } : thread) }
}

/** Rows written before the block program model are ignored everywhere. */
export function isWorkflow(row: unknown): row is Workflow {
  const program = (row as Workflow | undefined)?.program
  return !!program && program.revision === workflowProgramRevision && Array.isArray(program.threads)
}
export function isWorkflowRun(row: unknown): row is WorkflowRun {
  return Array.isArray((row as WorkflowRun | undefined)?.threads) && isWorkflow((row as WorkflowRun).definition)
}

const fail = (message: string): never => { throw new Error(message) }

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(`${label}格式无效`)
  return value as Record<string, unknown>
}

function text(value: unknown, label: string, max = 180): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) return fail(`请填写有效的${label}`)
  return value.trim()
}

function key(value: unknown, label: string, pattern = /^[\w-]{1,128}$/u): string {
  if (typeof value !== 'string' || !pattern.test(value)) return fail(`${label}标识无效`)
  return value
}

const blockId = /^[^\s\x00-\x1f\x7f]{1,64}$/u
// Blockly assigns variable IDs from the same alphabet as block IDs. Runs key their values by ID, so the prototype key stays out.
const variableId = /^(?!__proto__$)[^\s\x00-\x1f\x7f]{1,64}$/u
const nodeKey = /^[\w.-]{1,64}:[\w.-]{1,64}$/u
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/u
const reservedKeys = new Set(['__proto__', 'prototype', 'constructor'])

export function encodeWorkflowValue(value: unknown, label = '值'): string {
  let encoded: string | undefined
  try { encoded = JSON.stringify(value) } catch { /* reported below */ }
  if (encoded === undefined || Buffer.byteLength(encoded) > workflowLimits.valueBytes) return fail(`${label}必须是 64 KiB 以内的 JSON`)
  return encoded
}

export function copyWorkflowValue(value: unknown, label?: string): Json {
  return JSON.parse(encodeWorkflowValue(value === undefined ? null : value, label)) as Json
}

export function matchesVariableType(type: WorkflowVariableType, value: Json) {
  return type === 'json' || typeof value === type && (type !== 'number' || Number.isFinite(value))
}

function safeKey(value: unknown, label: string) {
  if (typeof value !== 'string' || !value || value.length > 128 || /[\x00-\x1f\x7f]/u.test(value) || reservedKeys.has(value)) return fail(`${label}无效`)
  return value
}

function clockTime(value: unknown, label: string) {
  if (typeof value !== 'string' || !clock.test(value)) return fail(`请填写有效的${label}`)
  return value
}

function weekdays(value: unknown): number[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(day => !Number.isInteger(day) || day < 0 || day > 6)) return fail('请选择有效的星期')
  return [...new Set<number>(value)].sort()
}

function optionalKey(value: unknown, label: string) {
  return value === undefined || value === null || value === '' ? undefined : key(value, label)
}

function seconds(value: unknown, label: string, fallback?: number) {
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fail(`${label}必须是不小于 0 的秒数`)
  return value
}

type Reader = { visit(depth: number): void; variables: Set<string>; ends: number; ids: Set<string> }

function readTrigger(value: unknown, event: boolean): WorkflowTrigger {
  const row = record(value, event ? '等待的事件' : '开始积木')
  switch (row.kind) {
    case 'manual': case 'schedule': case 'http':
      if (event) return fail('只能等待宿主事件或插件事件')
      if (row.kind === 'manual') return { kind: 'manual' }
      if (row.kind === 'http') return { kind: 'http', name: key(row.name, '请求名称', /^[\w-]{1,64}$/u) }
      if (!Array.isArray(row.times) || !row.times.length || row.times.length > 48) return fail('请填写有效的定时时刻')
      return { kind: 'schedule', times: [...new Set(row.times.map(time => clockTime(time, '定时时刻')))].sort(), weekdays: weekdays(row.weekdays) }
    case 'run-finished': {
      if (row.status !== undefined && row.status !== 'success' && row.status !== 'error') return fail('托管结果筛选无效')
      const scriptId = optionalKey(row.scriptId, '托管')
      return { kind: 'run-finished', ...(scriptId ? { scriptId } : {}), ...(row.status ? { status: row.status } : {}) }
    }
    case 'queue-finished': {
      const queueId = optionalKey(row.queueId, '队列')
      return { kind: 'queue-finished', ...(queueId ? { queueId } : {}) }
    }
    case 'scheduler-idle': return { kind: 'scheduler-idle' }
    case 'plugin':
      return { kind: 'plugin', trigger: key(row.trigger, '插件触发器', nodeKey), ...(row.config === undefined ? {} : { config: copyWorkflowValue(row.config, '触发器配置') }) }
    default: return fail('不支持的触发方式')
  }
}

function readValue(source: unknown, reader: Reader, depth: number): WorkflowValue {
  reader.visit(depth)
  const row = record(source, '值积木')
  const read = (name: string) => readValue(row[name], reader, depth + 1)
  const list = (name: string) => {
    const items = row[name]
    if (!Array.isArray(items) || items.length > workflowLimits.blocks) return fail('列表积木大小无效')
    return items.map(item => readValue(item, reader, depth + 1))
  }
  const op = <T extends string>(allowed: readonly T[], label: string): T =>
    allowed.includes(row.op as T) ? row.op as T : fail(`${label}无效`)
  switch (row.kind) {
    case 'literal': return { kind: 'literal', value: copyWorkflowValue(row.value, '字面量') }
    case 'variable': {
      const id = key(row.id, '变量', variableId)
      if (!reader.variables.has(id)) return fail('引用了未声明的变量')
      return { kind: 'variable', id }
    }
    case 'payload': return { kind: 'payload' }
    case 'now': return { kind: 'now' }
    case 'path': {
      if (!Array.isArray(row.path) || !row.path.length || row.path.length > 24) return fail('数据路径无效')
      return { kind: 'path', base: read('base'), path: row.path.map(part => safeKey(part, '数据路径')) }
    }
    case 'object': return { kind: 'object', base: read('base'), key: safeKey(row.key, '对象字段名称'), value: read('value') }
    case 'array': return { kind: 'array', items: list('items') }
    case 'text': return { kind: 'text', parts: list('parts') }
    case 'math': return { kind: 'math', op: op(['ADD', 'MINUS', 'MULTIPLY', 'DIVIDE', 'POWER'] as const, '算术运算'), left: read('left'), right: read('right') }
    case 'compare': return { kind: 'compare', op: op(['EQ', 'NEQ', 'LT', 'LTE', 'GT', 'GTE'] as const, '比较运算'), left: read('left'), right: read('right') }
    case 'logic': return { kind: 'logic', op: op(['AND', 'OR'] as const, '逻辑运算'), left: read('left'), right: read('right') }
    case 'not': return { kind: 'not', value: read('value') }
    case 'time-window': {
      const days = weekdays(row.weekdays)
      return { kind: 'time-window', from: clockTime(row.from, '时间窗口起点'), to: clockTime(row.to, '时间窗口终点'), ...(days.length ? { weekdays: days } : {}) }
    }
    default: return fail('不支持的值积木')
  }
}

function readStatements(source: unknown, reader: Reader, depth: number, label = '积木串'): WorkflowStatement[] {
  if (source === undefined) return []
  if (!Array.isArray(source)) return fail(`${label}格式无效`)
  return source.map(item => readStatement(item, reader, depth))
}

function readStatement(source: unknown, reader: Reader, depth: number): WorkflowStatement {
  reader.visit(depth)
  const row = record(source, '语句积木')
  const id = key(row.id, '积木', blockId)
  if (reader.ids.has(id)) return fail('工作流包含重复的积木 ID')
  reader.ids.add(id)
  const value = (name: string) => readValue(row[name], reader, depth + 1)
  const optional = (name: string) => row[name] === undefined ? {} : { [name]: value(name) }
  const body = (name: string) => readStatements(row[name], reader, depth + 1)
  const variable = (name: string, required = true) => {
    if (!required && (row[name] === undefined || row[name] === null || row[name] === '')) return {}
    const target = key(row[name], '变量', variableId)
    if (!reader.variables.has(target)) return fail('引用了未声明的变量')
    return { [name]: target }
  }
  const busy = () => row.busyWaitSeconds === undefined ? {} : { busyWaitSeconds: seconds(row.busyWaitSeconds, '占用等待时限') }
  switch (row.kind) {
    case 'run-script': {
      const accountId = optionalKey(row.accountId, '账号')
      return { id, kind: 'run-script', scriptId: key(row.scriptId, '托管'), ...(accountId ? { accountId } : {}), ...optional('input'), ...variable('output', false), ...busy() } as WorkflowStatement
    }
    case 'call-node':
      if (typeof row.version !== 'number' || !Number.isSafeInteger(row.version) || row.version < 1) return fail('请选择已发布版本')
      return { id, kind: 'call-node', nodeId: key(row.nodeId, '已发布节点'), version: row.version, ...optional('input'), ...variable('output', false), ...busy() } as WorkflowStatement
    case 'plugin':
      return { id, kind: 'plugin', node: key(row.node, '插件节点', nodeKey), ...(row.config === undefined ? {} : { config: copyWorkflowValue(row.config, '节点配置') }),
        ...optional('input'), ...variable('output', false) } as WorkflowStatement
    case 'set-variable': return { id, kind: 'set-variable', ...variable('variable'), value: value('value') } as WorkflowStatement
    case 'if': return { id, kind: 'if', condition: value('condition'), then: body('then'), ...(row.else === undefined ? {} : { else: body('else') }) }
    case 'repeat': return { id, kind: 'repeat', times: value('times'), body: body('body') }
    case 'for-each': return { id, kind: 'for-each', list: value('list'), ...variable('variable'), body: body('body') } as WorkflowStatement
    case 'while': return { id, kind: 'while', condition: value('condition'), body: body('body') }
    case 'try': return { id, kind: 'try', body: body('body'), handler: body('handler'), ...variable('errorVariable', false) } as WorkflowStatement
    case 'end':
      if (++reader.ends > 1) return fail('一个工作流最多只能有一个「结束工作流」积木')
      return { id, kind: 'end' }
    case 'log': case 'fail': return { id, kind: row.kind, message: value('message') }
    case 'wait': {
      const wait = record(row.wait, '等待设置')
      if (row.overdue !== undefined && row.overdue !== 'continue' && row.overdue !== 'fail' && row.overdue !== 'pause') return fail('过期处理方式无效')
      const overdue: { overdue?: 'continue' | 'fail' | 'pause' } = row.overdue === undefined ? {} : { overdue: row.overdue }
      const inner = (name: string) => readValue(wait[name], reader, depth + 1)
      if (wait.mode === 'duration') {
        if (wait.from !== undefined && wait.from !== 'arrival' && wait.from !== 'run-start') return fail('等待的起算方式无效')
        return { id, kind: 'wait', wait: { mode: 'duration', seconds: inner('seconds'), ...(wait.from ? { from: wait.from } : {}) }, ...overdue }
      }
      if (wait.mode === 'until') return { id, kind: 'wait', wait: { mode: 'until', at: inner('at') }, ...overdue }
      if (wait.mode !== 'event') return fail('等待方式无效')
      const timeoutSeconds = seconds(wait.timeoutSeconds, '等待事件的最长时限')
      if (!timeoutSeconds) return fail('等待事件必须设置最长时限')
      if (wait.onTimeout !== undefined && wait.onTimeout !== 'continue' && wait.onTimeout !== 'fail') return fail('超时处理方式无效')
      const output = wait.output === undefined || wait.output === null || wait.output === '' ? undefined : key(wait.output, '变量', variableId)
      if (output && !reader.variables.has(output)) return fail('引用了未声明的变量')
      return { id, kind: 'wait', wait: { mode: 'event', trigger: readTrigger(wait.trigger, true) as Extract<WorkflowWait, { mode: 'event' }>['trigger'], timeoutSeconds,
        ...(wait.onTimeout ? { onTimeout: wait.onTimeout } : {}), ...(output ? { output } : {}) }, ...overdue }
    }
    default: return fail('不支持的语句积木')
  }
}

/** Structural validation shared by the host and by editors. References to scripts, nodes and plugins are checked by the engine. */
export function validateWorkflowProgram(source: unknown): WorkflowProgram {
  const row = record(source, '工作流程序')
  if (row.revision !== workflowProgramRevision) return fail('不支持的工作流程序版本')
  if (!Array.isArray(row.variables) || row.variables.length > workflowLimits.variables) return fail(`变量不能超过 ${workflowLimits.variables} 个`)
  const names = new Set<string>()
  const variables = row.variables.map((item): WorkflowVariable => {
    const variable = record(item, '变量')
    const name = text(variable.name, '变量名称', 64)
    try {
      const type = variable.type
      if (type !== 'number' && type !== 'string' && type !== 'boolean' && type !== 'json') return fail('类型无效')
      const initial = copyWorkflowValue(variable.initial, '初值')
      if (!matchesVariableType(type, initial)) return fail('初值与类型不符')
      if (names.has(name)) return fail('名称重复')
      names.add(name)
      return { id: key(variable.id, '变量', variableId), name, type, initial }
    } catch (error) { return fail(`变量「${name}」：${(error as Error).message}`) }
  })
  const declared = new Set(variables.map(variable => variable.id))
  if (declared.size !== variables.length) return fail('工作流包含重复的变量 ID')
  if (!Array.isArray(row.threads) || !row.threads.length) return fail('工作流至少需要一个开始积木')
  if (row.threads.length > workflowLimits.threads) return fail(`开始积木不能超过 ${workflowLimits.threads} 个`)
  let blocks = 0
  const reader: Reader = { variables: declared, ends: 0, ids: new Set(), visit(depth) {
    if (depth > workflowLimits.depth || ++blocks > workflowLimits.blocks) fail('积木过多或嵌套过深')
  } }
  const hooks = new Set<string>()
  const threads = row.threads.map((item, index): WorkflowThread => {
    const thread = record(item, '线程')
    const label = typeof thread.label === 'string' && thread.label.trim() ? thread.label.trim().slice(0, 64) : undefined
    try {
      reader.visit(0)
      const id = key(thread.id, '开始积木', blockId)
      if (reader.ids.has(id)) return fail('工作流包含重复的积木 ID')
      reader.ids.add(id)
      const trigger = readTrigger(thread.trigger, false)
      if (trigger.kind === 'http') {
        if (hooks.has(trigger.name)) return fail(`HTTP 请求名称「${trigger.name}」重复`)
        hooks.add(trigger.name)
      }
      return { id, ...(label ? { label } : {}), trigger, body: readStatements(thread.body, reader, 1) }
    } catch (error) { return fail(`${label ?? `线程 ${index + 1}`}：${(error as Error).message}`) }
  })
  return { revision: workflowProgramRevision, variables, threads }
}

export function readWorkflow(value: unknown): Workflow {
  const row = record(value, '工作流')
  const name = text(row.name, '工作流名称')
  const id = row.id ? key(row.id, '工作流') : ''
  if (typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 0) return fail('工作流修订无效')
  if (row.enabled !== undefined && typeof row.enabled !== 'boolean') return fail('工作流的启用状态无效')
  const options = row.options === undefined ? {} : record(row.options, '工作流选项')
  if (options.retrigger !== undefined && options.retrigger !== 'skip' && options.retrigger !== 'queue') return fail('再次触发的处理方式无效')
  if (options.stopOnThreadFailure !== undefined && typeof options.stopOnThreadFailure !== 'boolean') return fail('线程失败选项无效')
  let workspace: Json | undefined
  if (row.workspace !== undefined && row.workspace !== null) {
    let encoded: string | undefined
    try { encoded = JSON.stringify(record(row.workspace, '编辑器工作区')) } catch { /* reported below */ }
    if (!encoded || Buffer.byteLength(encoded) > workflowLimits.workspaceBytes) return fail('编辑器工作区必须是 1 MiB 以内的 JSON 对象')
    workspace = JSON.parse(encoded) as Json
  }
  return { id, name, revision: row.revision, enabled: row.enabled === true, program: validateWorkflowProgram(row.program),
    options: { ...(options.stopOnThreadFailure ? { stopOnThreadFailure: true } : {}), ...(options.retrigger === 'queue' ? { retrigger: 'queue' as const } : {}) },
    ...(workspace === undefined ? {} : { workspace }) }
}

/** Visits every statement, including nested ones. */
export function walkStatements(list: WorkflowStatement[], visit: (statement: WorkflowStatement) => void) {
  for (const statement of list) {
    visit(statement)
    for (const branch of statementBranches(statement)) walkStatements(branch, visit)
  }
}

export function statementBranches(statement: WorkflowStatement): WorkflowStatement[][] {
  switch (statement.kind) {
    case 'if': return [statement.then, statement.else ?? []]
    case 'repeat': case 'for-each': case 'while': return [statement.body]
    case 'try': return [statement.body, statement.handler]
    default: return []
  }
}

export type WorkflowScope = { variables: Record<string, Json>; payload: Json; now: Date }

const truthy = (value: Json) => value !== null && value !== false && value !== 0 && value !== ''

function number(value: Json, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fail(`${label}需要数字`)
  return value
}

export function inTimeWindow(now: Date, from: string, to: string, days?: number[]) {
  const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3))
  const current = now.getHours() * 60 + now.getMinutes()
  const start = minutes(from)
  const end = minutes(to)
  const inside = start <= end ? current >= start && current < end : current >= start || current < end
  if (!inside) return false
  if (!days?.length) return true
  // A window that crosses midnight belongs to the day it started on.
  const day = start > end && current < end ? (now.getDay() + 6) % 7 : now.getDay()
  return days.includes(day)
}

export function evaluateWorkflowValue(value: WorkflowValue, scope: WorkflowScope): Json {
  const read = (item: WorkflowValue) => evaluateWorkflowValue(item, scope)
  switch (value.kind) {
    case 'literal': return structuredClone(value.value)
    case 'variable':
      if (!Object.hasOwn(scope.variables, value.id)) return fail('变量不存在')
      return structuredClone(scope.variables[value.id])
    case 'payload': return structuredClone(scope.payload)
    case 'now': return scope.now.toISOString()
    case 'path': {
      let current = read(value.base)
      for (const part of value.path) {
        if (current === null || typeof current !== 'object' || !Object.hasOwn(current, part) || Array.isArray(current) && !/^(?:0|[1-9]\d*)$/u.test(part)) {
          return fail(`数据中找不到路径 ${value.path.join('.')}`)
        }
        current = (current as Record<string, Json>)[part]
      }
      return current
    }
    case 'object': {
      const base = read(value.base)
      if (base === null || typeof base !== 'object' || Array.isArray(base)) return fail('只能给对象设置字段')
      return { ...base, [value.key]: read(value.value) }
    }
    case 'array': return value.items.map(read)
    case 'text': return value.parts.map(part => {
      const item = read(part)
      return typeof item === 'string' ? item : item === null ? '' : JSON.stringify(item)
    }).join('')
    case 'math': {
      const left = number(read(value.left), '算术运算')
      const right = number(read(value.right), '算术运算')
      const result = value.op === 'ADD' ? left + right : value.op === 'MINUS' ? left - right : value.op === 'MULTIPLY' ? left * right
        : value.op === 'DIVIDE' ? left / right : left ** right
      return Number.isFinite(result) ? result : fail('算术运算的结果不是有限数字')
    }
    case 'compare': {
      const left = read(value.left)
      const right = read(value.right)
      if (value.op === 'EQ' || value.op === 'NEQ') {
        const equal = JSON.stringify(left) === JSON.stringify(right)
        return value.op === 'EQ' ? equal : !equal
      }
      if (typeof left !== typeof right || typeof left !== 'number' && typeof left !== 'string') return fail('只能比较两个数字或两段文本的大小')
      const order = left < right! ? -1 : left > right! ? 1 : 0
      return value.op === 'LT' ? order < 0 : value.op === 'LTE' ? order <= 0 : value.op === 'GT' ? order > 0 : order >= 0
    }
    case 'logic': return value.op === 'AND' ? truthy(read(value.left)) && truthy(read(value.right)) : truthy(read(value.left)) || truthy(read(value.right))
    case 'not': return !truthy(read(value.value))
    case 'time-window': return inTimeWindow(scope.now, value.from, value.to, value.weekdays)
  }
}

export const workflowTruthy = truthy
