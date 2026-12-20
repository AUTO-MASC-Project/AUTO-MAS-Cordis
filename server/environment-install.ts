import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import semver from 'semver'
import { readStorageState, prepareStorageProfile, defaultStorageProfile } from './storage-config.ts'
import { generationPath } from './storage-sqlite.ts'
import { builtinPackageName, builtinPluginId, defaultPluginIds } from './builtin-sources.ts'

export const runtimeName = '@auto-mas/runtime'
export const launcherProtocol = 2
export type Versions = Record<string, string>
export type Manifest = {
  name: string; version: string; engines?: { node?: string }; dependencies?: Versions
  peerDependencies?: Versions; autoMasRuntime?: { launcher?: number; adapters?: { name: string; title: string }[] }
  autoMas?: { id?: string; abi?: number }; keywords?: string[]
}

export function registryUrl(value: string) {
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash ||
    !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) {
    throw new Error('npm 源必须使用 HTTPS 或本机回环地址，且不包含凭据或查询参数')
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

export function assertPackage(name: string, version: string | null) {
  if (!/^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/u.test(name) || name.length > 214 ||
      Object.hasOwn(Object.prototype, name)) throw new Error('无效的 npm 包名 ' + name)
  if (version !== null && version !== 'latest' && (typeof version !== 'string' || semver.valid(version) !== version)) {
    throw new Error(name + ' 需要确切版本号或 latest')
  }
  const id = builtinPluginId(name)
  if (id && (defaultPluginIds.has(id) || builtinPackageName(id) !== name)) {
    throw new Error(name + ' 由 Runtime 统一管理或已更名')
  }
}

export function readProject(root: string): { dependencies: Versions; private: boolean } {
  const project = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  if (!project.private || !project.dependencies?.[runtimeName]) throw new Error('需要包含 Runtime 的独立私有 npm 项目')
  for (const [name, version] of Object.entries<string>(project.dependencies)) {
    assertPackage(name, version)
    if (!version || version === 'latest') throw new Error('运行环境必须记录精确版本 ' + name)
  }
  return project
}

export function installedManifest(root: string, name: string): Manifest {
  const manifest = JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8'))
  if (manifest.name !== name || !semver.valid(manifest.version)) throw new Error(name + ' 的安装清单不匹配')
  return manifest
}

export function checkRuntime(manifest: Manifest) {
  if (manifest.name !== runtimeName || manifest.autoMasRuntime?.launcher !== launcherProtocol) {
    throw new Error('目标 Runtime 的启动协议不兼容，请检查 Desktop 或启动器版本')
  }
  if (manifest.engines?.node && !semver.satisfies(process.versions.node, manifest.engines.node)) {
    throw new Error('目标 Runtime 需要 Node.js ' + manifest.engines.node + '，当前为 ' + process.versions.node)
  }
}

export function compatible(plugin: Manifest, runtime: Manifest) {
  const peers = plugin.peerDependencies ?? {}
  const sdk = runtime.dependencies?.['@auto-mas/plugin-sdk']
  return (!peers[runtimeName] || semver.satisfies(runtime.version, peers[runtimeName])) &&
    (!peers['@auto-mas/plugin-sdk'] || !!sdk && !!semver.validRange(sdk) && !!semver.validRange(peers['@auto-mas/plugin-sdk']) &&
      semver.intersects(sdk, peers['@auto-mas/plugin-sdk'])) &&
    (!plugin.engines?.node || semver.satisfies(process.versions.node, plugin.engines.node)) &&
    (!plugin.autoMas || plugin.autoMas.abi === 1)
}

export function isCompatiblePlugin(plugin: Manifest, runtime: Manifest) {
  const id = builtinPluginId(plugin.name)
  const recognized = id ? plugin.autoMas?.id === id && !!plugin.peerDependencies?.[runtimeName]
    : plugin.name.split('/').at(-1)?.startsWith('auto-mas-plugin-') ||
      plugin.keywords?.includes('auto-mas-plugin') || plugin.keywords?.includes('cordis-mas-plugin')
  return !!recognized && compatible(plugin, runtime)
}

export function assertPlugin(plugin: Manifest, runtime: Manifest) {
  if (!isCompatiblePlugin(plugin, runtime)) {
    throw new Error(plugin.name + '@' + plugin.version + ' 未声明有效的插件身份或与目标 Runtime 不兼容')
  }
}

export function npmCli() {
  const bin = dirname(process.execPath)
  const candidates = [process.env.MAS_NPM_CLI, process.env.npm_execpath,
    join(bin, 'node_modules/npm/bin/npm-cli.js'), join(bin, '../lib/node_modules/npm/bin/npm-cli.js'),
    join(bin, '../share/nodejs/npm/bin/npm-cli.js')]
  const path = candidates.find(item => item && /[\\/]npm-cli\.js$/u.test(item) && existsSync(item))
  if (!path) throw new Error('找不到 npm-cli.js，请设置 MAS_NPM_CLI')
  return resolve(path)
}

async function npm(root: string, registry: string, args: string[], signal?: AbortSignal) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^(npm_config_|MAS_(TOKEN|API_TOKEN))/i.test(key)) delete env[key]
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [npmCli(), '--prefix', root, '--registry', registryUrl(registry),
      '--userconfig=' + join(root, '.user-npmrc'), '--globalconfig=' + join(root, '.global-npmrc'),
      '--strict-peer-deps', '--legacy-peer-deps=false', '--ignore-scripts', '--engine-strict', '--no-fund', '--no-audit',
      '--no-progress', '--loglevel=error', '--package-lock=true', '--force=false', '--workspaces=false', '--include=optional', ...args],
    { cwd: root, windowsHide: true, signal, timeout: 15 * 60_000, maxBuffer: 4 * 1024 * 1024, env })
    return stdout
  } catch (error) {
    const message = String((error as { stderr?: string }).stderr || (error as Error).message)
    // Retain the conflict at the end of long peer reports. npm's suggestions
    // to bypass strict checks and local log paths are not actionable in the UI.
    const details = message.split(/^npm (?:error|ERR!) (?:Fix the upstream|A complete log|For a full report)/imu, 1)[0].trim()
    const reason = details.length <= 3000 ? details : details.slice(0, 900) + '\n…\n' + details.slice(-2000)
    throw new Error('npm 依赖处理失败\n' + reason)
  }
}

