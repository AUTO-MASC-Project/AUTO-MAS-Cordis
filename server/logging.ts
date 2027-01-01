import { stripVTControlCharacters } from 'node:util'

/** 日志等级、脱敏和运行日志的共用实现，规则见 docs/contracts/logging.md。 */

export const logLevels = ['error', 'warn', 'info', 'debug'] as const
export type LogLevel = typeof logLevels[number]

/** 命令行的 `--log-level <等级>`，没写时返回 undefined。 */
export function logLevelArgument(args: readonly string[]): LogLevel | undefined {
  const index = args.findIndex(arg => arg === '--log-level' || arg.startsWith('--log-level='))
  if (index < 0) return undefined
  const value = args[index].includes('=') ? args[index].slice(args[index].indexOf('=') + 1) : args[index + 1]
  const level = logLevels.find(item => item === value)
  if (!level) throw new Error(`--log-level 只支持 ${logLevels.join('、')}`)
  return level
}

/** Cordis 的 `ctx.logger(name)` 符合这个形状。第一个参数是格式串。 */
export type SystemLogger = Record<LogLevel, (format: string, ...args: unknown[]) => void>

/** 带等级的运行日志。参数是完整的一句话，不是格式串，`%` 原样保留。 */
export type RunLogger = Record<LogLevel, (message: string) => void>

const marks: Record<LogLevel, string> = { debug: '[DBG]', info: '[INF]', warn: '[WRN]', error: '[ERR]' }

/** `line` 收到带等级标记的整行，写进运行历史；`system` 是系统日志，`label` 加在系统日志的句首。 */
export function createRunLogger({ line, system, label }: { line?: (text: string) => void; system?: SystemLogger; label?: string }): RunLogger {
  const write = (level: LogLevel) => (message: string) => {
    line?.(`${marks[level]} ${message}`)
    system?.[level]('%s', label ? `[${label}] ${message}` : message)
  }
  return { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') }
}

/** 每条消息先经过 `change` 再写给 `target`。 */
export function mapRunLogger(target: RunLogger, change: (message: string) => string): RunLogger {
  const write = (level: LogLevel) => (message: string) => target[level](change(message))
  return { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') }
}

/** 取运行选项里的日志。只有 `log` 的调用方（维护动作、单独测试）得到只写那一处的日志。 */
export function runLogger(options: { log?: (line: string) => void; logger?: RunLogger }): RunLogger {
  return options.logger ?? createRunLogger({ line: options.log })
}

// SDK 打包后各有一份模块，已知密钥放在进程共用的位置，终端和日志页面才能用同一份。
const secretsKey = Symbol.for('auto-mas.log-secrets')
const secrets = ((globalThis as Record<symbol, unknown>)[secretsKey] ??= new Set<string>()) as Set<string>

/** 登记已知的密钥，之后所有系统日志都遮掉它们。太短的值会误伤普通文字，不登记。 */
export function protectSecrets(values: Iterable<string>) {
  for (const value of values) if (value.length >= 4) secrets.add(value)
}

function hideSecrets(text: string, mark: string) {
  let output = text
  for (const value of [...secrets].sort((a, b) => b.length - a.length)) output = output.replaceAll(value, () => mark)
  return output
}

const limit = 600
// 拼接错误链时在分隔符前留一个记号：按名字打码时值到记号为止，免得把后面的原因一起吃掉。
const seam = '\uE000'

function message(error: unknown, depth = 0): string {
  const own = (text: string) => text.replaceAll(seam, '')
  if (!(error instanceof Error)) return own(String(error))
  if (depth >= 3) return own(error.message || error.name)
  const parts = error instanceof AggregateError ? error.errors.map(item => message(item, depth + 1)) : []
  const cause = error.cause === undefined ? '' : `${seam}（原因：${message(error.cause, depth + 1)}${seam}）`
  return [own(error.message || error.name), ...parts].join(`${seam}；`) + cause
}

/** 错误的原因，用于日志和提示：带上错误链，打码，不带调用栈。`mask` 先遮掉调用方已知的密钥。 */
export function errorText(error: unknown, mask: (text: string) => string = text => text): string {
  const text = hideSecrets(mask(message(error)), '******')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, '')
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/@]+@/giu, '$1******@')
    .replace(/(\b(?:bearer|basic)\s+)[^\s,;][^\s,;\uE000]*/giu, '$1******')
    .replace(/(\b(?:cookie|authorization|password|passwd|token|secret|cdk|api[-_ ]?key)\b["']?\s*[:=]\s*)[^\s,;&][^\s,;&\uE000]*/giu, '$1******')
    // 输出日志时会再按名字打一次码，补一个空格，后面的原因才不会被它吃掉。
    .replaceAll(`******${seam}`, '****** ')
    .replaceAll(seam, '')
    .trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text || '未提供错误信息'
}

/** 输出前的最后一道打码：遮掉登记过的密钥，再按名字遮掉凭据。终端和系统日志页面都经过它。 */
export function maskText(text: string) {
  return hideSecrets(text, '[已隐藏]')
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/@]+@/giu, '$1[已隐藏]@')
    .replace(/(\b(?:cookie|set-cookie|authorization)\b["']?\s*[:=]\s*)[^\r\n]+/giu, '$1[已隐藏]')
    .replace(/(\b(?:bearer|basic)\s+)[^\s,;]+/giu, '$1[已隐藏]')
    .replace(/(\b(?:password|passwd|token|secret|cdk|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;&]+)/giu, '$1[已隐藏]')
}

const sgr = /((?:\u001b\[|\u009b)[0-9;:]*m)/gu
const clean = (value: string) => stripVTControlCharacters(value.replace(sgr, ''))
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '')

/** 去掉控制字符，防止日志内容操纵终端或页面。`colors` 保留颜色。 */
export function cleanText(value: string, colors = false) {
  return colors ? value.split(sgr).map((part, index) => index % 2 === 0 ? clean(part) : part.replace('\u009b', '\u001b[')).join('') : clean(value)
}

/**
 * 日志参数变成可以安全显示的值：错误只留原因，对象可能带配置和凭据，不展开。
 * 第一个参数是错误时补上格式串，原因里的 `%` 才不会被当成占位符。`stack` 附上调用位置，不含错误消息原文。
 */
export function safeArguments(args: readonly unknown[], { colors = false, maxLength = 3000, stack = false } = {}): unknown[] {
  const safe = args.slice(0, 24).map(arg => {
    if (typeof arg === 'string') return cleanText(arg.slice(0, maxLength), colors)
    if (arg === null || ['undefined', 'number', 'boolean', 'bigint'].includes(typeof arg)) return arg
    if (!(arg instanceof Error)) return '[结构化参数已省略]'
    const frames = stack ? (arg.stack ?? '').split('\n').filter(line => /^\s+at /u.test(line)) : []
    return [errorText(arg), ...frames.map(line => cleanText(line))].join('\n')
  })
  return args[0] instanceof Error ? ['%s', ...safe] : safe
}
