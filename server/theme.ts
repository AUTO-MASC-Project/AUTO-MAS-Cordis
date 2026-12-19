import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync, watch } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { Context } from 'cordis'
import type { DatabaseMirror, MasDatabase } from './database.ts'
import type { Input } from './ui.ts'

const themeColors = [
  'primary', 'background', 'surface', 'text', 'muted', 'border', 'sidebar', 'sidebar-text', 'sidebar-active',
  'console', 'console-text', 'focus', 'success', 'warning', 'danger',
] as const
type Palette = Partial<Record<typeof themeColors[number], string>>
export type ThemeMode = 'light' | 'dark' | 'system'
type Palettes = Partial<Record<'light' | 'dark', Palette>>
type AssetKey = 'brand.avatar' | 'brand.favicon' | 'background.workspace' | `nav.${string}` | `page.${string}`
type ThemeSurface = { blur?: number; opacity?: number }
export type ThemeSurfaces = Partial<Record<'panel' | 'card' | 'inset', ThemeSurface>>
/**
 * `blur` softens the workspace background in pixels. `dim` is how strongly the page color covers it, from 0 to 1.
 * `volume` is the sound level of a video background from 0 to 1; videos stay silent without it.
 */
export type ThemeWallpaper = { blur?: number; dim?: number; volume?: number }

export type ThemeManifest = {
  schemaVersion: 1
  id: string
  label: string
  palettes?: Palettes
  assets?: Partial<Record<AssetKey, string>>
  portraitBackground?: string
  surfaces?: ThemeSurfaces
  wallpaper?: ThemeWallpaper
}

export type ThemeSnapshot = {
  revision: string
  preference: { themeId: string; mode: ThemeMode; railCollapsed?: boolean }
  themes: Manifest[]
}

export const themeAssetPrefix = '/api/ui/v1/themes/'
const identifier = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const assetSegment = /^[\w-][\w.-]*$/u
const modes = new Set<string>(['light', 'dark', 'system'])
const colors = new Set<string>(themeColors)
const imageTypes = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'], ['.ico', 'image/vnd.microsoft.icon'],
])
// Workspace backgrounds may also be looping videos. Animated WebP already counts as an image.
const videoTypes = new Map([['.mp4', 'video/mp4'], ['.webm', 'video/webm']])
const defaultTheme = { id: 'default', label: '内置默认' } as const
const preferenceId = 'appearance'

/** Console settings: `appearance` holds the theme preference, `browser-access` an older HTTPS origin setting. */
export type WebUiRecord = { id: string; themeId?: unknown; mode?: unknown; railCollapsed?: unknown; enabled?: boolean; origin?: string
  /** Desktop UI language, kept in the `desktop-language` record. */
  locale?: string }

declare module './database.ts' {
  interface MasTables { webui: WebUiRecord }
}

type Manifest = { id: string; label: string; palettes: Palettes; assets: Record<string, string>; surfaces?: ThemeSurfaces; wallpaper?: ThemeWallpaper }
type RegisteredTheme = { root: string; revision: string; manifest: Manifest }

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && identifier.test(value)
}

function isMode(value: unknown): value is ThemeMode {
  return typeof value === 'string' && modes.has(value)
}

function isRecord(value: unknown): value is Input {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isLocalPath(value: unknown): value is string {
  return typeof value === 'string' && value.split('/').every(segment => assetSegment.test(segment))
}

function inside(root: string, path: string) {
  const tail = relative(root, path)
  return !!tail && tail !== '..' && !tail.startsWith(`..${sep}`) && !isAbsolute(tail)
}

function isAssetKey(key: string) {
  if (key === 'brand.avatar' || key === 'brand.favicon' || key === 'background.workspace') return true
  return /^(?:nav|page)\./u.test(key) && isId(key.slice(key.indexOf('.') + 1))
}

function isImagePath(path: unknown): path is string {
  return isLocalPath(path) && imageTypes.has(extname(path).toLowerCase())
}

function isBackgroundPath(path: unknown): path is string {
  return isImagePath(path) || (isLocalPath(path) && videoTypes.has(extname(path).toLowerCase()))
}

function parseWallpaper(value: unknown): ThemeWallpaper {
  if (!isRecord(value)) throw new Error('主题背景效果必须是对象')
  const wallpaper: ThemeWallpaper = {}
  for (const [name, amount] of Object.entries(value)) {
    if (name !== 'blur' && name !== 'dim' && name !== 'volume') throw new Error('主题背景效果仅支持 blur、dim 和 volume')
    const max = name === 'blur' ? 32 : 1
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || amount > max) throw new Error(`主题背景 ${name} 必须是 0 至 ${max} 之间的数字`)
    wallpaper[name] = amount
  }
  return wallpaper
}

