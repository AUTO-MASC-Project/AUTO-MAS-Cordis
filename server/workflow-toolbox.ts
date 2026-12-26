/** What the host offers to a workflow: `workflows.sources`. */
export type Port = { key: string; type: string; label: string }
export type WorkflowSources = {
  scripts: { id: string; name: string; adapter: string; requiresAccount: boolean; accounts: { id: string; name: string }[] }[]
  published: { id: string; name: string; versions: number[]; ports?: Record<number, { inputs: Port[]; outputs: Port[] }> }[]
  nodes: { id: string; name: string; category: string; description?: string; fields?: SchemaNode; input?: { label: string }; output?: { label: string }
    inputs?: { key: string; label: string }[]; variants?: { key: string; label: string; options: { value: string; label: string; fields?: SchemaNode }[] } }[]
  triggers: { id: string; name: string; category: string; description?: string }[]
  queues: { id: string; name: string }[]
}
type SchemaNode = { type: string; meta?: Record<string, unknown>; dict?: Record<string, SchemaNode>; list?: SchemaNode[]; value?: unknown }
export type PluginField = { key: string; kind: 'string' | 'number' | 'boolean' | 'select'; label: string; default?: string | number | boolean; options?: [string, string][] }
export type PluginVariant = { value: string; label: string; fields: PluginField[] }
export type PluginState = {
  node: string; name: string; fields: PluginField[]; input?: string; output?: string
  inputs?: { key: string; label: string }[]
  /** The choice on the block, the option picked, and that option's own fields as they were when it was picked. */
  variants?: { key: string; label: string; options: PluginVariant[] }; variant?: string; variantFields?: PluginField[]
}
export type VariableType = 'number' | 'string' | 'boolean' | 'json'
export type WorkflowVariable = { id: string; name: string; type: VariableType }

export const variableTypes: { value: VariableType; label: string }[] = [
  { value: 'number', label: '数字' }, { value: 'string', label: '文本' }, { value: 'boolean', label: '布尔' }, { value: 'json', label: 'JSON' },
]
export const typeNames = variableTypes.map(type => type.value)
export const emptySources = (): WorkflowSources => ({ scripts: [], published: [], nodes: [], triggers: [], queues: [] })

export const startTypes = ['mas_wf_start_manual', 'mas_wf_start_schedule', 'mas_wf_start_http', 'mas_wf_start_run_finished', 'mas_wf_start_queue_finished',
  'mas_wf_start_idle', 'mas_wf_start_plugin']
export const colours = { start: 42, action: 207, flow: 262, time: 176, variable: 330, data: 152, plugin: 20 }

export type Options = [string, string][]
export const resultParts: Options = [['是否成功', 'success'], ['状态', 'status'], ['摘要', 'summary'], ['错误', 'error'], ['输出', 'output'], ['日志', 'logs'],
  ['字段', 'fields'], ['明细', 'sections'], ['完成情况', 'outcome'], ['运行 ID', 'runId'], ['耗时秒', 'seconds']]

export type BlockArg = { type: string; name?: string; text?: string; checked?: boolean; options?: Options; check?: string | string[]; [key: string]: unknown }
function pluginFields(schema: SchemaNode | undefined): PluginField[] {
  return Object.entries(schema?.dict ?? {}).flatMap(([key, node]): PluginField[] => {
    const label = typeof node.meta?.description === 'string' ? node.meta.description : key
    const preset = node.meta?.default as PluginField['default']
    if (node.type === 'string' || node.type === 'number' || node.type === 'boolean') return [{ key, kind: node.type, label, default: preset }]
    const choices = node.type === 'union' ? (node.list ?? []).filter(item => item.type === 'const' && ['string', 'number'].includes(typeof item.value)) : []
    if (!choices.length) return []
    return [{ key, kind: 'select', label, default: preset, options: choices.map((item): [string, string] => [
      typeof item.meta?.description === 'string' ? item.meta.description : String(item.value), String(item.value)]) }]
  })
}

