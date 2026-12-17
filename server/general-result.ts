import type { Adapter, Script } from './execution.ts'
import type { RunOptions } from './run-lifecycle.ts'

export type MatchMode = 'text' | 'keywords' | 'regex'
const matchModes: MatchMode[] = ['text', 'keywords', 'regex']
const maxLine = 4000

/** Compiles a log condition. `keywords` splits on `|` and matches any, `regex` is a JavaScript expression, `text` is a fixed substring. */
export function lineMatcher(text: string, mode: MatchMode): (line: string) => boolean {
  if (mode === 'regex') {
    let expression: RegExp
    try { expression = new RegExp(text, 'u') } catch { throw new Error(`正则表达式无效：${text}`) }
    return line => expression.test(line.slice(0, maxLine))
  }
  const words = mode === 'keywords' ? text.split('|').map(word => word.trim()).filter(Boolean) : [text]
  return line => words.some(word => line.includes(word))
}

/** One regular expression per line, each a log line worth pushing to the notification channels. */
export function pushLogRules(input: Record<string, unknown>): string[] | undefined {
  const raw = typeof input.pushLog === 'string' ? input.pushLog : ''
  const patterns = raw.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
  if (patterns.length > 20) throw new Error('推送日志规则最多 20 条')
  for (const pattern of patterns) {
    if (pattern.length > 300) throw new Error('推送日志规则必须是 300 字符以内的单行文本')
    lineMatcher(pattern, 'regex')
  }
  return patterns.length ? patterns : undefined
}

export function generalResultRules(input: Record<string, unknown>) {
  const read = (key: string) => {
    const value = typeof input[key] === 'string' ? input[key].trim() : ''
    if (value.length > 300 || /[\r\n]/u.test(value)) throw new Error('日志匹配内容必须是 300 字符以内的单行文本')
    return value || undefined
  }
  const startupText = read('startupText')
  const successText = read('successText')
  const failureText = read('failureText')
  const startupTimeout = startupText ? Number(input.startupTimeout ?? 30) : undefined
  if (startupTimeout !== undefined && (!Number.isInteger(startupTimeout) || startupTimeout < 1 || startupTimeout > 300)) {
    throw new Error('启动检查时限必须介于 1 至 300 秒')
  }
  const mode = (key: string): MatchMode | undefined => {
    const value = input[key]
    if (value === undefined || value === '') return undefined
    if (!matchModes.includes(value as MatchMode)) throw new Error('日志匹配方式必须是固定文本、关键字列表或正则表达式')
    return value as MatchMode
  }
  const successMode = mode('successMode')
  const failureMode = mode('failureMode')
  if (successText) lineMatcher(successText, successMode ?? 'text')
  if (failureText) lineMatcher(failureText, failureMode ?? 'text')
  return { startupText, startupTimeout, successText, failureText, successMode, failureMode, pushLog: pushLogRules(input)?.join('\n') }
}

export async function withGeneralResult(script: Script, options: RunOptions, dispatch: Adapter): Promise<void> {
  const source = script.adapterConfig && typeof script.adapterConfig === 'object'
    ? script.adapterConfig as Record<string, unknown> : script
  const { startupText, startupTimeout, successText, failureText, successMode, failureMode, pushLog } = generalResultRules(source)
  if (!startupText && !successText && !failureText && !pushLog) return dispatch(script, options)
  const failed = failureText ? lineMatcher(failureText, failureMode ?? 'text') : undefined
  const succeeded = successText ? lineMatcher(successText, successMode ?? 'text') : undefined
  const pushed = pushLog?.split('\n').map(pattern => lineMatcher(pattern, 'regex'))
  const monitor = new AbortController()
  let ready = false
  let success = false
  let deadline: ReturnType<typeof setTimeout> | undefined
  const markReady = () => {
    if (ready || monitor.signal.aborted) return
    ready = true
    clearTimeout(deadline)
    options.started?.()
  }
  try {
    await dispatch(script, {
      ...options,
      signal: AbortSignal.any([options.signal, monitor.signal]),
      started: () => {
        if (!startupText) return markReady()
        if (ready || deadline) return
        deadline = setTimeout(() => monitor.abort(new Error('启动检查超时：未检测到配置的日志文本')), startupTimeout! * 1000)
        deadline.unref()
      },
      log(line) {
        options.log(line)
        if (failed?.(line)) monitor.abort(new Error('匹配到配置的失败日志'))
        if (succeeded?.(line)) success = true
        // Each distinct line is announced once (the line is the instance). The host caps how many notices one run may send.
        if (pushed?.some(match => match(line)) && line.trim()) options.notice?.({ key: 'push', instance: line.trim().slice(0, 100), title: script.name, body: line.slice(0, 1000) })
        if (startupText && line.includes(startupText)) markReady()
      },
    })
    options.signal.throwIfAborted()
    monitor.signal.throwIfAborted()
    if (startupText && !ready) throw new Error('脚本已退出，但未检测到配置的启动日志')
    if (successText && !success) throw new Error('脚本已退出，但未检测到配置的成功日志')
  } finally { clearTimeout(deadline) }
}