export async function runNpm(root: string, registry: string, action: 'plan' | 'ci' | 'install', requests: Versions = {}, signal?: AbortSignal) {
  if (action === 'ci') return npm(root, registry, ['ci'])
  const specs = Object.entries(requests).map(([name, version]) => {
    if (!version) throw new Error('需要指定安装版本 ' + name)
    assertPackage(name, version)
    return name + '@' + version
  })
  return npm(root, registry, ['install', '--save-exact', ...(action === 'plan' ? ['--package-lock-only'] : []), ...specs], signal)
}

// npm resolves tags and exact versions. Only read the fields used for host protocol and plugin identity checks.
export async function npmManifest(root: string, registry: string, name: string, version: string): Promise<Manifest> {
  assertPackage(name, version)
  const result = await npm(root, registry, ['view', name + '@' + version, '--json',
    'name', 'version', 'engines', 'dependencies', 'peerDependencies', 'autoMasRuntime', 'autoMas', 'keywords'])
  const manifest = JSON.parse(result) as Manifest
  if (manifest.name !== name || !semver.valid(manifest.version) || version !== 'latest' && manifest.version !== version) {
    throw new Error(name + ' 版本信息与请求不一致')
  }
  return manifest
}

export async function writeProject(root: string, dependencies: Versions) {
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'masc-environment', private: true, dependencies }, null, 2) + '\n')
}

// Resolve shared services from their consumer, including nested npm layouts.
// Do not accept packages leaking in from a parent workspace or NODE_PATH.
export function dependencyRoot(root: string, consumer: string, name: string) {
  const req = createRequire(join(consumer, 'package.json'))
  for (const base of req.resolve.paths(name) ?? []) {
    const dir = join(base, name)
    const path = relative(root, dir)
    if (isAbsolute(path) || path.startsWith('..')) continue
    if (existsSync(join(dir, 'package.json'))) return dir
  }
  throw new Error(consumer + ' 无法解析依赖 ' + name)
}

