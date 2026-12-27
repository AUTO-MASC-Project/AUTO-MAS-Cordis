import { Redactor } from './field-secrets.ts'
import { publicConfig, type SchemaNode } from './schema.ts'

const limit = 600

const strings = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []

/** 配置里不下发给页面的字符串按密钥处理。没有配置声明时分不清哪些是密钥，全部打码。 */
function configSecrets(config: unknown, schema?: SchemaNode): string[] {
  const shown = new Set(schema ? strings(publicConfig(schema, config)) : [])
  return strings(config).filter(value => !shown.has(value))
}

function message(error: unknown, depth = 0): string {
  if (!(error instanceof Error)) return String(error)
  if (depth >= 3) return error.message || error.name
  const parts = error instanceof AggregateError ? error.errors.map(item => message(item, depth + 1)) : []
  const cause = error.cause === undefined ? '' : `（原因：${message(error.cause, depth + 1)}）`
  return [error.message || error.name, ...parts].join('；') + cause
}

/**
 * 插件载入或启动出错的原因，用于系统日志和插件详情。插件抛出的错误可能引用配置里的密钥或带账号的链接，
 * 给人看之前先打码。只取错误消息，不带调用栈。
 */
export function failureReason(error: unknown, config?: unknown, schema?: SchemaNode): string {
  const redactor = new Redactor()
  for (const secret of configSecrets(config, schema)) redactor.add(secret)
  const text = redactor.text(message(error))
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, '')
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/@]+@/giu, '$1******@')
    .replace(/(\b(?:bearer|basic)\s+)[^\s,;]+/giu, '$1******')
    .replace(/(\b(?:cookie|authorization|password|passwd|token|secret|cdk|api[-_ ]?key)\b["']?\s*[:=]\s*)[^\s,;&]+/giu, '$1******')
    .trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text || '未提供错误信息'
}
