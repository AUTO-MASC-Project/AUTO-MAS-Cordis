import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Context } from 'cordis'
import { Inject } from 'cordis'
import { builtinPackageName, builtinSources, defaultPluginIds, officialPluginIds } from './builtin-sources.ts'
import type { Feature, FeatureRuntime } from './features.ts'
import { describeRelease, createPluginResolver, type PackageRelease } from './plugin-releases.ts'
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
  if (!packaged.views.length) return feature
  if (typeof component !== 'object') throw new Error(`Client feature ${packaged.name} must export a Cordis object component`)
  return { ...feature, component: { ...component, async apply(ctx: Context, config: unknown) {
    await component.apply(ctx, config)
    await ctx.inject(['mas.ui'], scope => {
      const ui = scope.get('mas.ui') as UiRegistry
      // Runs and plans are also shown to the owners of single accounts; the queries behind the views decide what they get.
      const shared = ['plans', 'history'].includes(feature.id)
      for (const view of packaged.views) ui.client(scope, `builtin:${view}`, { root, entry: 'index.js', ownerPage: feature.id, ...shared && { access: 2 } })
    })
  } } }
}

export function officialFeature(factory: Factory, runtime: FeatureRuntime, id: string, packaged?: PackageRelease) {
  const feature = factory(runtime, id)
  if (feature?.id !== id || !feature.component) throw new Error('插件包的组件声明与登记 ID 不匹配')
  return packaged ? clientFeature(feature, packaged) : feature
}

export async function createBuiltinLoader(runtime: FeatureRuntime, options: { hot: boolean;
  overrides: Awaited<ReturnType<typeof officialWorkspaceOverrides>>; activeDriver?: PackageRelease }, warn: (message: string) => void) {
  const key = options.hot ? randomUUID() : undefined
  const compiled = import.meta.url.endsWith('.js')
  const usingSource = (id: string) => options.overrides.has(id) || !compiled && (id === 'hmr' || Object.hasOwn(builtinSources, id))
  const vendorRoot = fileURLToPath(new URL('../packages/', import.meta.url))
  const resolvePlugin = createPluginResolver()
  const installed = new Map<string, PackageRelease>()
  for (const id of officialPluginIds) {
    if (options.activeDriver?.id === id && !options.overrides.has(id)) {
      installed.set(id, options.activeDriver)
    } else if (compiled || (id !== 'hmr' && !Object.hasOwn(builtinSources, id))) {
      for (const root of resolvePlugin(id)) {
        try { installed.set(id, describeRelease(root, id)); break }
        catch (error) { if (!options.overrides.has(id)) warn(`已安装插件 ${id} 不可用。${(error as Error).message}`) }
      }
    }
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
  function active(id: string) { return installed.get(id) }
  function withStorageSupport(feature: Feature) {
    const { id, component } = feature
    const dependencies = Inject.resolve(component.inject)
    if (id === 'storage') {
      const provided = Array.isArray(component.provide) ? component.provide : [component.provide]
      return provided.includes('mas.database') && !provided.includes('mas.storage-core')
    }
    if (id === 'execution' && !Object.hasOwn(dependencies, 'mas.database')) return false
    // Releases written for the removed synchronous store cannot start on this runtime.
    return !Object.hasOwn(dependencies, 'mas.storage-core') && !Object.hasOwn(dependencies, 'mas.store')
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
      if (defaultPluginIds.has(id) || process.env.MAS_RUNTIME_CANDIDATE === '1') throw error
      warn(`插件 ${id}@${release.version} 导入失败。${(error as Error).message}`)
      return undefined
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
    isAvailable(id: string) { return entries.has(id) || installed.has(id) },
    packagedRoot(id: string) { return options.overrides.get(id)?.release.root ?? active(id)?.root },
    version(id: string) { return options.overrides.get(id)?.release.version ?? active(id)?.version ?? sourceVersion(id) },
    webRoot: () => {
      const release = active('webui')
      return release ? join(release.root, 'dist', 'web') : undefined
    },
    async hmrFeature(fallback: typeof createHmrFeature, ...args: Parameters<typeof createHmrFeature>) {
      const loaded = await loadRelease('hmr')
      if (!loaded) checkSourcePeer('hmr')
      return (loaded?.factory ?? fallback)(...args)
    },
    async load(id: string): Promise<Feature | undefined> {
      const override = options.overrides.get(id)?.release
      const loaded = override ? undefined : await loadRelease(id)
      if (loaded) {
        try {
          const feature = officialFeature(loaded.factory, runtime, id, loaded.release)
          if (defaultPluginIds.has(id) && !withStorageSupport(feature)) {
            throw new Error(`${id} 的此版本不支持当前运行时的存储接口`)
          }
          return feature
        }
        catch (error) {
          if (defaultPluginIds.has(id) || process.env.MAS_RUNTIME_CANDIDATE === '1') throw error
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
    dispose() { if (key) runtimes.delete(key) },
  }
}
