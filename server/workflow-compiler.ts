import type { Json, WorkflowProgram, WorkflowStatement, WorkflowThread, WorkflowTrigger, WorkflowValue, WorkflowVariable } from './workflow-model.ts'

/**
 * Compiles a workflow workspace into the program the host interprets.
 * The host validates the result again on save, so this only has to map blocks faithfully and report what is missing.
 * Blocks that do not hang below a start block are left out.
 */

type ObjectValue = Record<string, unknown>
type EventTrigger = Extract<WorkflowTrigger, { kind: 'run-finished' | 'queue-finished' | 'scheduler-idle' | 'plugin' }>
type Declared = { key: string; kind?: string }

const maxWorkspaceBytes = 1024 * 1024
const variableTypes = ['number', 'string', 'boolean', 'json'] as const
const defaults: Record<typeof variableTypes[number], Json> = { number: 0, string: '', boolean: false, json: null }
export const workflowStartBlocks = new Set(['mas_wf_start_manual', 'mas_wf_start_schedule', 'mas_wf_start_http', 'mas_wf_start_run_finished',
  'mas_wf_start_queue_finished', 'mas_wf_start_idle', 'mas_wf_start_plugin'])

function invalid(message: string): never { throw new Error(message) }

function record(value: unknown): ObjectValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {}
}

export function copyWorkflowWorkspace(value: unknown): ObjectValue {
  try {
    if (record(value) !== value) throw new Error()
    const encoded = JSON.stringify(value)
    if (Buffer.byteLength(encoded) > maxWorkspaceBytes) throw new Error()
    return JSON.parse(encoded)
  } catch { return invalid('工作流工作区必须是 1 MiB 以内的 JSON 对象') }
}

const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''
const checked = (value: unknown) => value === true || value === 'TRUE'

// Blockly still reads enabled:false, then serializes the block with one or more disabled reasons.
function disabled(block: ObjectValue) {
  return block.enabled === false || Array.isArray(block.disabledReasons) && block.disabledReasons.length > 0
}

function variableId(field: unknown, label: string): string {
  const id = typeof field === 'string' ? field : record(field).id
  if (typeof id !== 'string' || !id) return invalid(`${label}需要选择一个变量`)
  return id
}

function optionalVariable(field: unknown) {
  const id = typeof field === 'string' ? field : record(field).id
  return typeof id === 'string' && id ? id : undefined
}

function seconds(value: unknown, label: string) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || number < 0) return invalid(`${label}需要不小于 0 的秒数`)
  return number
}

// JSON lookup blocks: which sockets become arguments, and how many of them must be connected.
const jsonShapes: Record<string, { op?: string; args: string[]; required: number; label: string }> = {
  mas_wf_json_get: { op: 'get', args: ['VALUE', 'KEY', 'DEFAULT'], required: 2, label: '取键' },
  mas_wf_json_test: { args: ['VALUE', 'ARG'], required: 2, label: '判断数据' },
  mas_wf_json_info: { args: ['VALUE'], required: 1, label: '数据概况' },
  mas_wf_json_at: { op: 'at', args: ['VALUE', 'INDEX'], required: 2, label: '列表的第几项' },
  mas_wf_json_find: { args: ['VALUE', 'KEY', 'EQUALS'], required: 3, label: '在列表中查找' },
  mas_wf_json_pluck: { op: 'pluck', args: ['VALUE', 'KEY'], required: 2, label: '每一项的键' },
  mas_wf_json_search: { op: 'search', args: ['VALUE', 'KEY'], required: 2, label: '深度查找' },
  mas_wf_json_merge: { op: 'merge', args: ['A', 'B'], required: 2, label: '合并' },
  mas_wf_json_omit: { op: 'omit', args: ['VALUE', 'KEY'], required: 2, label: '删除键' },
  mas_wf_json_text: { args: ['VALUE'], required: 1, label: 'JSON 文本' },
  mas_wf_json_join: { op: 'join', args: ['VALUE', 'SEPARATOR'], required: 2, label: '连接列表' },
}

