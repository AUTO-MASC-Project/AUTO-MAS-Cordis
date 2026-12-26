/** Permission levels (docs/contracts/access.md). Shared with the browser, so this module must not import node:*. */
export type AccessLevel = 1 | 2 | 3 | 4 | 5
export const accessLevels: AccessLevel[] = [1, 2, 3, 4, 5]

/** What anything without a declared level requires. */
export const defaultLevel: AccessLevel = 4
/** From this level on every hosted account is accessible and route grants no longer apply. */
export const adminLevel: AccessLevel = 4
/** The lowest level that may change settings which affect more than one account. */
export const operatorLevel: AccessLevel = 3

export type AccessPreset = { level: AccessLevel; name: string; allAccounts: boolean }
export const guestQueueRoute = 'page:queues'
const names = ['游客', '用户', '管家', '管理员', '超级管理员']
/** What each level is meant for, shown next to the level settings. */
export const levelScopes: Record<AccessLevel, string> = {
  1: '公开的只读信息', 2: '已授权游戏账号的业务内容、运行记录和立即运行', 3: '所有账号的日常运营、队列、计划和设备选择',
  4: '插件、系统设置、宿主路径和命令，管理 1 至 3 级账号', 5: '任命管理员、修改等级设置和页面等级',
}

export function isLevel(value: unknown): value is AccessLevel {
  return accessLevels.includes(value as AccessLevel)
}

export function readLevel(value: unknown): AccessLevel {
  const level = accessLevels.find(item => item === value || String(item) === value)
  if (!level) throw new Error('请选择 1 到 5 级权限')
  return level
}

export function defaultPreset(level: AccessLevel): AccessPreset {
  return { level, name: names[level - 1], allAccounts: level >= operatorLevel }
}
