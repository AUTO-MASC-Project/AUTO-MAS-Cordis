import { Redactor } from './field-secrets.ts'
import { errorText } from './logging.ts'
import { publicConfig, type SchemaNode } from './schema.ts'

const strings = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []

/** 配置里不下发给页面的字符串按密钥处理。没有配置声明时分不清哪些是密钥，全部打码。 */
function configSecrets(config: unknown, schema?: SchemaNode): string[] {
  const shown = new Set(schema ? strings(publicConfig(schema, config)) : [])
  return strings(config).filter(value => !shown.has(value))
}

/**
 * 插件载入或启动出错的原因，用于系统日志和插件详情。插件抛出的错误可能引用配置里的密钥或带账号的链接，
 * 给人看之前先打码。只取错误消息，不带调用栈。
 */
export function failureReason(error: unknown, config?: unknown, schema?: SchemaNode): string {
  const redactor = new Redactor()
  for (const secret of configSecrets(config, schema)) redactor.add(secret)
  return errorText(error, text => redactor.text(text))
}
