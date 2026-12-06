import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Context } from 'cordis'
import { Inject } from 'cordis'
import { builtinPackageName, builtinSources, defaultPluginIds, officialPluginIds } from './builtin-sources.ts'
import type { Feature, FeatureRuntime } from './features.ts'
import { describeRelease, packagedRoots, releaseCollection, selectedRelease, type PackageRelease, type ReleaseSelection } from './plugin-releases.ts'
import type { officialWorkspaceOverrides } from './plugin-workspace.ts'
import type { createHmrFeature } from './plugin-hmr.ts'
import type { UiRegistry } from './ui.ts'
import { isSchema, prepareConfigSchema } from './schema.ts'
import { checkRuntimePeer, PluginCompatibilityError } from './plugin-compatibility.ts'

type Factory = (runtime: FeatureRuntime, id: string) => Feature
const runtimes = new Map<string, FeatureRuntime>()

export function getFeatureRuntime(key: string): FeatureRuntime {
  const runtime = runtimes.get(key)
  if (!runtime) throw new Error('The built-in plugin host has already closed')
  return runtime
}

export function prepareBuiltinConfig(component: Feature['component']) {
  if (isSchema(component.Config)) prepareConfigSchema(component.Config)
  return component
}

function clientFeature(feature: Feature, packaged: PackageRelease): Feature {
  const component = feature.component
  const root = join(packaged.root, 'dist', 'client')
  const maaEditor = packaged.id === 'maa' && existsSync(join(root, 'maa-task-settings.js'))
  if (!packaged.views.length && !maaEditor) return feature
  if (typeof component !== 'object') throw new Error(`Client feature ${packaged.name} must export a Cordis object component`)
  return { ...feature, component: { ...component, async apply(ctx: Context, config: unknown) {
    await component.apply(ctx, config)
    await ctx.inject(['mas.ui'], scope => {
      const ui = scope.get('mas.ui') as UiRegistry
      const workspace = ['scheduler', 'scripts', 'emulators', 'games', 'plans', 'history'].includes(feature.id)
      for (const view of packaged.views) ui.client(scope, `builtin:${view}`, { root, entry: 'index.js', ownerPage: feature.id,
        ...(workspace && { access: { capability: 'workspace.manage' } as const }) })
      if (maaEditor) ui.client(scope, 'builtin:field.maa-task-settings', { root, entry: 'maa-task-settings.js', access: {} })
    })
  } } }
}

export function officialFeature(factory: Factory, runtime: FeatureRuntime, id: string, packaged?: PackageRelease) {
  const feature = factory(runtime, id)
  if (feature?.id !== id || !feature.component) throw new Error('插件包的组件声明与登记 ID 不匹配')
  return packaged ? clientFeature(feature, packaged) : feature
}

