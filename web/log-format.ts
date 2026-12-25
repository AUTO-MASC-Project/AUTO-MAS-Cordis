export type LogLevel = 'info' | 'warn' | 'error'
export type LogSpan = { start: number; end: number; className: string }

const timestamp = /^\s*\[?(?:\d{4}[-/]\d\d[-/]\d\d[ T]|\d\d-\d\d )?\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?/u
const bracketLevel = /\[(TRC|TRACE|DBG|DEBUG|INF|INFO|WRN|WARN|WARNING|ERR|ERROR|FTL|FATAL|CRITICAL)\]/u
const timedLevel = /(?<![\w.])(TRACE|DEBUG|INFO|SUCCESS|WARNING|WARN|ERROR|CRITICAL|FATAL)(?![\w.])/u
const leadingLevel = /^(TRACE|DEBUG|INFO|WARNING|WARN|ERROR|CRITICAL|FATAL)\b\s*[:|]/u
const exception = /^(?:Traceback \(most recent call last\)|(?:[\w.]+\.)?\w*(?:Error|Exception):)/u

function levelOf(name: string): LogLevel {
  if (/^W/u.test(name)) return 'warn'
  return /^(?:E|F|C)/u.test(name) ? 'error' : 'info'
}

/**
 * Level of every line. A line without a timestamp or level of its own (stack trace,
 * multiline JSON) belongs to the entry above it and is not counted again.
 */
export function logEntries(lines: readonly string[]) {
  const levels: LogLevel[] = []
  const counts: Record<LogLevel, number> = { info: 0, warn: 0, error: 0 }
  let level: LogLevel = 'info'
  let timed = false
  for (const line of lines) {
    const head = line.slice(0, 120)
    const time = timestamp.exec(head)?.[0]
    const name = (bracketLevel.exec(head) ?? (time === undefined ? leadingLevel.exec(head) : timedLevel.exec(head.slice(time.length, time.length + 24))))?.[1]
    const failure = time === undefined && exception.test(head)
    const continuation = time === undefined && name === undefined && levels.length > 0
      && (timed || /^\s/u.test(line) || (level === 'error' && failure))
    if (!continuation) {
      level = name ? levelOf(name) : failure ? 'error' : 'info'
      timed = time !== undefined
      counts[level]++
    }
    levels.push(level)
  }
  return { levels, counts }
}

/** End of the JSON object or array opening at `start`, or -1. Stops at the next timestamped entry. */
function closingBracket(text: string, start: number) {
  const limit = Math.min(text.length, start + 100_000)
  let depth = 0
  let quoted = false
  for (let index = start; index < limit; index++) {
    const character = text[index]
    if (quoted) {
      if (character === '\\') index++
      else if (character === '"') quoted = false
      else if (character === '\n') return -1
    } else if (character === '"') quoted = true
    else if (character === '{' || character === '[') depth++
    else if (character === '}' || character === ']') {
      if (--depth === 0) return index + 1
    } else if (character === '\n' && timestamp.test(text.slice(index + 1, index + 40))) return -1
  }
  return -1
}

function parses(source: string) {
  try {
    JSON.parse(source)
    return true
  } catch {
    return false
  }
}

function jsonSpans(text: string, spans: LogSpan[]) {
  const opening = /[{[]/gu
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    const end = closingBracket(text, match.index)
    if (end < 0) continue
    const source = text.slice(match.index, end)
    if (!source.includes('"') || !parses(source)) continue
    for (const token of source.matchAll(/("(?:\\.|[^"\\])*")(\s*:)?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/gu)) {
      const start = match.index + token.index
      const className = token[1] ? token[2] ? 'mas-log-key' : 'mas-log-string'
        : /^[tfn]/u.test(token[0]) ? 'mas-log-literal' : 'mas-log-number'
      spans.push({ start, end: start + (token[1] ?? token[0]).length, className })
    }
    opening.lastIndex = end
  }
}

const patterns: [RegExp, string][] = [
  [/https?:\/\/[^\s"'<>，。）]+/gu, 'mas-log-link'],
  [/(?<![A-Za-z])[A-Za-z]:(?:\\{1,2}|\/)(?:[^\\/:*?"<>|\n,，]+(?:\\{1,2}|\/))*[^\\/:*?"<>|\s,，]*/gu, 'mas-log-link'],
  [/失败|未确认|出错|错误|异常|Traceback|\b\w*(?:Error|Exception)\b/gu, 'mas-log-bad'],
  [/完成|成功/gu, 'mas-log-good'],
]

/** Offsets to colour in LF-terminated text. */
export function highlightLog(text: string) {
  const spans: LogSpan[] = []
  let offset = 0
  for (const line of text.split('\n')) {
    const add = (start: number, length: number, className: string) =>
      spans.push({ start: offset + start, end: offset + start + length, className })
    const time = timestamp.exec(line)?.[0]
    let cursor = 0
    if (time) {
      cursor = time.length + (line[time.length] === ']' ? 1 : 0)
      add(0, cursor, 'mas-log-time')
    }
    const head = line.slice(cursor, cursor + 80)
    const level = bracketLevel.exec(head) ?? (time ? timedLevel : leadingLevel).exec(head)
    if (level) {
      const name = level[1]
      add(cursor + level.index, level[0].length, /^[DT]/u.test(name) ? 'mas-log-debug' : `mas-log-level-${levelOf(name)}`)
      cursor += level.index + level[0].length
      const source = /^\s*(\[[^\]\n]{1,80}\])/u.exec(line.slice(cursor))
      if (source) {
        add(cursor + source[0].length - source[1].length, source[1].length, 'mas-log-source')
        cursor += source[0].length
      }
      const thread = /^\s*(<\d+>)/u.exec(line.slice(cursor))
      if (thread) add(cursor + thread[0].length - thread[1].length, thread[1].length, 'mas-log-time')
    }
    offset += line.length + 1
  }
  jsonSpans(text, spans)
  for (const [pattern, className] of patterns) {
    for (const match of text.matchAll(pattern)) spans.push({ start: match.index, end: match.index + match[0].length, className })
  }
  return spans
}

/** Indents compact JSON; anything else is shown as written. */
export function formatJson(source: string) {
  if (source.trim().includes('\n')) return source
  try {
    return JSON.stringify(JSON.parse(source), null, 2)
  } catch {
    return source
  }
}
