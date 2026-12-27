/** The revision of the node program model. A published version carries the one it was compiled with. */
export const blocklyCompilerRevision = 1

type ObjectValue = Record<string, unknown>
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type Value = { kind: 'literal'; value: Json } | { kind: 'input' }
  | { kind: 'path'; base: Value; path: string[] }
  | { kind: 'object'; base: Value; key: string; value: Value }
  | { kind: 'array'; items: Value[] }
  | { kind: 'math' | 'compare'; op: string; left: Value; right: Value }
type Statement = { kind: 'log' | 'return' | 'fail'; value: Value }
  | { kind: 'if'; branches: { condition: Value; body: Statement[] }[]; otherwise: Statement[] }
export type BlocklyProgram = Statement[]

const arithmetic = new Set(['ADD', 'MINUS', 'MULTIPLY', 'DIVIDE', 'POWER'])
const comparisons = new Set(['EQ', 'NEQ', 'LT', 'LTE', 'GT', 'GTE'])
const reservedKeys = new Set(['__proto__', 'prototype', 'constructor'])
const maxWorkspaceBytes = 256 * 1024
const maxDepth = 40
const maxBlocks = 300
const maxLogLength = 16_000
const nullValue = (): Value => ({ kind: 'literal', value: null })

function invalid(message: string): never { throw new Error(message) }

function record(value: unknown): ObjectValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {}
}

export function copyBlocklyWorkspace(value: unknown): ObjectValue {
  try {
    if (record(value) !== value) throw new Error()
    const encoded = JSON.stringify(value)
    if (Buffer.byteLength(encoded) > maxWorkspaceBytes) throw new Error()
    return JSON.parse(encoded)
  } catch { return invalid('Blockly 工作区必须是 256 KiB 以内的 JSON 对象') }
}

function visitBudget() {
  let count = 0
  return (depth: number) => {
    if (depth > maxDepth || ++count > maxBlocks) invalid('积木过多或嵌套过深')
  }
}

function safeKey(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value.length > 128 || /[\x00-\x1f\x7f]/u.test(value) || reservedKeys.has(value)) {
    return invalid(`${label}无效`)
  }
  return value
}

function pathParts(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 24) return invalid('数据路径无效')
  return value.map(part => safeKey(part, '数据路径'))
}

function jsonValue(value: unknown, depth = 0): Json {
  if (depth > maxDepth) return invalid('JSON 值嵌套过深')
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (Array.isArray(value)) return value.map(item => jsonValue(item, depth + 1))
  if (record(value) === value) return Object.fromEntries(Object.entries(value as ObjectValue).map(([key, item]) => [key, jsonValue(item, depth + 1)]))
  return invalid('积木值必须是有效 JSON')
}

function operator(value: unknown, allowed: Set<string>, label: string) {
  if (typeof value !== 'string' || !allowed.has(value)) return invalid(`${label}无效`)
  return value
}

