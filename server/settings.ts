import type { Context } from 'cordis'
import type { Component, Page, UiRegistry } from './ui.ts'

interface SectionContribution {
  title: string
  description?: string
  aliases?: string[]
  pluginId?: string
  order?: number
  components: Component[]
}

/** What a plugin offers for its own settings page: its configuration schema, its panels or both. */
export interface PluginSettings {
  id: string
  title: string
  description?: string
  /** The plugin management group, under which the tab is listed. */
  group?: string
  configurable: boolean
  panels: Component[]
}

const settingsPath = '/settings'
const settingsDescription = '管理当前 MASuzuran 实例的设置'
const tabPath = (id: string) => `${settingsPath}?tab=${id}`
const showsConfig = (section: SectionContribution, pluginId: string) =>
  section.components.some(component => component.type === 'plugin-config' && component.fixed?.id === pluginId)

type TabContent = { title: string; description?: string; group: string; components: Component[] }

export class SettingsService {
  private readonly sections = new Map<string, Set<SectionContribution>>()
  private readonly changed: () => void
  private readonly sources = new Set<() => PluginSettings[]>()
  private readonly root: Page

  constructor(ctx: Context, ui: UiRegistry, changed: () => void = () => {}) {
    this.changed = changed
    const pages = () => this.pages()
    // Plugin pages come and go with their plugins, so the first page is read each time it is asked for.
    this.root = {
      id: 'settings', path: settingsPath, title: '全局设置', icon: 'settings',
      get tabs() { return [...pages()].map(([id, page]) => ({ id, label: page.title, href: tabPath(id), group: page.group })) },
      get activeTab() { return pages().keys().next().value },
      get description() { return pages().values().next().value?.description ?? settingsDescription },
      get components() { return pages().values().next().value?.components ?? [] },
    }
    ui.scope(ctx, this.root)
    ui.pageRoutes(ctx, path => this.resolve(path))
  }

  /** Contributes components for this scope. Set pluginId to move the owner's panel into this section. */
  section(ctx: Context, id: string, contribution: SectionContribution) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw new Error('设置分组 ID 格式无效')
    if (contribution.order !== undefined && !Number.isFinite(contribution.order)) throw new Error('设置标签顺序无效')
    ctx.effect(() => {
      const sections = this.sections.get(id) ?? new Set<SectionContribution>()
      const registered = { ...contribution }
      sections.add(registered)
      this.sections.set(id, sections)
      this.changed()
      return () => {
        sections.delete(registered)
        if (!sections.size) this.sections.delete(id)
        this.changed()
      }
    })
  }

  /**
   * Gives every listed plugin a tab of its own after the sections, titled with its name. Configuration and panels that a section
   * already shows are left out, and a plugin with nothing left gets no tab. `source` is read on every request.
   */
  plugins(ctx: Context, source: () => PluginSettings[]) {
    ctx.effect(() => {
      this.sources.add(source)
      this.changed()
      return () => {
        this.sources.delete(source)
        this.changed()
      }
    })
  }

  /** Where the settings of a plugin are, when a tab shows them. */
  locationFor(pluginId: string): string | undefined {
    return this.locations().get(pluginId)
  }

  /** The tab of every plugin that has one, by plugin ID. A tab with its configuration counts before one with only its panels. */
  locations(): Map<string, string> {
    const found = new Map<string, string>()
    const sections = [...this.sections].flatMap(([id, contributions]) => [...contributions].map(section => ({ id, section })))
    for (const { id, section } of sections) if (section.pluginId) found.set(section.pluginId, tabPath(id))
    for (const { id, section } of sections) for (const { type, fixed } of section.components) {
      if (type === 'plugin-config' && typeof fixed?.id === 'string') found.set(fixed.id, tabPath(id))
    }
    for (const page of this.generated()) found.set(page.pluginId, tabPath(page.id))
    return found
  }

  private shown(matches: (section: SectionContribution) => boolean) {
    return [...this.sections.values()].some(sections => [...sections].some(matches))
  }

  private generated() {
    const used = new Set(this.sections.keys())
    return [...this.sources].flatMap(source => source()).flatMap(plugin => {
      const panels = this.shown(section => section.pluginId === plugin.id) ? [] : plugin.panels
      // Panels with page tabs put the configuration in a last tab of its own.
      const tabbed = panels.some(panel => panel.tab)
      const config: Component[] = plugin.configurable && !this.shown(section => showsConfig(section, plugin.id))
        ? [{ type: 'plugin-config', title: plugin.title, fixed: { id: plugin.id }, ...tabbed && { tab: '设置' } }] : []
      const components = tabbed ? [...panels, ...config] : [...config, ...panels]
      if (!components.length) return []
      const base = `plugin-${plugin.id.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '')}`
      let id = base
      for (let index = 2; used.has(id); index++) id = `${base}-${index}`
      used.add(id)
      return [{ id, pluginId: plugin.id, title: plugin.title, description: plugin.description, group: plugin.group ?? 'other', components }]
    })
  }

  /** Every tab in display order: the sections by their order, then the plugins. */
  private pages() {
    const sections = [...this.sections].flatMap(([id, contributions]) => {
      const first = contributions.values().next().value
      return first ? [{ id, title: first.title, description: first.description, order: first.order ?? 0, group: 'general',
        components: [...contributions].flatMap(section => section.components) }] : []
    }).sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
    return new Map<string, TabContent>([...sections, ...this.generated()].map(page => [page.id, page]))
  }

  private resolve(path: string): Page | undefined {
    const queryPrefix = `${settingsPath}?`
    if (path.startsWith(queryPrefix)) {
      const id = new URLSearchParams(path.slice(queryPrefix.length)).get('tab')
      return (id && this.tab(id)) || this.root
    }

    const legacyPrefix = `${settingsPath}/`
    if (path.startsWith(legacyPrefix)) {
      const legacy = this.tab(path.slice(legacyPrefix.length))
      if (legacy) return legacy
    }
    for (const [id, contributions] of this.sections) {
      if ([...contributions].some(section => section.aliases?.includes(path))) return this.tab(id)
    }
  }

  private tab(id: string): Page | undefined {
    const active = this.pages().get(id)
    if (!active) return
    return { ...this.root, activeTab: id, path: tabPath(id), description: active.description ?? settingsDescription, components: active.components }
  }
}
