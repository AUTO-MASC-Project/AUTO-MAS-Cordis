import { existsSync } from 'node:fs'
import { join } from 'node:path'
import semver from 'semver'
import { builtinPackageName } from './builtin-sources.ts'
import { assertPackage, checkRuntime, isCompatiblePlugin, installedManifest, legacyPackages, readProject,
  registryUrl, runtimeName, type Manifest, type Versions } from './environment-install.ts'
import { readStorageState } from './storage-config.ts'

// Only filter the choices presented to users. npm resolves the selected dependency graph.
export async function getPluginOptions(registry: string, name: string, runtime: Manifest) {
  assertPackage(name, 'latest')
  if (name === runtimeName) throw new Error('请单独选择 Runtime 版本')
  const response = await fetch(new URL(name.replace('/', '%2f'), registryUrl(registry)), {
    headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(name + ' 版本查询失败，HTTP ' + response.status)
  const data = await response.json() as {
    name: string; versions: Record<string, Manifest & { deprecated?: string }>; 'dist-tags'?: { latest?: string }
  }
  if (data?.name !== name || !data.versions) throw new Error(name + ' 的 npm 版本清单无效')
  const choices = Object.entries(data.versions).filter(([version, pkg]) => {
    if (pkg?.name !== name || pkg.version !== version || semver.valid(version) !== version || pkg.deprecated) return false
    return isCompatiblePlugin(pkg, runtime)
  }).map(([version]) => version).sort(semver.rcompare)
  const stable = choices.filter(version => !semver.prerelease(version))
  const latest = data['dist-tags']?.latest
  return { choices, recommended: latest && stable.includes(latest) ? latest : stable[0] }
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
    ? Object.keys(previous).filter(name => name !== runtimeName) : await legacyPackages(dataDir))
  for (const name of Object.keys(required)) legacy.add(name)
  const desktop = builtinPackageName('desktop')
  const names = new Map([[desktop, '桌面强化']])
  for (const { name, title } of runtime.autoMasRuntime?.adapters ?? []) names.set(name, title)
  for (const name of legacy) if (!names.has(name)) names.set(name, name)
  const plugins = await Promise.all(Array.from(names, async ([name, title]) => {
    const item = { name, title, legacy: legacy.has(name), pinned: pinned.has(name), required: Object.hasOwn(required, name),
      selected: legacy.has(name) || name === desktop && !previous[runtimeName] }
    try {
      const result = await getPluginOptions(registry, name, runtime)
      if (item.pinned) result.choices = result.choices.filter(version => version === previous[name])
      if (result.choices.includes(previous[name])) result.recommended = previous[name]
      return { ...item, ...result }
    } catch (error) {
      return { ...item, choices: [], error: (error as Error).message }
    }
  }))
  return { plugins, external, existing: existing || !!legacy.size }
}
