import { win32 } from 'node:path'

// Starward requires both GameBiz.TryParse and GameId.FromGameBiz to accept the region.
export const starwardGames = [
  { value: 'hk4e_cn', label: '原神 · 国服' },
  { value: 'hk4e_bilibili', label: '原神 · B 服' },
  { value: 'hk4e_global', label: '原神 · 国际服' },
  { value: 'hkrpg_cn', label: '崩坏：星穹铁道 · 国服' },
  { value: 'hkrpg_bilibili', label: '崩坏：星穹铁道 · B 服' },
  { value: 'hkrpg_global', label: '崩坏：星穹铁道 · 国际服' },
  { value: 'nap_cn', label: '绝区零 · 国服' },
  { value: 'nap_bilibili', label: '绝区零 · B 服' },
  { value: 'nap_global', label: '绝区零 · 国际服' },
  { value: 'bh3_cn', label: '崩坏3 · 国服' },
  { value: 'bh3_global', label: '崩坏3 · 国际服' },
]

export function starwardSettings(gameBiz: unknown, installPath: unknown) {
  const biz = typeof gameBiz === 'string' ? gameBiz.trim() : ''
  if (!starwardGames.some(game => game.value === biz)) throw new Error('请选择 Starward 支持的游戏及区服')
  if (installPath != null && typeof installPath !== 'string') throw new Error('请输入游戏安装目录')
  const directory = installPath?.trim() || undefined
  if (directory && (!win32.isAbsolute(directory) || win32.parse(directory).root.length < 3 || /[\u0000-\u001f]/u.test(directory))) {
    throw new Error('请选择 Windows 上的游戏安装目录绝对路径')
  }
  return { gameBiz: biz, installPath: directory }
}

export function starwardLaunchUri(gameBiz: unknown, installPath: unknown) {
  const settings = starwardSettings(gameBiz, installPath)
  const uri = new URL(`starward://startgame/${settings.gameBiz}`)
  if (settings.installPath) uri.searchParams.set('install_path', settings.installPath)
  return uri.href
}

const executableNames: Record<string, string> = {
  hk4e_cn: 'YuanShen.exe', hk4e_bilibili: 'YuanShen.exe', hk4e_global: 'GenshinImpact.exe',
  hkrpg_cn: 'StarRail.exe', hkrpg_bilibili: 'StarRail.exe', hkrpg_global: 'StarRail.exe',
  nap_cn: 'ZenlessZoneZero.exe', nap_bilibili: 'ZenlessZoneZero.exe', nap_global: 'ZenlessZoneZero.exe',
  bh3_cn: 'BH3.exe', bh3_global: 'BH3.exe',
}

/** The game file Starward starts: a full path with an install directory, otherwise only the file name. */
export function starwardExecutable(gameBiz: unknown, installPath: unknown) {
  const name = typeof gameBiz === 'string' ? executableNames[gameBiz] : undefined
  return name && typeof installPath === 'string' && installPath ? win32.join(installPath, name) : name
}