function parseSurfaces(value: unknown): ThemeSurfaces {
  if (!isRecord(value)) throw new Error('主题卡片效果必须是对象')
  const surfaces: ThemeSurfaces = {}
  for (const [level, options] of Object.entries(value)) {
    if ((level !== 'panel' && level !== 'card' && level !== 'inset') || !isRecord(options)) throw new Error('主题卡片层级或效果设置无效')
    const surface: ThemeSurface = {}
    for (const [name, amount] of Object.entries(options)) {
      if (name !== 'blur' && name !== 'opacity') throw new Error('主题卡片效果仅支持 blur 和 opacity')
      const max = name === 'blur' ? 32 : 1
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || amount > max) throw new Error(`主题卡片 ${name} 必须是 0 至 ${max} 之间的数字`)
      surface[name] = amount
    }
    surfaces[level] = surface
  }
  return surfaces
}

function parseManifest(value: unknown): Manifest {
  if (!isRecord(value) || value.schemaVersion !== 1 || !isId(value.id) || value.id === defaultTheme.id) throw new Error('主题清单版本或 ID 无效')
  const label = typeof value.label === 'string' ? value.label.trim() : ''
  if (!label || label.length > 80 || /[\x00-\x1f\x7f]/u.test(label)) throw new Error('主题名称无效')

  const palettes: Palettes = {}
  if (value.palettes !== undefined) {
    if (!isRecord(value.palettes)) throw new Error('主题配色必须是对象')
    for (const [mode, entries] of Object.entries(value.palettes)) {
      if ((mode !== 'light' && mode !== 'dark') || !isRecord(entries)) throw new Error('主题配色模式无效')
      const palette: Palette = {}
      for (const [token, color] of Object.entries(entries)) {
        if (!colors.has(token) || typeof color !== 'string' || !/^#[0-9a-f]{6}$/iu.test(color)) throw new Error('主题颜色必须使用支持的名称和 #RRGGBB 格式')
        palette[token as keyof Palette] = color
      }
      palettes[mode] = palette
    }
  }

  const assets: Record<string, string> = {}
  if (value.assets !== undefined) {
    if (!isRecord(value.assets)) throw new Error('主题图片必须是对象')
    for (const [key, path] of Object.entries(value.assets)) {
      if (!isAssetKey(key) || !(key === 'background.workspace' ? isBackgroundPath(path) : isImagePath(path))) {
        throw new Error('主题图片名称或相对路径无效。图片支持 PNG、JPEG、WebP 和 ICO，工作区背景另支持 MP4 和 WebM')
      }
      assets[key] = path as string
    }
  }
  if (value.portraitBackground !== undefined) {
    if (!isBackgroundPath(value.portraitBackground)) throw new Error('竖屏背景必须使用有效的本地图片或视频路径')
    assets['background.workspace.portrait'] = value.portraitBackground
  }
  return { id: value.id, label, palettes, assets,
    ...(value.surfaces === undefined ? {} : { surfaces: parseSurfaces(value.surfaces) }),
    ...(value.wallpaper === undefined ? {} : { wallpaper: parseWallpaper(value.wallpaper) }) }
}

function readManifest(root: string, relativePath: string) {
  const path = realpathSync.native(resolve(root, relativePath))
  if (!inside(root, path) || !statSync(path).isFile()) throw new Error('主题清单必须位于注册的主题目录内')
  return parseManifest(JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, '')))
}

export class ThemeService {
  private readonly themes = new Map<string, RegisteredTheme>()
  private readonly database: MasDatabase
  private readonly preferences: DatabaseMirror<'webui'>
  private readonly publish: () => void
  private revision = randomUUID()

  /** Reads the saved preference into memory. Call `dispose` when the service stops. */
  static async create(database: MasDatabase, publish: () => void) {
    return new ThemeService(database, await database.mirror('webui'), publish)
  }

  /** Prefer `ThemeService.create`. */
  constructor(database: MasDatabase, preferences: DatabaseMirror<'webui'>, publish: () => void) {
    this.database = database
    this.preferences = preferences
    this.publish = publish
  }

  dispose() {
    this.preferences.dispose()
  }

  register(ctx: Context, manifest: ThemeManifest | string, options: { root: string }) {
    if (!isAbsolute(options.root)) throw new Error('主题目录必须使用绝对路径')
    const root = realpathSync.native(options.root)
    if (!statSync(root).isDirectory()) throw new Error('主题资源路径必须是目录')
    const manifestPath = typeof manifest === 'string' ? manifest : undefined
    if (manifestPath !== undefined && (!isLocalPath(manifestPath) || extname(manifestPath).toLowerCase() !== '.json')) throw new Error('请选择主题目录内的 JSON 清单')
    const initial = manifestPath === undefined ? parseManifest(manifest) : readManifest(root, manifestPath)
    const id = initial.id

    ctx.effect(() => {
      if (this.themes.has(id)) throw new Error(`重复注册主题 ${id}`)
      this.themes.set(id, { root, revision: randomUUID(), manifest: initial })
      this.changed()
      return () => {
        this.themes.delete(id)
        this.changed()
      }
    })

    ctx.inject(['hmr'], scope => {
      const theme = this.themes.get(id)
      if (theme) scope.effect(() => this.watch(scope, theme, manifestPath))
    })
    return {
      /** Replaces the manifest of a theme registered from an object, for themes whose content changes at runtime. */
      update: (next: ThemeManifest) => {
        const theme = this.themes.get(id)
        if (!theme || theme.root !== root) throw new Error(`主题 ${id} 已停用`)
        const manifest = parseManifest(next)
        if (manifest.id !== id) throw new Error('主题 ID 变更需要重新注册')
        theme.manifest = manifest
        theme.revision = randomUUID()
        this.changed()
      },
    }
  }

