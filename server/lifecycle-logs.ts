import { isIP } from 'node:net'
import { ConsoleExporter } from '@cordisjs/logger-console'
import type { Message } from 'cordis'
import { maskText, safeArguments } from './logging.ts'

export const webUiListeningFormat = 'MASuzuran WebUI: http://%s:%d'

export const hmrLogMessages = {
  watching: 'Watching plugin modules and package files.',
  deferred: 'Reload deferred while tasks are active or a plugin is being changed.',
  aborted: 'A changed module could not be imported. Its previous version remains active.',
  skipped: 'Some module changes require a backend restart.',
  reconciled: 'Reconciled %d component fiber(s).',
  failed: 'Reconciliation did not finish. Check the changed modules and try again.',
  watcherError: 'A plugin directory watcher stopped. Restart the backend to resume watching it.',
} as const

const reserved = new Set(['loader', 'hmr'])
const hmrInfoMessages = new Set<string>([hmrLogMessages.watching, hmrLogMessages.deferred])
const hmrWarningMessages = new Set<string>([hmrLogMessages.aborted, hmrLogMessages.skipped, hmrLogMessages.failed, hmrLogMessages.watcherError])

function isAddress(host: unknown): boolean {
  return typeof host === 'string' && (isIP(host) === 4 ||
    (host.startsWith('[') && host.endsWith(']') && isIP(host.slice(1, -1)) === 6))
}

/** Loader、HMR 的消息可能引用配置，只放行已知的格式；WebUI 地址要核对内容。其余来源原样返回。 */
export function lifecycleMessage(message: Message): Message | undefined {
  const [format, first, second] = message.args
  if (message.name === 'loader' && message.type === 'info' && format === '%s component %C' &&
    ['apply', 'reload', 'unload'].includes(first) && typeof second === 'string') {
    return { ...message, args: [format, first, second.replace(/[\u0000-\u001f\u007f-\u009f]/gu, '?')] }
  }
  if (message.name === 'hmr') {
    if (message.type === 'info' && format === hmrLogMessages.reconciled &&
      message.args.length === 2 && Number.isSafeInteger(first) && first > 0) return message
    if (message.args.length === 1 && typeof format === 'string' &&
      (message.type === 'info' && hmrInfoMessages.has(format) || message.type === 'warn' && hmrWarningMessages.has(format))) return message
  }
  if (message.name === 'webui' && format === webUiListeningFormat) {
    return message.type === 'info' && message.args.length === 3 && isAddress(first) && Number.isInteger(second) && second > 0 && second <= 65535 ? message : undefined
  }
  return reserved.has(message.name) ? undefined : message
}

/** 终端输出。全部来源都显示，等级由 `levels` 控制，内容与系统日志页面用同一套脱敏。 */
export class LoaderConsoleExporter extends ConsoleExporter {
  override export(message: Message) {
    const entry = lifecycleMessage(message)
    if (!entry) return
    try { super.export(entry) } catch { /* 格式有误的日志不能打断写日志的插件 */ }
  }

  override render(message: Message) {
    return maskText(super.render({ ...message, args: safeArguments(message.args, { colors: !!this.colors, stack: (this.levels?.default ?? 2) >= 3 }) }))
  }
}