export function verifyEnvironment(root: string, dependencies: Versions) {
  const runtime = installedManifest(root, runtimeName)
  checkRuntime(runtime)
  const host = join(root, 'node_modules', runtimeName)
  const consumers = new Map<string, string>()
  for (const name of Object.keys(runtime.dependencies ?? {})) {
    if (builtinPluginId(name)) consumers.set(name, dependencyRoot(root, host, name))
  }
  for (const [name, version] of Object.entries(dependencies)) {
    const manifest = installedManifest(root, name)
    if (manifest.version !== version) throw new Error(name + ' 实际版本与预检不一致')
    if (name !== runtimeName) consumers.set(name, join(root, 'node_modules', name))
  }
  for (const [name, consumer] of consumers) {
    const manifest = JSON.parse(readFileSync(join(consumer, 'package.json'), 'utf8')) as Manifest
    if (manifest.name !== name) throw new Error(name + ' 的安装清单不匹配')
    assertPlugin(manifest, runtime)
    for (const shared of [runtimeName, 'cordis', '@auto-mas/plugin-sdk', 'schemastery']) {
      if (!manifest.peerDependencies?.[shared]) continue
      const expected = shared === runtimeName ? host : dependencyRoot(root, host, shared)
      if (dependencyRoot(root, consumer, shared) !== expected) throw new Error(name + ' 未共享宿主的 ' + shared)
    }
  }
}

export async function installationOptions(root: string, options: { registry: string; dataDir: string }) {
  return (await import('./environment-options.ts')).installationOptions(root, options)
}

// Invoked in a new, inactive npm project after Desktop has installed only the selected Runtime.
export async function installEnvironment(root: string, options: {
  registry: string; packages: Versions; dataDir: string; signal?: AbortSignal; onProgress?: (message: string) => void
}) {
  const registry = registryUrl(options.registry)
  const runtime = installedManifest(root, runtimeName)
  checkRuntime(runtime)
  if (Object.hasOwn(options.packages, runtimeName)) throw new Error('请单独选择 Runtime 版本')
  const { inspectInstallation } = await import('./environment-options.ts')
  const { required } = await inspectInstallation(options.dataDir, runtime)
  for (const [name, version] of Object.entries(required)) {
    if (version !== 'latest' && options.packages[name] && options.packages[name] !== version) {
      throw new Error(name + ' 已锁定为 ' + version)
    }
  }
  const requests = { ...required, ...options.packages }
  options.onProgress?.('正在用 npm 安装并验证依赖')
  // A retry may have a different selection after an earlier failed validation.
  await writeProject(root, { [runtimeName]: runtime.version })
  await runNpm(root, registry, 'install', requests, options.signal)
  const { dependencies } = readProject(root)
  if (dependencies[runtimeName] !== runtime.version) throw new Error('安装过程中 Runtime 版本发生变化')
  verifyEnvironment(root, dependencies)
  return dependencies
}

export async function legacyPackages(dataDir: string): Promise<string[]> {
  const { active } = await readStorageState(join(dataDir, 'storage-state.json'))
  const backend = active?.profile.backend
  const packages = new Set<string>()
  if (backend && backend !== 'sqlite') {
    packages.add(builtinPackageName('storage-' + backend))
  }
  const sqlite = prepareStorageProfile(dataDir, defaultStorageProfile(), process.env)
  const file = generationPath(String(sqlite.options.path), active?.generation ?? 'legacy')
  if (existsSync(file) && (!backend || backend === 'sqlite')) {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      for (const { collection, id, value } of db.prepare("SELECT collection,id,value FROM entries WHERE collection IN ('builtin-releases','external-plugins')").all()) {
        const key = String(id)
        if (collection === 'builtin-releases' && builtinPluginId(builtinPackageName(key)) === key && !defaultPluginIds.has(key)) {
          packages.add(builtinPackageName(key))
        } else if (collection === 'external-plugins' && key.startsWith('npm:') && JSON.parse(String(value)).source?.startsWith('market/')) {
          const name = key.slice(4)
          assertPackage(name, 'latest')
          packages.add(name)
        }
      }
    } finally { db.close() }
  }
  return [...packages]
}
