import { exampleState, nodeBlocks, nodeToolbox } from './blockly-toolbox.ts'
import { block, emptySources, resultParts, startTypes, workflowBlocks, workflowToolbox,
  type BlockArg, type PluginField, type PluginState, type Port, type WorkflowSources } from './workflow-toolbox.ts'

type Hints = Record<string, string>
type Template = { type: string; fields?: Record<string, unknown>; inputs?: Record<string, object>; extraState?: object }
type Entry = {
  type: string; role: 'start' | 'statement' | 'value'; label: string; description?: string
  fields?: Hints; inputs?: Hints; statementInputs?: string[]; terminal?: true; outputs?: Port[]; template: Template
  inputChecks?: Record<string, string[]>; outputChecks?: string[]
}
type Definition = { type: string; message0: string; args0?: BlockArg[]; tooltip?: string; output?: string | string[] | null }
const definitions = new Map<string, Definition>([...nodeBlocks, ...workflowBlocks].map(row => [row.type, row]))
const storeResult = '可选，填写存放结果的变量 ID'
const value = '值积木'
const chain = '语句链'

/** Read the canvas's JSON block declarations, including dropdown codes and the toolbox's shadow inputs. */
function declared(def: Definition, template: Template): Entry {
  const role = startTypes.includes(def.type) ? 'start' : 'previousStatement' in def ? 'statement' : 'value'
  const args = def.args0 ?? []
  const label = def.message0.replace(/%(\d+)/gu, (_, index) => args[Number(index) - 1]?.name ?? '').trim()
  const entry: Entry = { type: def.type, role, label, description: def.tooltip, template }
  if (role === 'statement' && !('nextStatement' in def && def.nextStatement === null)) entry.terminal = true
  if (def.output) entry.outputChecks = [def.output].flat()
  for (const arg of args) {
    if (!arg.name) continue
    if (arg.type.startsWith('input_')) {
      const inputs = entry.inputs ??= {}
      inputs[arg.name] = arg.type === 'input_statement' ? chain : String(arg.check ?? value)
      if (arg.type === 'input_statement') (entry.statementInputs ??= []).push(arg.name)
      else if (arg.check) (entry.inputChecks ??= {})[arg.name] = [arg.check].flat()
      continue
    }
    const fields = template.fields ??= {}
    const hints = entry.fields ??= {}
    if (arg.type === 'field_variable') {
      hints[arg.name] = '变量引用 {id}，须先在 workspace.variables 声明'
      fields[arg.name] = { id: 'result' }
    } else if (arg.options) {
      hints[arg.name] = arg.options.map(([title, code]) => `${code}（${title}）`).join(' / ')
      fields[arg.name] = arg.options[0][1]
    } else if (arg.type === 'field_checkbox') {
      hints[arg.name] = '布尔值'
      fields[arg.name] = arg.checked === true
    } else {
      hints[arg.name] = '文本'
      fields[arg.name] = arg.text ?? ''
    }
  }
  return entry
}

/** Blockly 13.5 Workspace connections. Unchecked sockets (including both sides of logic_compare) accept any value. */
const connections: Record<string, Pick<Entry, 'statementInputs' | 'inputChecks' | 'outputChecks'>> = {
  text: { outputChecks: ['String'] },
  text_join: { outputChecks: ['String'] },
  lists_create_with: { outputChecks: ['Array'] },
  math_number: { outputChecks: ['Number'] },
  math_arithmetic: { inputChecks: { A: ['Number'], B: ['Number'] }, outputChecks: ['Number'] },
  logic_boolean: { outputChecks: ['Boolean'] },
  logic_compare: { outputChecks: ['Boolean'] },
  logic_operation: { inputChecks: { A: ['Boolean'], B: ['Boolean'] }, outputChecks: ['Boolean'] },
  logic_negate: { inputChecks: { BOOL: ['Boolean'] }, outputChecks: ['Boolean'] },
  controls_if: { inputChecks: { IF0: ['Boolean'] }, statementInputs: ['DO0', 'ELSE'] },
  controls_repeat_ext: { inputChecks: { TIMES: ['Number'] }, statementInputs: ['DO'] },
  controls_whileUntil: { inputChecks: { BOOL: ['Boolean'] }, statementInputs: ['DO'] },
  mas_wf_try: { statementInputs: ['TRY', 'CATCH'] },
}

