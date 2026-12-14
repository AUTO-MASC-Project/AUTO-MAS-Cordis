import { internalUrl } from './navigation'

export type ThemeMode = 'light' | 'dark' | 'system'
export type ThemePreference = { themeId: string; mode: ThemeMode }
export type ThemePreview = Partial<ThemePreference>
type ColorMode = Exclude<ThemeMode, 'system'>
const surfaceLevels = ['panel', 'card', 'inset'] as const
type SurfaceStyles = Partial<Record<typeof surfaceLevels[number], { blur?: number; opacity?: number }>>

export interface ThemeDescription {
  id: string
  label: string
  palettes: Partial<Record<ColorMode, Record<string, string>>>
  assets: Record<string, string>
  surfaces?: SurfaceStyles
  wallpaper?: { blur?: number; dim?: number; volume?: number }
}

export interface AppearanceSnapshot {
  revision: string
  preference: ThemePreference & { railCollapsed?: boolean }
  themes: ThemeDescription[]
}

const defaultPreference: ThemePreference = { themeId: 'default', mode: 'light' }
const paletteTokens = [
  'primary', 'background', 'surface', 'text', 'muted', 'border', 'sidebar', 'sidebar-text', 'sidebar-active',
  'console', 'console-text', 'focus', 'success', 'warning', 'danger',
]
const assetPrefix = '/api/ui/v1/themes/'
const hexColor = /^#[0-9a-f]{6}$/i

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'light' || value === 'dark' || value === 'system'
}

export function isAppearanceSnapshot(value: unknown): value is AppearanceSnapshot {
  if (typeof value !== 'object' || value === null || !('preference' in value)) return false
  const { preference } = value
  return 'revision' in value && typeof value.revision === 'string' && 'themes' in value && Array.isArray(value.themes) &&
    typeof preference === 'object' && preference !== null &&
    'themeId' in preference && typeof preference.themeId === 'string' && 'mode' in preference && isThemeMode(preference.mode)
}

export function themeAsset(assets: Record<string, string>, key: string) {
  const value = Object.hasOwn(assets, key) ? assets[key] : undefined
  const url = typeof value === 'string' ? internalUrl(value) : undefined
  return url?.pathname.startsWith(assetPrefix) ? url.href : undefined
}

export function resolveTheme(snapshot: AppearanceSnapshot | undefined, preview: ThemePreview | undefined, systemDark: boolean) {
  const preference = { ...defaultPreference, ...snapshot?.preference, ...preview }
  const mode: ColorMode = preference.mode === 'system' ? systemDark ? 'dark' : 'light' : preference.mode
  const base = snapshot?.themes.find(theme => theme.id === defaultPreference.themeId)
  const selected = snapshot?.themes.find(theme => theme.id === preference.themeId) ?? base
  return {
    mode,
    assets: { ...base?.assets, ...selected?.assets },
    palette: { ...base?.palettes[mode], ...selected?.palettes[mode] },
    surfaces: selected?.surfaces,
    wallpaper: selected?.wallpaper,
  }
}

const videoPath = /\.(?:mp4|webm)$/i
export function isVideoAsset(url: string) {
  return videoPath.test(new URL(url, window.location.href).pathname)
}

/**
 * Plain images stay a CSS background. Videos and blurred backgrounds need a real element, so they render in a layer
 * behind the workspace instead.
 */
export function wallpaperLayer(theme: ReturnType<typeof resolveTheme>) {
  const src = themeAsset(theme.assets, 'background.workspace')
  const portrait = themeAsset(theme.assets, 'background.workspace.portrait')
  const blur = themeNumber(theme.wallpaper?.blur, 32) ?? 0
  if (!(src || portrait) || !(blur || [src, portrait].some(url => url && isVideoAsset(url)))) return
  return { src: src ?? portrait!, portrait: src ? portrait : undefined, blur, volume: themeNumber(theme.wallpaper?.volume, 1) ?? 0 }
}

function primaryForeground(color: string) {
  const luminance = [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
    const start = 1 + 2 * index
    const channel = Number.parseInt(color.slice(start, start + 2), 16) / 255
    const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
    return sum + weight * linear
  }, 0)
  return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) ? '#000000' : '#ffffff'
}

function themeNumber(value: unknown, max: number) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined
}

export function applyTheme(theme: ReturnType<typeof resolveTheme>) {
  const root = document.documentElement
  root.dataset.masMode = theme.mode
  root.classList.toggle('dark', theme.mode === 'dark')
  for (const token of paletteTokens) {
    const key = `--mas-${token}`
    const value = theme.palette[token]
    if (typeof value === 'string' && hexColor.test(value)) root.style.setProperty(key, value)
    else root.style.removeProperty(key)
  }
  const primary = theme.palette.primary
  if (typeof primary === 'string' && hexColor.test(primary)) {
    const foreground = primaryForeground(primary)
    const shade = foreground === '#000000' ? '#ffffff' : '#000000'
    root.style.setProperty('--mas-on-primary', foreground)
    root.style.setProperty('--mas-primary-hover', `color-mix(in srgb, var(--mas-primary) 88%, ${shade})`)
  } else {
    root.style.removeProperty('--mas-on-primary')
    root.style.removeProperty('--mas-primary-hover')
  }
  const background = themeAsset(theme.assets, 'background.workspace')
  const portrait = themeAsset(theme.assets, 'background.workspace.portrait')
  const layered = !!wallpaperLayer(theme)
  root.toggleAttribute('data-mas-wallpaper', !!(background || portrait))
  root.toggleAttribute('data-mas-wallpaper-layer', layered)
  const dim = themeNumber(theme.wallpaper?.dim, 1)
  if (dim === undefined) root.style.removeProperty('--mas-wallpaper-dim')
  else root.style.setProperty('--mas-wallpaper-dim', `${dim * 100}%`)
  if (background) root.style.setProperty('--mas-workspace-image', `url(${JSON.stringify(background)})`)
  else root.style.removeProperty('--mas-workspace-image')
  if (portrait) root.style.setProperty('--mas-workspace-portrait-image', `url(${JSON.stringify(portrait)})`)
  else root.style.removeProperty('--mas-workspace-portrait-image')
  for (const level of surfaceLevels) {
    const style = theme.surfaces?.[level]
    const blur = themeNumber(style?.blur, 32)
    const opacity = themeNumber(style?.opacity, 1)
    const enabled = blur !== undefined || opacity !== undefined
    root.toggleAttribute(`data-mas-surface-${level}`, enabled)
    if (enabled) {
      root.style.setProperty(`--mas-${level}-backdrop`, blur ? `blur(${blur}px)` : 'none')
      root.style.setProperty(`--mas-${level}-opacity`, `${(opacity ?? (blur ? 0.85 : 1)) * 100}%`)
    } else {
      root.style.removeProperty(`--mas-${level}-backdrop`)
      root.style.removeProperty(`--mas-${level}-opacity`)
    }
  }
}
