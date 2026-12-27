import type { GameProfile } from './games.ts'

/** Which game, and which server of it when known (docs/contracts/targets.md §2.11). */
export type GameIdentity = { game: string; server?: string }
/** Facts about a game itself. Which adapters run it is the adapters' own declaration (`AdapterTargets.games`). */
export type GameDefinition = {
  id: string; name: string
  servers?: readonly { id: string; name: string; packages?: readonly string[] }[]
  /** Desktop file names that identify this game alone. Leave out generic ones such as `Client-Win64-Shipping.exe`. */
  executables?: readonly string[]
}

const cn = '国服', bilibili = 'B 服', global = '国际服'

/** Built-in catalogue. Plugins add games it does not know with `GameRegistry.registerGame`. */
export const gameCatalog: readonly GameDefinition[] = [
  { id: 'genshin', name: '原神', executables: ['YuanShen.exe', 'GenshinImpact.exe'], servers: [
    { id: 'cn', name: cn }, { id: 'bilibili', name: bilibili }, { id: 'global', name: global }] },
  { id: 'starrail', name: '崩坏：星穹铁道', executables: ['StarRail.exe'], servers: [
    { id: 'cn', name: cn, packages: ['com.miHoYo.hkrpg'] }, { id: 'bilibili', name: bilibili, packages: ['com.miHoYo.hkrpg.bilibili'] },
    { id: 'global', name: global, packages: ['com.HoYoverse.hkrpgoversea', 'com.HoYoverse.hkrpgvn'] }] },
  { id: 'zenless', name: '绝区零', executables: ['ZenlessZoneZero.exe'], servers: [
    { id: 'cn', name: cn }, { id: 'bilibili', name: bilibili }, { id: 'global', name: global }] },
  { id: 'honkai3', name: '崩坏3', executables: ['BH3.exe'], servers: [{ id: 'cn', name: cn }, { id: 'global', name: global }] },
  { id: 'wuthering-waves', name: '鸣潮', servers: [{ id: 'cn', name: cn }, { id: 'global', name: global }] },
  { id: 'neverness-to-everness', name: '异环', executables: ['HTGame.exe'], servers: [
    { id: 'cn', name: cn }, { id: 'global', name: global }, { id: 'tw', name: '台服' }] },
  { id: 'infinity-nikki', name: '无限暖暖', executables: ['X6Game-Win64-Shipping.exe'], servers: [{ id: 'cn', name: cn }, { id: 'global', name: global }] },
  { id: 'endfield', name: '明日方舟：终末地', executables: ['Endfield.exe'], servers: [
    { id: 'cn', name: cn, packages: ['com.hypergryph.endfield'] }, { id: 'bilibili', name: bilibili, packages: ['com.hypergryph.endfield.bilibili'] },
    { id: 'global', name: global, packages: ['com.gryphline.endfield.gp', 'com.gryphline.endfield.gp.vn'] }] },
  { id: 'arknights', name: '明日方舟', servers: [
    { id: 'cn', name: cn, packages: ['com.hypergryph.arknights'] }, { id: 'bilibili', name: bilibili, packages: ['com.hypergryph.arknights.bilibili'] },
    { id: 'global', name: global, packages: ['com.YoStarEN.Arknights'] }, { id: 'jp', name: '日服', packages: ['com.YoStarJP.Arknights'] },
    { id: 'kr', name: '韩服', packages: ['com.YoStarKR.Arknights'] }, { id: 'tw', name: '繁中服', packages: ['tw.txwy.and.arknights'] }] },
  { id: 'blue-archive', name: '蔚蓝档案', servers: [
    { id: 'cn', name: cn, packages: ['com.RoamingStar.BlueArchive'] }, { id: 'bilibili', name: bilibili, packages: ['com.RoamingStar.BlueArchive.bilibili'] },
    { id: 'jp', name: '日服', packages: ['com.YostarJP.BlueArchive'] }, { id: 'global', name: global, packages: ['com.nexon.bluearchive'] }] },
  { id: 'reverse-1999', name: '重返未来：1999', servers: [{ id: 'cn', name: cn }, { id: 'global', name: global }] },
  { id: 'stella-sora', name: '星塔旅人', servers: [{ id: 'cn', name: cn }, { id: 'global', name: global }] },
]

const starwardGames: Record<string, string> = { hk4e: 'genshin', hkrpg: 'starrail', nap: 'zenless', bh3: 'honkai3' }
const cloudGames: Record<string, string> = { 'cloud-genshin': 'genshin', 'cloud-starrail': 'starrail', 'cloud-zzz': 'zenless' }

const identifier = /^[a-z0-9][a-z0-9-]{0,63}(?::[a-z0-9][a-z0-9-]{0,63})?$/u

export function parseIdentity(value: unknown): GameIdentity | undefined {
  if (typeof value !== 'string' || !identifier.test(value)) return undefined
  const [game, server] = value.split(':')
  return { game, ...server ? { server } : {} }
}

export function identityLabel(identity: GameIdentity, games: readonly GameDefinition[] = gameCatalog) {
  const definition = games.find(item => item.id === identity.game)
  const server = identity.server && (definition?.servers?.find(item => item.id === identity.server)?.name ?? identity.server)
  return [definition?.name ?? identity.game, server].filter(Boolean).join(' · ')
}

/** The game a profile's own file or package names, independent of what the user chose. */
export function detectedIdentity(game: Partial<GameProfile>, games: readonly GameDefinition[] = gameCatalog): GameIdentity | undefined {
  if (game.platform === 'cloud') return game.service && cloudGames[game.service] ? { game: cloudGames[game.service] } : undefined
  if (game.platform === 'pc') {
    if (game.launcher === 'starward') {
      const [biz, server] = String(game.gameBiz ?? '').split('_')
      return starwardGames[biz] ? { game: starwardGames[biz], ...server ? { server } : {} } : undefined
    }
    const names = [game.windowExecutable, game.command].map(path => path?.split(/[\\/]/u).at(-1)?.toLowerCase()).filter(Boolean)
    const found = games.find(item => item.executables?.some(name => names.includes(name.toLowerCase())))
    return found && { game: found.id }
  }
  const pkg = game.packageName
  if (!pkg) return undefined
  for (const item of games) {
    const server = item.servers?.find(entry => entry.packages?.includes(pkg))
    if (server) return { game: item.id, server: server.id }
  }
}

/** Which game a profile starts: the user's choice, else what Starward, the cloud service, the program or the package tells. */
export function gameIdentity(game: Partial<GameProfile>, games: readonly GameDefinition[] = gameCatalog): GameIdentity | undefined {
  const chosen = game.platform === 'cloud' || game.launcher === 'starward' ? undefined : parseIdentity(game.identity)
  return chosen ?? detectedIdentity(game, games)
}

/** Whether an adapter's `games` declaration takes this game. Unknown games and unknown servers pass: there is nothing to compare. */
export function acceptsGame(accepted: readonly string[] | undefined, identity: GameIdentity | undefined) {
  if (!accepted?.length || !identity) return true
  return accepted.some(value => {
    const entry = parseIdentity(value)
    return entry?.game === identity.game && (!entry.server || !identity.server || entry.server === identity.server)
  })
}