export function compileBlocklyWorkspace(raw: unknown): BlocklyProgram {
  const workspace = copyBlocklyWorkspace(raw)
  const blocks = record(workspace.blocks)
  if (blocks.languageVersion !== 0 || !Array.isArray(blocks.blocks) || blocks.blocks.length !== 1) {
    return invalid('请连接一条完整的语句积木链')
  }
  const check = visitBudget()

  function argument(block: ObjectValue, name: string) {
    const source = record(record(block.inputs)[name])
    return source.block ?? source.shadow
  }

  function value(source: unknown, depth: number): Value {
    if (source === undefined) return invalid('请连接积木所需的输入')
    check(depth)
    const block = record(source)
    const fields = record(block.fields)
    const read = (name: string) => value(argument(block, name), depth + 1)
    switch (block.type) {
      case 'mas_input': return { kind: 'input' }
      case 'text':
        if (typeof fields.TEXT !== 'string') return invalid('文本积木内容无效')
        return { kind: 'literal', value: fields.TEXT }
      case 'math_number':
        if (typeof fields.NUM !== 'number' || !Number.isFinite(fields.NUM)) return invalid('数字积木内容无效')
        return { kind: 'literal', value: fields.NUM }
      case 'logic_boolean':
        if (fields.BOOL !== 'TRUE' && fields.BOOL !== 'FALSE') return invalid('布尔积木内容无效')
        return { kind: 'literal', value: fields.BOOL === 'TRUE' }
      case 'logic_null': return nullValue()
      case 'mas_json': {
        if (typeof fields.JSON !== 'string') return invalid('请输入 JSON 值')
        try { return { kind: 'literal', value: jsonValue(JSON.parse(fields.JSON)) } }
        catch { return invalid('JSON 积木内容无效') }
      }
      case 'mas_path': {
        const base = argument(block, 'VALUE')
        const path = pathParts(typeof fields.PATH === 'string' ? fields.PATH.split('.') : undefined)
        return { kind: 'path', base: base === undefined ? { kind: 'input' } : value(base, depth + 1), path }
      }
      case 'mas_object': {
        const base = argument(block, 'BASE')
        return { kind: 'object', base: base === undefined ? { kind: 'literal', value: {} } : value(base, depth + 1),
          key: safeKey(fields.KEY, '对象字段名称'), value: read('VALUE') }
      }
      case 'lists_create_with': {
        const state = record(block.extraState)
        const count = state.itemCount ?? Object.keys(record(block.inputs)).length
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > maxBlocks) return invalid('列表积木大小无效')
        return { kind: 'array', items: Array.from({ length: count }, (_, index) => {
          const item = argument(block, `ADD${index}`)
          return item === undefined ? nullValue() : value(item, depth + 1)
        }) }
      }
      case 'math_arithmetic': return { kind: 'math', op: operator(fields.OP, arithmetic, '运算符'), left: read('A'), right: read('B') }
      case 'logic_compare': return { kind: 'compare', op: operator(fields.OP, comparisons, '比较符'), left: read('A'), right: read('B') }
      default: return invalid('遇到不支持的值积木')
    }
  }

  function chain(source: unknown, depth: number): BlocklyProgram {
    const statements: BlocklyProgram = []
    for (let current = source; current !== undefined;) {
      check(depth)
      const block = record(current)
      switch (block.type) {
        case 'mas_log': statements.push({ kind: 'log', value: value(argument(block, 'VALUE'), depth + 1) }); break
        case 'mas_return': statements.push({ kind: 'return', value: value(argument(block, 'VALUE'), depth + 1) }); break
        case 'mas_fail': statements.push({ kind: 'fail', value: value(argument(block, 'VALUE'), depth + 1) }); break
        case 'controls_if': {
          const extra = record(block.extraState)
          const elseIf = extra.elseIfCount ?? 0
          if (typeof elseIf !== 'number' || !Number.isSafeInteger(elseIf) || elseIf < 0 || elseIf > 32) return invalid('条件积木分支数无效')
          const branches = Array.from({ length: elseIf + 1 }, (_, index) => ({
            condition: value(argument(block, `IF${index}`), depth + 1), body: chain(argument(block, `DO${index}`), depth + 1),
          }))
          statements.push({ kind: 'if', branches, otherwise: chain(argument(block, 'ELSE'), depth + 1) })
          break
        }
        default: return invalid('遇到不支持的语句积木')
      }
      current = record(block.next).block
    }
    return statements
  }

  return chain(blocks.blocks[0], 0)
}

