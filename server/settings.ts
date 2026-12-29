import type { Context } from 'cordis'
import type { Component, Page, PageTab, UiRegistry } from './ui.ts'

interface SectionContribution {
  title: string
  description?: string
  aliases?: string[]
  pluginId?: string
  order?: number
  components: Component[]
}

const settingsPath = '/settings'
const settingsDescription = '管理当前 MASuzuran 实例的设置'
const tabPath = (id: string) => `${settingsPath}?tab=${id}`

export class SettingsService {
  private readonly sections = new Map<string, Set<SectionContribution>>()
  private readonly changed: () => void
  private readonly root: Page & { tabs: PageTab[] } = {
    id: 'settings', path: settingsPath, title: '全局设置', icon: 'settings', description: settingsDescription,
    tabs: [], components: [],
  }

  constructor(ctx: Context, ui: UiRegistry, changed: () => void = () => {}) {
    this.changed = changed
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
      this.updateRoot()
      return () => {
        sections.delete(registered)
        if (!sections.size) this.sections.delete(id)
        this.updateRoot()
      }
    })
  }

  /** Returns the active placement for a plugin panel, when one exists. */
  locationFor(pluginId: string): string | undefined {
    for (const [id, sections] of this.sections) {
      if ([...sections].some(section => section.pluginId === pluginId)) return tabPath(id)
    }
  }

  private updateRoot() {
    const ordered = [...this.sections].flatMap(([id, contributions]) => {
      const first = contributions.values().next().value
      return first ? [{ id, label: first.title, href: tabPath(id), order: first.order ?? 0 }] : []
    }).sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
    this.root.tabs = ordered.map(({ id, label, href }) => ({ id, label, href }))
    this.root.activeTab = this.root.tabs[0]?.id
    const active = this.root.activeTab === undefined ? undefined : this.sections.get(this.root.activeTab)
    this.root.description = active?.values().next().value?.description ?? settingsDescription
    this.root.components = active ? [...active].flatMap(section => section.components) : []
    this.changed()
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
    const active = this.sections.get(id)
    if (!active) return
    return { ...this.root, activeTab: id, path: tabPath(id),
      description: active.values().next().value?.description ?? settingsDescription,
      components: [...active].flatMap(section => section.components),
    }
  }
}