export function compileWorkflowWorkspace(raw: unknown): WorkflowProgram {
  const workspace = copyWorkflowWorkspace(raw)
  const blocks = record(workspace.blocks)
  const top = Array.isArray(blocks.blocks) ? blocks.blocks : []
  const initials = record(workspace.masInitials)
  const variables = (Array.isArray(workspace.variables) ? workspace.variables : []).map((item): WorkflowVariable => {
    const row = record(item)
    const type = variableTypes.find(candidate => candidate === row.type) ?? 'json'
    const id = text(row.id)
    return { id, name: text(row.name) || id, type, initial: Object.hasOwn(initials, id) ? initials[id] as Json : defaults[type] }
  })

  const argument = (block: ObjectValue, name: string) => {
    const source = record(record(block.inputs)[name])
    return source.block ?? source.shadow
  }

  function value(source: unknown, owner: string): WorkflowValue {
    if (source === undefined) return invalid(`「${owner}」缺少一个输入值`)
    const block = record(source)
    const fields = record(block.fields)
    const read = (name: string, label: string) => value(argument(block, name), label)
    const many = (prefix: string, label: string) => {
      const count = record(block.extraState).itemCount ?? Object.keys(record(block.inputs)).length
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > 300) return invalid(`${label}的大小无效`)
      return Array.from({ length: count }, (_, index): WorkflowValue => {
        const item = argument(block, `${prefix}${index}`)
        return item === undefined ? { kind: 'literal', value: prefix === 'ADD' && block.type === 'text_join' ? '' : null } : value(item, label)
      })
    }
    switch (block.type) {
      case 'text': return { kind: 'literal', value: typeof fields.TEXT === 'string' ? fields.TEXT : '' }
      case 'math_number':
        if (typeof fields.NUM !== 'number' || !Number.isFinite(fields.NUM)) return invalid('数字积木内容无效')
        return { kind: 'literal', value: fields.NUM }
      case 'logic_boolean': return { kind: 'literal', value: fields.BOOL === 'TRUE' }
      case 'logic_null': return { kind: 'literal', value: null }
      case 'mas_json':
        try { return { kind: 'literal', value: JSON.parse(String(fields.JSON)) as Json } }
        catch { return invalid('JSON 积木内容无效') }
      case 'mas_wf_var_get': return { kind: 'variable', id: variableId(fields.VAR, '读取变量') }
      case 'mas_wf_payload': return { kind: 'payload' }
      case 'mas_wf_now': return { kind: 'now' }
      case 'mas_wf_time_window': return { kind: 'time-window', from: text(fields.FROM), to: text(fields.TO) }
      case 'mas_wf_script_result': {
        const id = optionalVariable(fields.VAR)
        if (!id) return invalid('「运行结果」需要选择存放结果的变量')
        // Parts the adapter did not report read as empty instead of failing the thread.
        return { kind: 'json', op: 'get', args: [{ kind: 'variable', id }, { kind: 'literal', value: text(fields.PART) || 'success' }] }
      }
      case 'mas_path': case 'mas_wf_node_output': {
        const base = argument(block, 'VALUE')
        const path = text(block.type === 'mas_path' ? fields.PATH : fields.FIELD).split('.').filter(Boolean)
        if (!path.length) return invalid('读取路径不能为空')
        return { kind: 'path', base: base === undefined ? { kind: 'payload' } : value(base, '读取路径'), path }
      }
      case 'mas_object': {
        const base = argument(block, 'BASE')
        return { kind: 'object', base: base === undefined ? { kind: 'literal', value: {} } : value(base, '对象'), key: text(fields.KEY), value: read('VALUE', '对象') }
      }
      case 'lists_create_with': return { kind: 'array', items: many('ADD', '列表') }
      case 'text_join': return { kind: 'text', parts: many('ADD', '拼接文本') }
      case 'math_arithmetic': return { kind: 'math', op: fields.OP as 'ADD', left: read('A', '算术运算'), right: read('B', '算术运算') }
      case 'logic_compare': return { kind: 'compare', op: fields.OP as 'EQ', left: read('A', '比较'), right: read('B', '比较') }
      case 'logic_operation': return { kind: 'logic', op: fields.OP as 'AND', left: read('A', '逻辑运算'), right: read('B', '逻辑运算') }
      case 'logic_negate': return { kind: 'not', value: read('BOOL', '逻辑非') }
      default: {
        const shape = jsonShapes[String(block.type)]
        if (!shape) return invalid(`「${owner}」连接了工作流不支持的值积木`)
        const op = shape.op ?? String(fields.OP)
        // A trailing socket left open is simply not passed.
        const args = shape.args.flatMap((name, index): WorkflowValue[] => {
          const source = argument(block, name)
          if (source !== undefined) return [value(source, shape.label)]
          return index >= shape.required ? [] : invalid(`「${shape.label}」缺少一个输入值`)
        })
        return { kind: 'json', op: op as 'get', args }
      }
    }
  }

  function eventTrigger(code: string, scriptId = '', status = '', queueId = ''): EventTrigger {
    if (code.startsWith('plugin:')) return { kind: 'plugin', trigger: code.slice('plugin:'.length) }
    if (code === 'run-finished') return { kind: 'run-finished', ...(scriptId ? { scriptId } : {}), ...(status === 'success' || status === 'error' ? { status } : {}) }
    if (code === 'queue-finished') return { kind: 'queue-finished', ...(queueId ? { queueId } : {}) }
    if (code === 'scheduler-idle') return { kind: 'scheduler-idle' }
    return invalid('请选择要等待的事件')
  }

  function chain(source: unknown): WorkflowStatement[] {
    const statements: WorkflowStatement[] = []
    for (let current = source; current !== undefined; current = record(record(current).next).block) {
      const block = record(current)
      if (disabled(block)) continue
      const id = text(block.id)
      const fields = record(block.fields)
      const state = record(block.extraState)
      const read = (name: string, label: string) => value(argument(block, name), label)
      const maybe = (name: string, label: string) => argument(block, name) === undefined ? undefined : read(name, label)
      const body = (name: string) => chain(argument(block, name))
      const output = optionalVariable(fields.OUTPUT)
      const stored = output ? { output } : {}
      const overdue = fields.OVERDUE === 'fail' || fields.OVERDUE === 'pause' ? { overdue: fields.OVERDUE } as const : {}
      switch (block.type) {
        case 'mas_wf_run_script': {
          const input = maybe('INPUT', '运行托管')
          const accountId = text(fields.ACCOUNT)
          if (!text(fields.SCRIPT)) return invalid('「运行托管」需要选择一个托管')
          const result = optionalVariable(fields.RESULT)
          statements.push({ id, kind: 'run-script', scriptId: text(fields.SCRIPT), ...(accountId ? { accountId } : {}), ...(input ? { input } : {}),
            ...(result ? { result } : {}) })
          break
        }
        case 'mas_wf_call_node': {
          const declared = Array.isArray(state.inputs) ? state.inputs as Declared[] : []
          let input = maybe('INPUT', '调用节点')
          // Declared inputs become one object keyed by the names the node published.
          if (declared.length) {
            input = { kind: 'literal', value: {} }
            declared.forEach((port, index) => {
              const socket = argument(block, `IN_${index}`)
              if (socket !== undefined) input = { kind: 'object', base: input!, key: text(port.key), value: value(socket, '调用节点') }
            })
          }
          if (!text(state.node) || typeof state.version !== 'number') return invalid('「调用节点」需要选择一个已发布的节点')
          statements.push({ id, kind: 'call-node', nodeId: text(state.node), version: state.version, ...(input ? { input } : {}), ...stored })
          break
        }
        case 'mas_wf_plugin': {
          const declared = Array.isArray(state.fields) ? state.fields as Declared[] : []
          const config: Record<string, Json> = {}
          for (const field of declared) {
            const raw = fields[`F_${field.key}`]
            if (raw === undefined) continue
            config[field.key] = field.kind === 'boolean' ? checked(raw) : field.kind === 'number' ? Number(raw) : String(raw)
          }
          const cast = (field: Declared, raw: unknown): Json => field.kind === 'boolean' ? checked(raw) : field.kind === 'number' ? Number(raw) : String(raw)
          // A choice on the block, such as a notification channel, and the fields that belong to the chosen option.
          const variants = record(state.variants)
          if (text(variants.key)) {
            if (!text(fields.VARIANT)) return invalid(`「${text(state.name) || '插件节点'}」需要选择${text(variants.label) || '一个选项'}`)
            config[text(variants.key)] = text(fields.VARIANT)
            for (const field of Array.isArray(state.variantFields) ? state.variantFields as Declared[] : []) {
              const raw = fields[`V_${field.key}`]
              if (raw !== undefined) config[field.key] = cast(field, raw)
            }
          }
          const input = maybe('INPUT', '插件节点')
          const sockets = (Array.isArray(state.inputs) ? state.inputs as Declared[] : []).flatMap((socket): [string, WorkflowValue][] => {
            const source = argument(block, `IN_${text(socket.key)}`)
            return source === undefined ? [] : [[text(socket.key), value(source, text(state.name) || '插件节点')]]
          })
          if (!text(state.node)) return invalid('插件节点积木缺少节点标识')
          statements.push({ id, kind: 'plugin', node: text(state.node), config, ...(input ? { input } : {}),
            ...(sockets.length ? { inputs: Object.fromEntries(sockets) } : {}), ...stored })
          break
        }
        case 'mas_wf_var_set': statements.push({ id, kind: 'set-variable', variable: variableId(fields.VAR, '设置变量'), value: read('VALUE', '设置变量') }); break
        case 'controls_if': {
          const count = typeof state.elseIfCount === 'number' ? state.elseIfCount : 0
          if (!Number.isSafeInteger(count) || count < 0 || count > 16) return invalid('条件积木分支数无效')
          // Further "else if" branches nest inside the previous "else". Their IDs derive from the block's own.
          const branch = (index: number): Extract<WorkflowStatement, { kind: 'if' }> => {
            const otherwise = index < count ? [branch(index + 1)] : body('ELSE')
            return { id: index ? `${id}:${index}` : id, kind: 'if', condition: read(`IF${index}`, '如果'), then: body(`DO${index}`),
              ...(otherwise.length ? { else: otherwise } : {}) }
          }
          statements.push(branch(0))
          break
        }
        case 'controls_repeat_ext': statements.push({ id, kind: 'repeat', times: read('TIMES', '重复'), body: body('DO') }); break
        case 'controls_whileUntil': {
          const condition = read('BOOL', '循环')
          statements.push({ id, kind: 'while', condition: fields.MODE === 'UNTIL' ? { kind: 'not', value: condition } : condition, body: body('DO') })
          break
        }
        case 'mas_wf_for_each':
          statements.push({ id, kind: 'for-each', list: read('LIST', '遍历'), variable: variableId(fields.VAR, '遍历'), body: body('DO') })
          break
        case 'mas_wf_try': {
          const errorVariable = optionalVariable(fields.ERRVAR)
          statements.push({ id, kind: 'try', body: body('TRY'), handler: body('CATCH'), ...(errorVariable ? { errorVariable } : {}) })
          break
        }
        case 'mas_wf_wait_seconds':
        case 'mas_wf_wait': {
          // The model counts in seconds. The block lets people pick the unit.
          const scale = block.type === 'mas_wf_wait_seconds' ? 1 : fields.UNIT === 'seconds' ? 1 : fields.UNIT === 'hours' ? 3600 : 60
          const amount = read(block.type === 'mas_wf_wait_seconds' ? 'SECONDS' : 'AMOUNT', '等待')
          const duration: WorkflowValue = scale === 1 ? amount : amount.kind === 'literal' && typeof amount.value === 'number'
            ? { kind: 'literal', value: amount.value * scale } : { kind: 'math', op: 'MULTIPLY', left: amount, right: { kind: 'literal', value: scale } }
          statements.push({ id, kind: 'wait', wait: { mode: 'duration', seconds: duration, ...(fields.FROM === 'run-start' ? { from: 'run-start' as const } : {}) }, ...overdue })
          break
        }
        case 'mas_wf_wait_until': statements.push({ id, kind: 'wait', wait: { mode: 'until', at: read('AT', '等到') }, ...overdue }); break
        case 'mas_wf_wait_event':
          // Minutes on the block. Zero or an empty field waits without a limit.
          statements.push({ id, kind: 'wait', wait: { mode: 'event', trigger: eventTrigger(text(fields.EVENT)),
            timeoutSeconds: fields.MINUTES === undefined ? seconds(fields.TIMEOUT, '最长时限') : seconds(fields.MINUTES || 0, '最长时限') * 60,
            ...(fields.ONTIMEOUT === 'fail' ? { onTimeout: 'fail' as const } : {}), ...stored }, ...overdue })
          break
        case 'mas_wf_end': statements.push({ id, kind: 'end' }); break
        case 'mas_wf_log': statements.push({ id, kind: 'log', message: read('VALUE', '写日志') }); break
        case 'mas_wf_fail': statements.push({ id, kind: 'fail', message: read('VALUE', '主动失败') }); break
        default:
          return invalid(workflowStartBlocks.has(String(block.type)) ? '开始积木只能放在一串积木的顶部' : '遇到工作流不支持的语句积木')
      }
    }
    return statements
  }

  function trigger(block: ObjectValue): WorkflowTrigger {
    const fields = record(block.fields)
    switch (block.type) {
      case 'mas_wf_start_schedule': {
        const times = text(fields.TIMES).split(/[\s,，、]+/u).filter(Boolean)
        if (!times.length) return invalid('定时开始积木需要至少一个时刻')
        return { kind: 'schedule', times, weekdays: [0, 1, 2, 3, 4, 5, 6].filter(day => checked(fields[`D${day}`])) }
      }
      case 'mas_wf_start_http': return { kind: 'http', name: text(fields.NAME) }
      case 'mas_wf_start_run_finished': return eventTrigger('run-finished', text(fields.SCRIPT), text(fields.STATUS))
      case 'mas_wf_start_queue_finished': return eventTrigger('queue-finished', '', '', text(fields.QUEUE))
      case 'mas_wf_start_idle': return { kind: 'scheduler-idle' }
      case 'mas_wf_start_plugin':
        if (!text(fields.TRIGGER)) return invalid('请选择插件事件')
        return { kind: 'plugin', trigger: text(fields.TRIGGER) }
      default: return { kind: 'manual' }
    }
  }

  const threads = top.map(record).filter(block => workflowStartBlocks.has(String(block.type)) && !disabled(block)).map((block, index): WorkflowThread => {
    const label = text(record(block.fields).LABEL)
    try {
      return { id: text(block.id), ...(label ? { label } : {}), trigger: trigger(block), body: chain(record(block.next).block) }
    } catch (error) { throw new Error(`${label || `线程 ${index + 1}`}：${(error as Error).message}`) }
  })
  if (!threads.length) return invalid('请至少放一个开始积木，并在它下面接上要执行的积木')
  return { revision: 1, variables, threads }
}