  snapshot(): ThemeSnapshot {
    const saved = this.preferences.get(preferenceId)
    const themeId = isId(saved?.themeId) && this.themes.has(saved.themeId) ? saved.themeId : defaultTheme.id
    const mode = isMode(saved?.mode) ? saved.mode : 'light'
    const railCollapsed = typeof saved?.railCollapsed === 'boolean' ? saved.railCollapsed : undefined
    const themes: ThemeSnapshot['themes'] = [{ ...defaultTheme, palettes: {}, assets: {} }]
    for (const [id, theme] of this.themes) {
      const { label, palettes, assets, surfaces, wallpaper } = theme.manifest
      const prefix = `${themeAssetPrefix}${id}/${theme.revision}/`
      themes.push({ id, label, palettes: structuredClone(palettes),
        assets: Object.fromEntries(Object.entries(assets).map(([key, path]) => [key, `${prefix}${path}`])),
        ...(surfaces === undefined ? {} : { surfaces: structuredClone(surfaces) }),
        ...(wallpaper === undefined ? {} : { wallpaper: { ...wallpaper } }) })
    }
    return { revision: this.revision, preference: { themeId, mode, ...(railCollapsed === undefined ? {} : { railCollapsed }) }, themes }
  }

  async select(input: Input) {
    const { themeId, mode, railCollapsed } = input
    if (!isId(themeId) || (themeId !== defaultTheme.id && !this.themes.has(themeId))) throw new Error('所选主题已停用或不存在')
    if (!isMode(mode)) throw new Error('请选择浅色、深色或跟随系统')
    if (railCollapsed !== undefined && typeof railCollapsed !== 'boolean') throw new Error('请选择有效的侧栏布局')
    const saved = this.preferences.get(preferenceId)
    const layout = railCollapsed ?? (typeof saved?.railCollapsed === 'boolean' ? saved.railCollapsed : undefined)
    if (saved?.themeId !== themeId || saved.mode !== mode || saved.railCollapsed !== layout) {
      await this.database.put('webui', { id: preferenceId, themeId, mode, ...(layout === undefined ? {} : { railCollapsed: layout }) })
      this.changed()
    }
    return this.snapshot()
  }

  async asset(pathname: string) {
    if (!pathname.startsWith(themeAssetPrefix)) return
    const [id, revision, ...parts] = pathname.slice(themeAssetPrefix.length).split('/')
    const theme = this.themes.get(id)
    const name = parts.join('/')
    const extension = extname(name).toLowerCase()
    const type = imageTypes.get(extension) ?? videoTypes.get(extension)
    if (!theme || revision !== theme.revision || !type || !Object.values(theme.manifest.assets).includes(name)) return
    const path = await realpath(resolve(theme.root, name)).catch(() => undefined)
    if (!path || !inside(theme.root, path)) return
    const info = await stat(path).catch(() => undefined)
    if (!info?.isFile() || this.themes.get(id) !== theme || revision !== theme.revision) return
    return { path, type, size: info.size }
  }

  private changed() {
    this.revision = randomUUID()
    this.publish()
  }

  private watch(ctx: Context, theme: RegisteredTheme, manifestPath?: string) {
    const id = theme.manifest.id
    let timer: ReturnType<typeof setTimeout> | undefined
    let manifestChanged = false
    let imagesChanged = false
    const warn = () => ctx.logger('webui').warn('无法监听主题 %s 的资源', id)
    const flush = () => {
      const reloadManifest = manifestChanged
      let changed = imagesChanged
      manifestChanged = imagesChanged = false
      if (this.themes.get(id) !== theme) return
      if (reloadManifest && manifestPath) {
        try {
          const next = readManifest(theme.root, manifestPath)
          if (next.id !== id) throw new Error('主题 ID 变更需要重新注册')
          theme.manifest = next
          changed = true
        } catch {
          ctx.logger('webui').warn('主题 %s 的 JSON 清单无效，继续使用上一版清单', id)
        }
      }
      if (changed) {
        theme.revision = randomUUID()
        this.changed()
      }
    }

    try {
      const comparable = process.platform === 'win32' ? (path: string) => path.toLowerCase() : (path: string) => path
      const watcher = watch(theme.root, { recursive: true, persistent: false }, (_, file) => {
        const name = comparable(file?.replaceAll('\\', '/') ?? '')
        const affects = (path: string) => !name || comparable(path) === name || comparable(path).startsWith(`${name}/`)
        manifestChanged ||= !!manifestPath && affects(manifestPath)
        imagesChanged ||= Object.values(theme.manifest.assets).some(affects)
        if (!manifestChanged && !imagesChanged) return
        clearTimeout(timer)
        timer = setTimeout(flush, 150)
        timer.unref()
      })
      watcher.on('error', warn)
      return () => { clearTimeout(timer); watcher.close() }
    } catch {
      warn()
      return () => {}
    }
  }
}
