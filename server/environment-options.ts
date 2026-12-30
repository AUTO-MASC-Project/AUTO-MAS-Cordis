import { existsSync } from 'node:fs'
import { join } from 'node:path'
import semver from 'semver'
import { builtinPackageName, pluginPackagePrefix } from './builtin-sources.ts'
import { assertPackage, checkRuntime, isCompatiblePlugin, isDefaultPlugin, installedManifest, legacyPackages, readProject,
  registryUrl, runtimeName, type Manifest, type Versions } from './environment-install.ts'
import { readStorageState } from './storage-config.ts'

// 首次安装可选的官方专项不写在清单里，按包名到所选 npm 源查找。安装本来就要访问这个源。
const adapterPrefix = '@auto-mas/' + pluginPackagePrefix + 'adapter-'

async function registryJson(url: URL, action: string) {
  const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(action + '失败，HTTP ' + response.status)
  return response.json()
}

async function findAdapters(registry: string, runtime: Manifest) {
  const url = new URL('-/v1/search', registryUrl(registry))
  // 只用纯文本搜索：部分镜像不支持 `keywords:` 之类的限定词。
  url.searchParams.set('text', pluginPackagePrefix + 'adapter')
  url.searchParams.set('size', '250')
  const { objects } = await registryJson(url, '搜索') as { objects?: { package?: { name?: unknown } }[] }
  const names = (Array.isArray(objects) ? objects : []).map(item => item?.package?.name)
    // 随 Runtime 安装的专项不用选。
    .filter((name): name is string => typeof name === 'string' && name.startsWith(adapterPrefix)
      && !Object.hasOwn(runtime.dependencies ?? {}, name))
  if (!names.length) throw new Error('搜索结果里没有官方专项')
  return new Set(names.sort())
}

// Only filter the choices presented to users. npm resolves the selected dependency graph.
export async function getPluginOptions(registry: string, name: string, runtime: Manifest) {
  assertPackage(name, 'latest')
  if (name === runtimeName) throw new Error('请单独选择 Runtime 版本')
  const data = await registryJson(new URL(name.replace('/', '%2f'), registryUrl(registry)), name + ' 版本查询') as {
    name: string; versions: Record<string, Manifest & { deprecated?: string }>; 'dist-tags'?: { latest?: string }
  }
  if (data?.name !== name || !data.versions) throw new Error(name + ' 的 npm 版本清单无效')
  const choices = Object.entries(data.versions).filter(([version, pkg]) => {
    if (pkg?.name !== name || pkg.version !== version || semver.valid(version) !== version || pkg.deprecated) return false
    return isCompatiblePlugin(pkg, runtime)
  }).map(([version]) => version).sort(semver.rcompare)
  const stable = choices.filter(version => !semver.prerelease(version))
  const latest = data['dist-tags']?.latest
  return { choices, recommended: latest && stable.includes(latest) ? latest : stable[0],
    release: latest ? data.versions[latest] : undefined }
}

export async function inspectInstallation(dataDir: string, runtime: Manifest) {
  const { readState, releaseRoot } = await import('./runtime-releases.ts')
  const state = existsSync(join(dataDir, 'environment', 'state.json')) ? readState(dataDir) : undefined
  const { active } = await readStorageState(join(dataDir, 'storage-state.json'))
  const backend = active?.profile.backend
  const driver = backend && backend !== 'sqlite' ? builtinPackageName('storage-' + backend) : undefined
  const required: Versions = driver ? { [driver]: 'latest' } : {}
  const pinned = new Set(state?.pinned)
  let previous: Versions = {}
  if (state) {
    try {
      previous = readProject(releaseRoot(dataDir, state.current)).dependencies
    } catch (error) {
      // The repair launcher can be reached with a missing or truncated project.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
    }
    for (const name of pinned) {
      if (!Object.hasOwn(previous, name)) throw new Error('无法确定已锁定的版本，请先恢复原运行环境记录：' + name)
      if (name !== runtimeName) required[name] = previous[name]
      else if (previous[name] !== runtime.version) throw new Error('Runtime 已锁定，请恢复原版本或先在插件市场解除锁定')
    }
  }
  return { required, previous, pinned, external: !!driver, existing: !!(state || active || existsSync(join(dataDir, 'mas.db'))) }
}

export async function installationOptions(root: string, { registry, dataDir }: { registry: string; dataDir: string }) {
  const runtime = installedManifest(root, runtimeName)
  checkRuntime(runtime)
  const { previous, required, pinned, external, existing } = await inspectInstallation(dataDir, runtime)
  const legacy = new Set(previous[runtimeName]
    // 单独更新过的默认插件由新 Runtime 自带，不用再选。
    ? Object.keys(previous).filter(name => name !== runtimeName && !isDefaultPlugin(name)) : await legacyPackages(dataDir))
  for (const name of Object.keys(required)) legacy.add(name)
  const desktop = builtinPackageName('desktop')
  let searchError = ''
  const adapters = await findAdapters(registry, runtime).catch((error: Error) => {
    searchError = error.message
    return new Set<string>()
  })
  const rows = await Promise.all(Array.from(new Set([desktop, ...adapters, ...legacy]), async name => {
    const item = { name, title: name === desktop ? '桌面强化' : name, legacy: legacy.has(name), pinned: pinned.has(name),
      required: Object.hasOwn(required, name), selected: legacy.has(name) || name === desktop && !previous[runtimeName] }
    try {
      const { release, ...result } = await getPluginOptions(registry, name, runtime)
      // 没装过的专项只列仍在发布、未隐藏、清单声明为专项的。
      if (adapters.has(name) && !item.legacy && (release?.deprecated || release?.mas?.hidden === true
        || release?.mas?.category !== 'adapter')) return []
      if (name.startsWith(adapterPrefix)) item.title = release?.mas?.description?.zh || release?.description || name
      if (item.pinned) result.choices = result.choices.filter(version => version === previous[name])
      if (result.choices.includes(previous[name])) result.recommended = previous[name]
      return [{ ...item, ...result }]
    } catch (error) {
      return [{ ...item, choices: [], error: (error as Error).message }]
    }
  }))
  const plugins = rows.flat()
  // 专项清单读不到时照常安装，只在列表里说明原因。
  if (searchError) plugins.push({ name: '', title: '专项适配', legacy: false, pinned: false, required: false, selected: false,
    choices: [], error: `没有读到专项清单（${searchError}），安装完成后可到插件市场安装` })
  return { plugins, external, existing: existing || !!legacy.size }
}
