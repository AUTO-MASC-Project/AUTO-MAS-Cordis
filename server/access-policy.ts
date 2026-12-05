export type AccessLevel = 1 | 2 | 3 | 4 | 5
export const accessLevels: AccessLevel[] = [1, 2, 3, 4, 5]

export const capabilityLabels = {
  'queue.observe': '查看队列状态',
  'accounts.read': '查看托管账号',
  'accounts.edit': '修改账号业务参数',
  'accounts.run': '立即运行账号',
  'history.read': '查看运行记录',
  'workspace.manage': '管理工作区',
  'system.manage': '管理系统配置',
  'access.manage': '管理登录账号与权限',
}
export type AccessCapability = keyof typeof capabilityLabels
export type AccessPreset = { level: AccessLevel; name: string; capabilities: AccessCapability[]; allAccounts: boolean }
export const capabilities = Object.keys(capabilityLabels) as AccessCapability[]
export const guestQueueRoute = 'page:queues'
const names = ['游客', '用户', '管家', '管理员', '超级管理员']

export function readLevel(value: unknown): AccessLevel {
  const level = accessLevels.find(item => item === value || String(item) === value)
  if (!level) throw new Error('请选择 1 到 5 级权限')
  return level
}

export function readCapabilities(value: unknown): AccessCapability[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && Object.hasOwn(capabilityLabels, item))) {
    throw new Error('请选择有效的权限')
  }
  return [...new Set<AccessCapability>(value)]
}

export function defaultPreset(level: AccessLevel): AccessPreset {
  const user: AccessCapability[] = ['accounts.read', 'accounts.edit', 'accounts.run', 'history.read']
  const selected: AccessCapability[] = level === 1 ? ['queue.observe'] : level === 2 ? user :
    level === 3 ? [...user, 'workspace.manage', 'queue.observe'] : [...capabilities]
  return { level, name: names[level - 1], capabilities: selected, allAccounts: level >= 3 }
}