export function createBuiltinLoader(runtime: FeatureRuntime, options: { hot: boolean; preferSource: boolean;
  overrides: Awaited<ReturnType<typeof officialWorkspaceOverrides>>; activeDriver?: PackageRelease }, warn: (message: string) => void) {
  const key = options.hot ? randomUUID() : undefined
  const compiled = import.meta.url.endsWith('.js')
  const usingSource = (id: string) => options.overrides.has(id) || !compiled && options.preferSource && (id === 'hmr' || Object.hasOwn(builtinSources, id))
  const vendorRoot = fileURLToPath(new URL('../packages/', import.meta.url))
  const require = createRequire(import.meta.url)
  const compatibilityBundle = compiled && (require('../package.json') as { compatibilityPlugins?: boolean }).compatibilityPlugins === true
  const selected = new Map<string, PackageRelease>()
  const previous = new Map<string, PackageRelease>()
  const bundled = new Map<string, PackageRelease>()
  for (const id of officialPluginIds) {
    if (options.activeDriver?.id === id && !options.overrides.has(id)) {
      bundled.set(id, options.activeDriver)
    } else if (compiled || (id !== 'hmr' && !Object.hasOwn(builtinSources, id))) {
      const installed = !compiled || defaultPluginIds.has(id) || compatibilityBundle || (id === 'desktop' && !!runtime.desktopHost)
      for (const root of packagedRoots(id, installed)) {
        try { bundled.set(id, describeRelease(root, id)); break }
        catch (error) { warn(`随包插件 ${id} 不可用。${(error as Error).message}`) }
      }
    }
    if (usingSource(id) || process.env.MAS_IGNORE_PLUGIN_RELEASES === '1') continue
    const requested = runtime.database.get<ReleaseSelection>(releaseCollection, id)
    if (!requested) continue
    if (requested.previous) {
      try { previous.set(id, selectedRelease(runtime.dataDir, { id, ...requested.previous })) }
      catch (error) { warn(`插件 ${id} 的上一版本不可用。${(error as Error).message}`) }
    }
    try { selected.set(id, selectedRelease(runtime.dataDir, requested)) }
    catch (error) { warn(`插件 ${id}@${requested.version} 无法加载。${(error as Error).message}`) }
  }
  const sources = new Map<string, string>()
  if (!compiled) {
    for (const [id, path] of Object.entries(builtinSources)) sources.set(id, fileURLToPath(new URL(path, import.meta.url)))
    for (const [id, { release }] of options.overrides) sources.set(id, release.entry)
  }
  const entries = new Map([...sources].map(([id, path]) => {
    const entry = pathToFileURL(realpathSync.native(path)).href
    if (!key) return [id, entry]
    // HMR reconciles the exact component exported by this per-app module,
    // including its client registrations when debugging an independent repo.
    const source = `import factory from ${JSON.stringify(entry)};
      import { getFeatureRuntime, officialFeature, prepareBuiltinConfig } from ${JSON.stringify(import.meta.url)};
      export const feature = officialFeature(factory, getFeatureRuntime(${JSON.stringify(key)}), ${JSON.stringify(id)}, ${JSON.stringify(options.overrides.get(id)?.release)});
      export default prepareBuiltinConfig(feature.component);`
    return [id, `data:text/javascript,${encodeURIComponent(source)}`]
  }))
  function active(id: string) { return selected.get(id) ?? previous.get(id) ?? bundled.get(id) }
  function withStorageSupport(feature: Feature) {
    const { id, component } = feature
    const dependencies = Inject.resolve(component.inject)
    if (id === 'storage') {
      const provided = Array.isArray(component.provide) ? component.provide : [component.provide]
      return provided.includes('mas.storage-core') && provided.includes('mas.database')
    }
    if (id === 'execution') return Object.hasOwn(dependencies, 'mas.database')
    return runtime.storageStatus.backend === 'sqlite' || !Object.hasOwn(dependencies, 'mas.store')
  }

  function rejectStaged(id: string) {
    if (!selected.has(id) && !previous.has(id)) return false
    const reject = selected.has(id) ? selected : previous
    const failed = reject.get(id)!
    reject.delete(id)
    warn(`插件 ${id}@${failed.version} 加载失败，正在尝试上一版本。`)
    return true
  }
  for (const id of defaultPluginIds) {
    if (active(id) || entries.has(id) || id === 'hmr' && !compiled) continue
    throw new Error(`缺少默认插件 ${builtinPackageName(id)}${compiled ? '' : '，请运行 corepack yarn prepare:plugins'}`)
  }
  async function importFactory(release: PackageRelease) {
    const module = await import(pathToFileURL(release.entry).href)
    const factory = release.id === 'hmr' ? module.createHmrFeature : module.default
    if (typeof factory !== 'function') throw new Error('插件包未导出组件工厂')
    return factory
  }

  async function loadRelease(id: string) {
    const release = active(id)
    if (!release) return undefined
    try {
      return { release, factory: await importFactory(release) }
    } catch (error) {
      if (!rejectStaged(id)) {
        if (defaultPluginIds.has(id)) throw error
        warn(`插件 ${id}@${release.version} 导入失败。${(error as Error).message}`)
        return undefined
      }
      return await loadRelease(id)
    }
  }
  const sourceManifest = (id: string) => !compiled && (id === 'hmr' || Object.hasOwn(builtinSources, id))
    ? join(vendorRoot, 'plugins', id, 'package.json') : undefined
  function checkSourcePeer(id: string) {
    const path = sourceManifest(id)
    if (path) checkRuntimePeer(JSON.parse(readFileSync(path, 'utf8')))
  }
  const sourceVersion = (id: string): string | undefined => {
    const manifest = sourceManifest(id)
    if (!manifest) return undefined
    try { return JSON.parse(readFileSync(manifest, 'utf8')).version }
    catch { return undefined }
  }
  if (key) runtimes.set(key, runtime)
  return {
    usingSource,
    ids: officialPluginIds.filter(id => id !== 'hmr' && (entries.has(id) || active(id))),
    bundledByDefault(id: string) { return entries.has(id) || bundled.has(id) },
    packagedRoot(id: string) { return options.overrides.get(id)?.release.root ?? active(id)?.root },
    bundledManifest(id: string) {
      const root = bundled.get(id)?.root
      return root ? join(root, 'package.json') : sourceManifest(id)
    },
    optionalBundled: () => [...bundled.values()].filter(release => !defaultPluginIds.has(release.id) && release.id !== 'desktop'),
    rejectStaged,
    version(id: string) { return options.overrides.get(id)?.release.version ?? active(id)?.version ?? sourceVersion(id) },
    release(id: string) { return options.overrides.get(id)?.release ?? active(id) },
    selectLive(id: string, release?: PackageRelease) {
      const old = selected.get(id)
      const fallback = previous.get(id)
      if (release) selected.set(id, release); else selected.delete(id)
      previous.delete(id)
      return () => {
        if (old) selected.set(id, old); else selected.delete(id)
        if (fallback) previous.set(id, fallback)
      }
    },
    bundledRelease(id: string) { return bundled.get(id) },
    async releasedFeature(release: PackageRelease) {
      const feature = officialFeature(await importFactory(release), runtime, release.id, release)
      if (defaultPluginIds.has(release.id) && !withStorageSupport(feature)) throw new Error('此版本不支持当前运行时的存储接口')
      return feature
    },
    bundledVersion(id: string) { return bundled.get(id)?.version ?? sourceVersion(id) },
    webRoot: () => {
      const release = active('webui')
      return release ? join(release.root, 'dist', 'web') : undefined
    },
    async hmrFeature(fallback: typeof createHmrFeature, ...args: Parameters<typeof createHmrFeature>) {
      for (;;) {
        try {
          const loaded = await loadRelease('hmr')
          if (!loaded) checkSourcePeer('hmr')
          return (loaded?.factory ?? fallback)(...args)
        }
        catch (error) {
          if (rejectStaged('hmr')) continue
          checkSourcePeer('hmr')
          warn(`已使用宿主热重载组件。${(error as Error).message}`)
          return fallback(...args)
        }
      }
    },
    async load(id: string): Promise<Feature | undefined> {
      const override = options.overrides.get(id)?.release
      const loaded = override ? undefined : await loadRelease(id)
      if (loaded) {
        try {
          const feature = officialFeature(loaded.factory, runtime, id, loaded.release)
          if (defaultPluginIds.has(id) && !withStorageSupport(feature)) {
            throw new Error('此版本不支持当前运行时的存储接口')
          }
          return feature
        }
        catch (error) {
          if (rejectStaged(id)) return this.load(id)
          if (defaultPluginIds.has(id)) throw error
          warn(`插件 ${id} 的组件声明不可用。${(error as Error).message}`)
          return undefined
        }
      }
      const entry = entries.get(id)
      if (!entry && !defaultPluginIds.has(id)) return undefined
      if (!entry) throw new Error(`未知内置插件: ${id}`)
      try { checkSourcePeer(id) }
      catch (error) {
        if (defaultPluginIds.has(id) || !(error instanceof PluginCompatibilityError)) throw error
        warn(error.message)
        return undefined
      }
      const module = await import(entry)
      return key ? module.feature : officialFeature(module.default, runtime, id, override)
    },
    async inspectRelease(release: PackageRelease): Promise<Feature> {
      const factory = await importFactory(release) as Factory
      return officialFeature(factory, runtime, release.id)
    },
    dispose() { if (key) runtimes.delete(key) },
  }
}
