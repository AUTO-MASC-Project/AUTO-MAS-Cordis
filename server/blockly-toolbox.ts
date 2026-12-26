/** Declarative blocks, toolbox and example shared by the canvas and the toolbox query. */
export const nodeBlocks = [
  { type: 'mas_input', message0: '节点输入', output: null, colour: 207, tooltip: '读取调用本节点时传入的 JSON 值。' },
  { type: 'mas_path', message0: '读取 %1 路径 %2', args0: [
    { type: 'input_value', name: 'VALUE' }, { type: 'field_input', name: 'PATH', text: 'value' },
  ], inputsInline: true, output: null, colour: 207, tooltip: '用点分隔键名。未连接输入值时，从节点输入读取。' },
  { type: 'mas_json', message0: 'JSON %1', args0: [
    { type: 'field_input', name: 'JSON', text: '{}' },
  ], output: null, colour: 207, tooltip: '将填写的 JSON 解析为值。' },
  { type: 'mas_object', message0: '对象 %1 添加键 %2 值 %3', args0: [
    { type: 'input_value', name: 'BASE' }, { type: 'field_input', name: 'KEY', text: 'result' },
    { type: 'input_value', name: 'VALUE' },
  ], inputsInline: true, output: null, colour: 207, tooltip: '在对象中添加一个键值。未连接对象时从空对象开始。' },
  { type: 'mas_log', message0: '输出日志 %1', args0: [{ type: 'input_value', name: 'VALUE' }],
    previousStatement: null, nextStatement: null, colour: 152 },
  { type: 'mas_return', message0: '返回结果 %1', args0: [{ type: 'input_value', name: 'VALUE' }],
    previousStatement: null, colour: 152 },
  { type: 'mas_fail', message0: '以错误结束 %1', args0: [{ type: 'input_value', name: 'VALUE' }],
    previousStatement: null, colour: 11 },
]

const blockItems = (types: string[]) => types.map(type => ({ kind: 'block' as const, type }))
export const nodeToolbox = {
  kind: 'categoryToolbox' as const,
  contents: [
    { kind: 'category' as const, name: '节点输入与输出', colour: '#386b91',
      contents: blockItems(['mas_input', 'mas_path', 'mas_object', 'mas_log', 'mas_return', 'mas_fail']) },
    { kind: 'category' as const, name: '数据', colour: '#527d70',
      contents: blockItems(['text', 'math_number', 'logic_boolean', 'logic_null', 'mas_json', 'lists_create_with']) },
    { kind: 'category' as const, name: '运算与分支', colour: '#705b9c',
      contents: blockItems(['math_arithmetic', 'logic_compare', 'controls_if']) },
  ],
}

export function exampleState() {
  return { blocks: { languageVersion: 0, blocks: [{
    type: 'mas_log', x: 28, y: 32,
    inputs: { VALUE: { block: { type: 'text', fields: { TEXT: 'Blockly 示例开始执行' } } } },
    next: { block: { type: 'mas_return', inputs: { VALUE: { block: { type: 'mas_input' } } } } },
  }] } }
}