/** Standard Blockly blocks and the custom blocks implemented with init() rather than JSON. */
function custom(template: Template, sources: WorkflowSources): Entry[] {
  const { type } = template
  const entry = (role: Entry['role'], label: string, fields?: Hints, inputs?: Hints, defaults?: Template['fields'], extraState?: object): Entry =>
    ({ type, role, label, fields, inputs, ...connections[type], template: { ...template, fields: defaults, extraState } })
  const pair = { A: value, B: value }
  switch (type) {
    case 'text': return [entry('value', '文本', { TEXT: '文本' }, undefined, { TEXT: '' })]
    case 'math_number': return [entry('value', '数字', { NUM: '数字' }, undefined, { NUM: 0 })]
    case 'logic_boolean': return [entry('value', '布尔值', { BOOL: 'TRUE / FALSE' }, undefined, { BOOL: 'TRUE' })]
    case 'logic_null': return [entry('value', '空值')]
    case 'lists_create_with': case 'text_join':
      return [entry('value', type === 'text_join' ? '拼接文本' : '创建列表', undefined, { ADD0: '值积木，后续 ADD1… 由 extraState.itemCount 决定' }, undefined, { itemCount: 2 })]
    case 'math_arithmetic': return [entry('value', '算术运算', { OP: 'ADD / MINUS / MULTIPLY / DIVIDE / POWER' }, pair, { OP: 'ADD' })]
    case 'logic_compare': return [entry('value', '比较', { OP: 'EQ / NEQ / LT / LTE / GT / GTE' }, pair, { OP: 'EQ' })]
    case 'logic_operation': return [entry('value', '逻辑运算', { OP: 'AND / OR' }, pair, { OP: 'AND' })]
    case 'logic_negate': return [entry('value', '逻辑非', undefined, { BOOL: value })]
    case 'controls_if': return [entry('statement', '如果', undefined,
      { IF0: '条件值，后续条件 IF1… 由 extraState.elseIfCount 决定', DO0: '语句链，后续分支 DO1…', ELSE: '否则语句链，需 extraState.hasElse=true' },
      undefined, { elseIfCount: 0, hasElse: false })]
    case 'controls_repeat_ext': return [entry('statement', '重复', undefined, { TIMES: '次数', DO: chain })]
    case 'controls_whileUntil': return [entry('statement', '循环', { MODE: 'WHILE / UNTIL' }, { BOOL: '条件值', DO: chain }, { MODE: 'WHILE' })]
    case 'mas_wf_start_run_finished': return [entry('start', '当托管运行结束', { SCRIPT: '托管 ID，留空表示任意', STATUS: 'success / error，留空表示任意', LABEL: '线程名称' })]
    case 'mas_wf_start_queue_finished': return [entry('start', '当队列结束', { QUEUE: '队列 ID，留空表示任意', LABEL: '线程名称' })]
    case 'mas_wf_start_plugin': return sources.triggers.map(trigger =>
      entry('start', trigger.name, { TRIGGER: '插件触发器 ID', LABEL: '线程名称' }, undefined, { TRIGGER: trigger.id }))
    case 'mas_wf_run_script': return [entry('statement', '运行托管', { SCRIPT: '启用的托管 ID', ACCOUNT: '该托管要求账号时必填已启用的账号 ID', RESULT: storeResult },
      { INPUT: '可选，托管支持 JSON 输入时可接入' })]
    case 'mas_wf_script_result': return [entry('value', '运行结果', { VAR: '存放结果的变量 ID',
      PART: resultParts.map(([name, code]) => `${code}（${name}）`).join(' / ') }, undefined, { VAR: 'result', PART: resultParts[0][1] })]
    case 'mas_wf_try': return [entry('statement', '尝试', { ERRVAR: '可选，填写存放错误信息的变量 ID' }, { TRY: chain, CATCH: '失败时执行的语句链' })]
    case 'mas_wf_wait_event': return [entry('statement', '等待事件', { EVENT: 'run-finished / queue-finished / scheduler-idle / plugin:<触发器 ID>',
      MINUTES: '超时分钟数，0 表示不限', ONTIMEOUT: 'continue / fail', OUTPUT: storeResult }, undefined, { EVENT: 'run-finished', MINUTES: 0, ONTIMEOUT: 'continue' })]
    case 'mas_wf_call_node': return sources.published.flatMap(node => [...node.versions].reverse().map(version => {
      const ports = node.ports?.[version]?.inputs ?? []
      const inputs = ports.length ? Object.fromEntries(ports.map((port, index) => [`IN_${index}`, `${port.label} (${port.key}, ${port.type})`])) : { INPUT: '节点输入' }
      const call = entry('statement', `调用节点 ${node.name} v${version}`, { NODE: '与 extraState 一致的节点 ID@版本', OUTPUT: storeResult },
        inputs, { NODE: `${node.id}@${version}` }, { node: node.id, version, inputs: ports })
      return { ...call, outputs: node.ports?.[version]?.outputs ?? [] }
    }))
    case 'mas_wf_node_output': {
      const keys = new Set(sources.published.flatMap(node => Object.values(node.ports ?? {}).flatMap(ports => ports.outputs.map(port => port.key))))
      return [entry('value', '读取节点输出字段', { FIELD: [...keys].join(' / ') || '尚无已声明的输出字段' }, { VALUE: '存有节点输出的变量' })]
    }
    default: throw new Error(`积木 ${type} 缺少工具箱说明`)
  }
}

