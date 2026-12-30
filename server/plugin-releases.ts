import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkRuntimePeer } from './plugin-compatibility.ts'
import { dependencyRoot, readProject, runtimeName } from './environment-install.ts'
import { builtinPackageName, builtinPackageNames, builtinPluginId, defaultPluginIds } from './builtin-sources.ts'
import semver from 'semver'

export type PackageRelease = { id: string; name: string; version: string; root: string; entry: string; views: string[] }

function json(path: string): Record<string, any> { return JSON.parse(readFileSync(path, 'utf8')) }

export function describeRelease(root: string, id: string, entry = join(root, 'dist', 'index.js')): PackageRelease {
  const metadata = json(join(root, 'package.json'))
  checkRuntimePeer(metadata)
  const manifest = metadata.autoMas ?? metadata.autoMasc
  if (typeof metadata.name !== 'string' || builtinPluginId(metadata.name) !== id || manifest?.id !== id || manifest?.abi !== 1 ||
      typeof metadata.version !== 'string' || semver.valid(metadata.version) !== metadata.version) {
    throw new Error('该插件包与当前运行时的 ABI 或插件名称不匹配')
  }
  if (!lstatSync(entry).isFile()) throw new Error('插件包缺少可执行入口')
  const views: string[] = manifest.views ?? []
  if (!Array.isArray(views) || views.some(view => typeof view !== 'string' || !/^[\w-]+$/u.test(view))) throw new Error('插件包页面声明无效')
  if (views.length && !lstatSync(join(root, 'dist', 'client', 'index.js')).isFile()) throw new Error('插件包缺少页面入口')
  if (id === 'webui' && !lstatSync(join(root, 'dist', 'web', 'index.html')).isFile()) throw new Error('WebUI 包缺少浏览器资源')
  return { id, name: metadata.name, version: metadata.version, root, entry, views }
}

// In a managed environment only declared plugins may be activated. An optional
// package hoisted for some other consumer must never register itself as a plugin.
export function createPluginResolver() {
  const compiled = import.meta.url.endsWith('.js')
  const environment = compiled && process.env.MAS_ENVIRONMENT_ROOT
  if (environment) {
    const direct = readProject(environment).dependencies
    const host = join(environment, 'node_modules', runtimeName)
    return (id: string) => {
      const name = builtinPackageName(id)
      // A default plugin updated on its own is a direct dependency and wins over the version the Runtime brings along.
      if (Object.hasOwn(direct, name)) return [join(environment, 'node_modules', name)]
      return defaultPluginIds.has(id) ? [dependencyRoot(environment, host, name)] : []
    }
  }
  const vendor = fileURLToPath(new URL('../dist/official-plugins/', import.meta.url))
  const require = createRequire(import.meta.url)
  return (id: string) => {
    const roots = new Set<string>(compiled ? [] : [join(vendor, id)])
    for (const name of builtinPackageNames(id)) {
      try { roots.add(dirname(dirname(require.resolve(name)))) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error }
    }
    return [...roots].filter(root => existsSync(root))
  }
}
