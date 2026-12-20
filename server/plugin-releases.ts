import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkRuntimePeer } from './plugin-compatibility.ts'
import { builtinPackageName, builtinPackageNames, builtinPluginId } from './builtin-sources.ts'
import { exactVersion } from './market.ts'
export type PackageRelease = { id: string; name: string; version: string; root: string; entry: string; views: string[]; key?: string; restartRequired?: boolean }

function json(path: string): Record<string, any> { return JSON.parse(readFileSync(path, 'utf8')) }

export function describeRelease(root: string, id: string, entry = join(root, 'dist', 'index.js')): PackageRelease {
  const metadata = json(join(root, 'package.json'))
  checkRuntimePeer(metadata)
  const manifest = metadata.autoMas ?? metadata.autoMasc
  if (typeof metadata.name !== 'string' || builtinPluginId(metadata.name) !== id || manifest?.id !== id || manifest?.abi !== 1 ||
      !exactVersion(metadata.version)) {
    throw new Error('该插件包与当前运行时的 ABI 或插件名称不匹配')
  }
  if (!lstatSync(entry).isFile()) throw new Error('插件包缺少可执行入口')
  const views: string[] = manifest.views ?? []
  if (!Array.isArray(views) || views.some(view => typeof view !== 'string' || !/^[\w-]+$/u.test(view))) throw new Error('插件包页面声明无效')
  if (views.length && !lstatSync(join(root, 'dist', 'client', 'index.js')).isFile()) throw new Error('插件包缺少页面入口')
  if (id === 'webui' && !lstatSync(join(root, 'dist', 'web', 'index.html')).isFile()) throw new Error('WebUI 包缺少浏览器资源')
  return { id, name: metadata.name, version: metadata.version, root, entry, views, restartRequired: metadata.mas?.restartRequired === true }
}

// Only source checkouts have a development cache. Production uses npm resolution.
export function packagedRoots(id: string, resolveInstalled: boolean) {
  const compiled = import.meta.url.endsWith('.js')
  const vendor = fileURLToPath(new URL('../dist/official-plugins/', import.meta.url))
  const roots = new Set<string>(compiled ? [] : [join(vendor, id)])
  if (resolveInstalled) {
    const require = createRequire(import.meta.url)
    for (const name of builtinPackageNames(id)) {
      try { roots.add(dirname(dirname(require.resolve(name)))) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error }
    }
  }
  return [...roots].filter(root => existsSync(root))
}

// Follow Node's lookup order, including both npm hoisting and nested dependencies.
// Some packages forbid require('.../package.json') through their exports map.
export function hostDependencyVersion(name: string): string | undefined {
  if (!/^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/u.test(name)) return
  for (const base of createRequire(import.meta.url).resolve.paths(name) ?? []) {
    const file = join(base, name, 'package.json')
    if (existsSync(file)) return json(file).version
  }
}