const slot = (name: string) => ({ type: 'input_value', name })
const choice = (name: string, options: Options) => ({ type: 'field_dropdown', name, options })
// Lookups over JSON data. A missing key gives an empty value instead of failing the thread.
const jsonBlocks: [type: string, message: string, args: BlockArg[], tooltip: string][] = [
  ['mas_wf_json_get', '从 %1 取键 %2 没有时用 %3', [slot('VALUE'), slot('KEY'), slot('DEFAULT')], '键不存在时返回「没有时用」的值，不接则返回空。列表可以用下标（从 0 数）当键。'],
  ['mas_wf_json_test', '%1 %2 %3', [slot('VALUE'), choice('OP', [['有键', 'has'], ['包含值', 'contains']]), slot('ARG')], '「包含值」对文本判断子串，对列表和对象判断是否有相等的值。'],
  ['mas_wf_json_info', '%1 的 %2', [slot('VALUE'), choice('OP', [['键列表', 'keys'], ['值列表', 'values'], ['长度', 'length'], ['第一项', 'first'], ['最后一项', 'last']])], '读取对象或列表的概况。'],
  ['mas_wf_json_at', '列表 %1 的第 %2 项', [slot('VALUE'), slot('INDEX')], '从 1 数起，负数从末尾数。超出范围时返回空。'],
  ['mas_wf_json_find', '在列表 %1 中 %2 键 %3 等于 %4', [slot('VALUE'), choice('OP', [['找第一项', 'find'], ['筛选全部', 'filter']]), slot('KEY'), slot('EQUALS')], '在对象列表里按某个键的值查找。找不到时返回空或空列表。'],
  ['mas_wf_json_pluck', '列表 %1 每一项的键 %2', [slot('VALUE'), slot('KEY')], '取出列表里每个对象的同一个键，得到新列表。'],
  ['mas_wf_json_search', '在 %1 中深度查找键 %2', [slot('VALUE'), slot('KEY')], '不管嵌套多深，找出所有叫这个名字的键，返回它们的值的列表。'],
  ['mas_wf_json_merge', '合并 %1 和 %2', [slot('A'), slot('B')], '合并两个对象（后者覆盖同名键）或连接两个列表。'],
  ['mas_wf_json_omit', '从 %1 删除键 %2', [slot('VALUE'), slot('KEY')], '返回去掉这个键之后的对象。'],
  ['mas_wf_json_text', '%1 %2', [choice('OP', [['解析 JSON 文本', 'parse'], ['转成 JSON 文本', 'stringify']]), slot('VALUE')], '在 JSON 文本和数据之间转换。'],
  ['mas_wf_json_join', '用 %1 连接列表 %2', [slot('SEPARATOR'), slot('VALUE')], '把列表的每一项拼成一段文本。'],
]

export const pluginState = (node: WorkflowSources['nodes'][number]): PluginState => {
  const options = node.variants?.options.map(option => ({ value: option.value, label: option.label, fields: pluginFields(option.fields) }))
  return { node: node.id, name: node.name, fields: pluginFields(node.fields), input: node.input?.label, output: node.output?.label, inputs: node.inputs,
    ...(node.variants && options ? { variants: { key: node.variants.key, label: node.variants.label, options }, variant: options[0]?.value ?? '', variantFields: options[0]?.fields ?? [] } : {}) }
}

const label = { type: 'field_input', name: 'LABEL', text: '' }
const start = (type: string, message: string, args: BlockArg[], tooltip: string) => ({
  type, message0: `${message} 名称 %${args.length + 1}`, args0: [...args, label], nextStatement: null, style: 'mas_start_blocks', tooltip: `${tooltip} 开始积木只能放在一串积木的顶部，每个开始积木是一个线程。` })
const days = ['日', '一', '二', '三', '四', '五', '六']
const statement = (type: string, message: string, args: BlockArg[], colour: number, tooltip: string, extra: object = {}) => ({
  type, message0: message, args0: args, previousStatement: null, nextStatement: null, colour, tooltip, ...extra })