function plugin(template: Template, state: PluginState, search: string): Entry {
  const fields: Hints = {}
  const inputs: Hints = {}
  const defaults: Record<string, unknown> = {}
  const add = (prefix: string, field: PluginField) => {
    const key = prefix + field.key
    fields[key] = `${field.label}（${field.options?.map(([, code]) => code).join(' / ') ?? field.kind}）`
    defaults[key] = field.options ? field.options[0]?.[1] : field.default ?? (field.kind === 'boolean' ? false : field.kind === 'number' ? 0 : '')
  }
  for (const field of state.fields) add('F_', field)
  if (state.variants) {
    // A search for a channel returns a template with the matching recipient fields, just like selecting it in the dropdown.
    const chosen = state.variants.options.find(option => option.value.toLowerCase() === search)
      ?? state.variants.options.find(option => `${option.label} ${option.value}`.toLowerCase().includes(search))
    if (chosen) {
      state.variant = chosen.value
      state.variantFields = chosen.fields
    }
    fields.VARIANT = `${state.variants.label}，须与 extraState.variant 和 variantFields 一致，可按选项名搜索模板`
    defaults.VARIANT = state.variant
    for (const field of state.variantFields ?? []) add('V_', field)
  }
  if (state.output) fields.OUTPUT = storeResult
  if (state.input) inputs.INPUT = state.input
  for (const socket of state.inputs ?? []) inputs[`IN_${socket.key}`] = socket.label
  return { type: template.type, role: 'statement', label: state.name, fields, inputs, template: { ...template, fields: defaults, extraState: state } }
}

function workflowExample() {
  return { blocks: { languageVersion: 0, blocks: [{
    type: 'mas_wf_start_manual', id: 'start', x: 36, y: 36,
    next: { block: { type: 'mas_wf_log', id: 'log', inputs: { VALUE: { block: { type: 'text', id: 'message', fields: { TEXT: '工作流示例' } } } } } },
  }] }, variables: [], masInitials: {} }
}

export function toolbox(kind: 'node' | 'workflow', search = '', sources: WorkflowSources = emptySources()) {
  const needle = search.trim().toLowerCase()
  const groups = kind === 'node' ? nodeToolbox.contents : workflowToolbox(sources).contents
  const descriptions = new Map(sources.nodes.map(node => [node.id, node.description]))
  const categories = groups.flatMap(group => {
    const contents = 'contents' in group ? group.contents : [block('mas_wf_var_set'), block('mas_wf_var_get')]
    const blocks = contents.flatMap((item: ReturnType<typeof block>) => {
      const { kind: _, ...template } = item
      if (item.extraState) return [{ ...plugin(template, item.extraState, needle), description: descriptions.get(item.extraState.node) }]
      const def = definitions.get(template.type)
      return def ? [declared(def, template)] : custom(template, sources)
    }).filter(entry => !needle || group.name.toLowerCase().includes(needle) || JSON.stringify(entry).toLowerCase().includes(needle))
    return blocks.length ? [{ name: group.name, blocks }] : []
  })
  const instructions = [
    '复制 template 后为每块积木分配唯一 id，顶层块设置 x、y。用 next.block 连接下条语句，用 inputs.<插槽>.block 连接值或语句链。',
    '值插槽的 inputChecks 和所接积木的 outputChecks 均存在时须有共同类型。后续 IF、DO 插槽沿用 IF0、DO0 的连接规则。',
    '保留 template 的 extraState 和默认 shadow，按 fields 提示填写字段。编辑已有内容时读取完整工作区并使用原 revision 保存。',
    ...(kind === 'node' ? ['预览和发布要求一条完整语句链。草稿保存时一并传入 inputs、outputs 端口列表。'] : [
      '每个开始积木对应一个线程，未连接到开始积木的语句不会执行。可在 workflows.sources 查看托管、账号、队列、触发器和节点选项。',
      '在 workspace.variables 中声明 {id,name,type}，type 可为 number、string、boolean、json。在 workspace.masInitials 中按变量 ID 填写初值。',
    ]),
  ]
  return { kind, example: kind === 'node' ? exampleState() : workflowExample(), instructions, categories }
}
