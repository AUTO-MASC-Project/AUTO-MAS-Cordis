import type { PluginSummary } from '../api'
import { shortBuiltinPackageName } from '../../server/builtin-sources'

export const packageName = (plugin: PluginSummary) => plugin.packageName || plugin.id
export const pluginTitle = (plugin: PluginSummary) => plugin.label || plugin.name || shortBuiltinPackageName(packageName(plugin))
export const statusLabel = (plugin: PluginSummary) => plugin.status || (plugin.enabled ? '已启用' : '已停用')

export function statusTone(plugin: PluginSummary) {
  const status = statusLabel(plugin)
  if (/失败|错误|不可读|fail|error/i.test(status)) return 'error'
  if (/等待|启动中|wait|pending|starting/i.test(status)) return 'pending'
  return plugin.enabled ? 'active' : 'disabled'
}