export const workflowBlocks = [
  start('mas_wf_start_manual', '当手动启动', [], '在工作流列表点「运行」时开始。'),
  start('mas_wf_start_schedule', `当到达时刻 %1 ${days.map((day, index) => `${day}%${index + 2}`).join(' ')}`, [
    { type: 'field_input', name: 'TIMES', text: '08:00' },
    ...days.map((_, index) => ({ type: 'field_checkbox', name: `D${index}`, checked: false })),
  ], '多个时刻用逗号分隔。不勾选星期表示每天。'),
  start('mas_wf_start_http', '当收到 HTTP 请求 %1', [{ type: 'field_input', name: 'NAME', text: 'hook' }],
    '启用后向 /api/workflows/v1/hooks/<工作流 ID>/<名称> 发送带宿主令牌的 POST，请求体可用「触发载荷」读取。'),
  start('mas_wf_start_idle', '当调度空闲', [], '所有队列和任务都结束时开始。'),
  statement('mas_wf_end', '结束工作流', [], colours.flow, '立即结束整个工作流，其余线程被停止。一个工作流最多放一个。', { nextStatement: undefined }),
  statement('mas_wf_log', '写日志 %1', [{ type: 'input_value', name: 'VALUE' }], colours.data, '写入线程日志。'),
  statement('mas_wf_fail', '主动失败 %1', [{ type: 'input_value', name: 'VALUE' }], 11, '让当前线程以这条消息失败，可被「尝试」接住。'),
  statement('mas_wf_var_set', '设置 %1 为 %2', [
    { type: 'field_variable', name: 'VAR', variable: '变量', variableTypes: typeNames, defaultType: 'json' }, { type: 'input_value', name: 'VALUE' },
  ], colours.variable, '给已声明的变量赋值，类型不符时这条语句失败。'),
  { type: 'mas_wf_var_get', message0: '%1', args0: [{ type: 'field_variable', name: 'VAR', variable: '变量', variableTypes: typeNames, defaultType: 'json' }],
    output: null, colour: colours.variable, tooltip: '读取变量当前的值。' },
  statement('mas_wf_for_each', '遍历列表 %1 每一项存入 %2 %3 执行 %4', [
    { type: 'input_value', name: 'LIST' }, { type: 'field_variable', name: 'VAR', variable: '当前项', variableTypes: typeNames, defaultType: 'json' },
    { type: 'input_dummy' }, { type: 'input_statement', name: 'DO' },
  ], colours.flow, '依次取出列表的每一项。'),
  statement('mas_wf_wait', '等待 %1 %2 %3', [
    { type: 'input_value', name: 'AMOUNT', check: 'Number' },
    { type: 'field_dropdown', name: 'UNIT', options: [['分钟', 'minutes'], ['秒', 'seconds'], ['小时', 'hours']] },
    { type: 'field_dropdown', name: 'FROM', options: [['从到达此积木起', 'arrival'], ['从本次运行开始起', 'run-start']] },
  ], colours.time, '等待可以跨越后端重启。唤醒时刻在停机期间已经过去时，按「运行设置」里的过期处理方式办。', { inputsInline: true }),
  // Saved by earlier versions. Kept so that those workspaces still open and compile.
  statement('mas_wf_wait_seconds', '等待 %1 秒 %2', [
    { type: 'input_value', name: 'SECONDS', check: 'Number' },
    { type: 'field_dropdown', name: 'FROM', options: [['从到达此积木起', 'arrival'], ['从本次运行开始起', 'run-start']] },
  ], colours.time, '等待可以跨越后端重启。', { inputsInline: true }),
  statement('mas_wf_wait_until', '等到 %1', [{ type: 'input_value', name: 'AT' }],
    colours.time, '填「时:分」表示下一次到达该时刻，也可以填 ISO 时间。', { inputsInline: true }),
  { type: 'mas_wf_now', message0: '当前时间', output: 'String', colour: colours.time, tooltip: 'ISO 格式的当前时间。' },
  { type: 'mas_wf_time_window', message0: '现在处于 %1 到 %2 之间', args0: [
    { type: 'field_input', name: 'FROM', text: '08:00' }, { type: 'field_input', name: 'TO', text: '20:00' },
  ], output: 'Boolean', colour: colours.time, tooltip: '按本机时间判断，可以跨过午夜。' },
  { type: 'mas_wf_payload', message0: '触发载荷', output: null, colour: colours.data, tooltip: '启动这个线程的事件带来的数据，例如 HTTP 请求体或刚结束的托管运行。' },
  ...jsonBlocks.map(([type, message, args, tooltip]) => ({ type, message0: message, args0: args, output: null, colour: colours.data, tooltip, inputsInline: true })),
]