export function validateBlocklyProgram(raw: unknown): BlocklyProgram {
  const check = visitBudget()
  function value(source: unknown, depth: number): Value {
    check(depth)
    const node = record(source)
    const read = (key: string) => value(node[key], depth + 1)
    switch (node.kind) {
      case 'literal': return { kind: 'literal', value: jsonValue(node.value) }
      case 'input': return { kind: 'input' }
      case 'path': return { kind: 'path', base: read('base'), path: pathParts(node.path) }
      case 'object': return { kind: 'object', base: read('base'), key: safeKey(node.key, '对象字段名称'), value: read('value') }
      case 'array': return { kind: 'array', items: Array.isArray(node.items) ? node.items.map(item => value(item, depth + 1)) : invalid('节点列表无效') }
      case 'math': return { kind: 'math', op: operator(node.op, arithmetic, '运算符'), left: read('left'), right: read('right') }
      case 'compare': return { kind: 'compare', op: operator(node.op, comparisons, '比较符'), left: read('left'), right: read('right') }
      default: return invalid('节点包含不支持的值')
    }
  }
  function statements(source: unknown, depth: number): BlocklyProgram {
    if (!Array.isArray(source)) return invalid('节点的语句列表无效')
    return source.map(statement => {
      check(depth)
      const node = record(statement)
      if (node.kind === 'log' || node.kind === 'return' || node.kind === 'fail') return { kind: node.kind, value: value(node.value, depth + 1) }
      if (node.kind === 'if' && Array.isArray(node.branches) && node.branches.length > 0 && node.branches.length <= 33) {
        return { kind: 'if', branches: node.branches.map(source => {
          const branch = record(source)
          return { condition: value(branch.condition, depth + 1), body: statements(branch.body, depth + 1) }
        }), otherwise: statements(node.otherwise, depth + 1) }
      }
      return invalid('节点包含不支持的语句')
    })
  }
  const program = statements(raw, 0)
  if (!program.length || Buffer.byteLength(JSON.stringify(program)) > maxWorkspaceBytes) return invalid('节点程序为空或超出大小限制')
  return program
}

export type BlocklyRun = { output: Json | undefined; logs: string[] }

function text(value: unknown) { return typeof value === 'string' ? value : JSON.stringify(value) ?? 'null' }

/**
 * Runs a validated node program. A program has no loops and at most `maxBlocks` nodes, so a call is bounded by
 * construction. `log` receives each line as it is written, so a failing call still shows what led up to it.
 */
export function runBlocklyProgram(program: BlocklyProgram, input: unknown, log: (line: string) => void): Json | undefined {
  function value(node: Value): Json {
    switch (node.kind) {
      case 'input': return input as Json
      case 'literal': return node.value && typeof node.value === 'object' ? structuredClone(node.value) : node.value
      case 'path': {
        let current: unknown = value(node.base)
        for (const key of node.path) {
          if (!current || typeof current !== 'object' || !Object.hasOwn(current, key)) return null
          current = (current as ObjectValue)[key]
        }
        return current as Json
      }
      case 'object': {
        const base = value(node.base)
        if (!base || typeof base !== 'object' || Array.isArray(base)) throw new Error('对象积木需要 JSON 对象')
        return { ...base, [node.key]: value(node.value) }
      }
      case 'array': return node.items.map(value)
      case 'math': {
        const left = value(node.left), right = value(node.right)
        if (typeof left !== 'number' || typeof right !== 'number' || !Number.isFinite(left) || !Number.isFinite(right)) throw new Error('算术积木需要数字')
        const result = node.op === 'ADD' ? left + right : node.op === 'MINUS' ? left - right
          : node.op === 'MULTIPLY' ? left * right : node.op === 'DIVIDE' ? left / right : left ** right
        if (!Number.isFinite(result)) throw new Error('算术结果无效')
        return result
      }
      case 'compare': {
        const left = value(node.left), right = value(node.right)
        if (node.op === 'EQ') return left === right
        if (node.op === 'NEQ') return left !== right
        if (typeof left !== typeof right || (typeof left !== 'number' && typeof left !== 'string')) throw new Error('比较积木需要同类型的数字或文本')
        return node.op === 'LT' ? left < right! : node.op === 'LTE' ? left <= right! : node.op === 'GT' ? left > right! : left >= right!
      }
    }
  }
  // `done` tells a returned null from running off the end of a branch.
  function statements(nodes: BlocklyProgram): { done: boolean; output?: Json } {
    for (const node of nodes) {
      if (node.kind === 'if') {
        const branch = node.branches.find(item => {
          const condition = value(item.condition)
          if (typeof condition !== 'boolean') throw new Error('条件积木需要布尔值')
          return condition
        })
        const result = statements(branch ? branch.body : node.otherwise)
        if (result.done) return result
      } else if (node.kind === 'log') log(text(value(node.value)).slice(0, maxLogLength))
      else if (node.kind === 'return') return { done: true, output: value(node.value) }
      else throw new Error(text(value(node.value)))
    }
    return { done: false }
  }
  return statements(program).output
}