export const block = (type: string, extra: { extraState?: PluginState; inputs?: Record<string, object>; fields?: Record<string, unknown> } = {}) => ({ kind: 'block' as const, type, ...extra })
const number = (value: number) => ({ shadow: { type: 'math_number', fields: { NUM: value } } })
const textShadow = (value: string) => ({ shadow: { type: 'text', fields: { TEXT: value } } })

export function workflowToolbox(sources: WorkflowSources) {
  const plugins = new Map<string, ReturnType<typeof block>[]>()
  for (const node of sources.nodes) {
    const shadows = Object.fromEntries((node.inputs ?? []).map(socket => [`IN_${socket.key}`, textShadow('')]))
    plugins.set(node.category, [...(plugins.get(node.category) ?? []), block('mas_wf_plugin', { extraState: pluginState(node), inputs: shadows })])
  }
  const category = (name: string, colour: string, contents: ReturnType<typeof block>[]) => ({ kind: 'category' as const, name, colour, contents })
  return { kind: 'categoryToolbox' as const, contents: [
    category('开始', '#a5803b', [...startTypes.filter(type => type !== 'mas_wf_start_plugin' || sources.triggers.length).map(type => block(type))]),
    category('托管与节点', '#386b91', [block('mas_wf_run_script'), block('mas_wf_script_result'), ...(sources.published.length ? [block('mas_wf_call_node'), block('mas_wf_node_output')] : [])]),
    category('流程', '#705b9c', [block('controls_if'), block('controls_repeat_ext', { inputs: { TIMES: number(3) } }), block('mas_wf_for_each'),
      block('controls_whileUntil'), block('mas_wf_try'), block('mas_wf_fail', { inputs: { VALUE: textShadow('出错了') } }), block('mas_wf_end')]),
    category('时间', '#3c8a7c', [block('mas_wf_wait', { inputs: { AMOUNT: number(5) } }), block('mas_wf_wait_until', { inputs: { AT: textShadow('08:00') } }),
      block('mas_wf_wait_event'), block('mas_wf_now'), block('mas_wf_time_window')]),
    { kind: 'category' as const, name: '变量', colour: '#a04b78', custom: 'MAS_WF_VARIABLES' },
    category('运算与文本', '#5b67a5', ['math_arithmetic', 'logic_compare', 'logic_operation', 'logic_negate', 'text_join'].map(type => block(type))),
    category('数据', '#527d70', [block('mas_wf_payload'), block('mas_wf_log', { inputs: { VALUE: textShadow('') } }),
      ...['text', 'math_number', 'logic_boolean', 'logic_null', 'mas_json', 'lists_create_with'].map(type => block(type))]),
    category('JSON', '#527d70', [
      block('mas_wf_json_get', { inputs: { KEY: textShadow('键') } }), block('mas_path'), block('mas_object'),
      block('mas_wf_json_test', { inputs: { ARG: textShadow('键') } }), block('mas_wf_json_info'),
      block('mas_wf_json_at', { inputs: { INDEX: number(1) } }),
      block('mas_wf_json_find', { inputs: { KEY: textShadow('键'), EQUALS: textShadow('') } }),
      block('mas_wf_json_pluck', { inputs: { KEY: textShadow('键') } }), block('mas_wf_json_search', { inputs: { KEY: textShadow('键') } }),
      block('mas_wf_json_merge'), block('mas_wf_json_omit', { inputs: { KEY: textShadow('键') } }),
      block('mas_wf_json_text'), block('mas_wf_json_join', { inputs: { SEPARATOR: textShadow('，') } }),
    ]),
    ...[...plugins].map(([name, contents]) => category(name, '#b0643c', contents)),
  ] }
}
