import { randomUUID, createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { builtinPluginId } from './builtin-sources.ts'
import { assertPackage, assertPlugin, checkRuntime, compatible, dropPackages, incompatibility, installedManifest, isDefaultPlugin,
  npmManifest, readProject, registryUrl, requiredServices, runNpm, runtimeName, verifyEnvironment, type Manifest,
  type Versions } from './environment-install.ts'
import type { NetworkClient } from './network.ts'
import semver from 'semver'

type State = { format: 1; current: string; previous?: string; pending?: string; pinned?: string[]; registry?: string;
  previousRegistry?: string; pendingRegistry?: string; failed?: string }
const stateFile = (data: string) => join(data, 'environment', 'state.json')
export function releaseRoot(data: string, id: string) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/u.test(id)) throw new Error('运行环境标识无效')
  return resolve(data, 'environment', 'releases', id)
}

export function readState(data: string): State {
  const state = JSON.parse(readFileSync(stateFile(data), 'utf8'))
  if (state.format !== 1 || !state.current) throw new Error('运行环境记录不完整')
  for (const id of [state.current, state.pending, state.previous]) if (id !== undefined) releaseRoot(data, id)
  return state
}

export function writeState(data: string, state: State) {
  const path = stateFile(data)
  const temp = path + '.' + randomUUID() + '.tmp'
  writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
  renameSync(temp, path)
}

export function settleCandidate(data: string, current: string, id: string, success: boolean) {
  const state = readState(data)
  if (state.current !== current || state.pending !== id) throw new Error('待切换环境已发生变化')
  writeState(data, { ...state, current: success ? id : current, previous: success ? current : state.previous,
    registry: success ? state.pendingRegistry ?? state.registry : state.registry,
    previousRegistry: success ? state.registry : state.previousRegistry, pendingRegistry: undefined,
    pending: undefined, failed: success ? undefined : id })
}

export function activeProject(data: string) {
  if (!process.env.MAS_ENVIRONMENT_ROOT) return
  const state = readState(data)
  const root = resolve(process.env.MAS_ENVIRONMENT_ROOT)
  const expected = process.env.MAS_RUNTIME_CANDIDATE === '1' && state.pending || state.current
  if (releaseRoot(data, expected) !== root) throw new Error('运行环境与启动记录不一致')
  return { root, dependencies: readProject(root).dependencies }
}

type Change = { name: string; before?: string; after?: string; reason?: string }
type Preview = { id: string; changes: Change[]; warnings: string[]; errors: string[] }
type Plan = { id: string; registry: string; root: string; dependencies: Versions; fingerprint: string; candidate: string }
const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const fingerprint = (data: string, root: string) =>
  [stateFile(data), join(root, 'package.json'), join(root, 'package-lock.json')].map(digest).join(':')

const projectDigest = (root: string) => ['package.json', 'package-lock.json'].map(file => digest(join(root, file))).join(':')

type LockTree = Record<string, { version?: string; peerDependencies?: Versions }>
async function lockTree(root: string): Promise<LockTree> {
  return JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8')).packages
}

/** The version that runs: the direct dependency, or for a default plugin the copy the Runtime resolves. */
function activeVersion(tree: LockTree, direct: Versions, name: string) {
  if (Object.hasOwn(direct, name) || !isDefaultPlugin(name)) return direct[name]
  return (tree[`node_modules/${runtimeName}/node_modules/${name}`] ?? tree['node_modules/' + name])?.version
}

export function environmentManager(data: string, version: string, restart: () => void, protectedDriver?: string,
  hasService: (name: string) => boolean = () => true, network: () => NetworkClient['npm'] | undefined = () => undefined) {
  const project = activeProject(data)
  let plan: Plan | undefined
  let busy = false
  async function exclusive<T>(action: () => Promise<T>) {
    if (busy) throw new Error('正在处理其他环境变更')
    busy = true
    try { return await action() } finally { busy = false }
  }
  function editable() {
    if (!project) throw new Error('此实例不由 npm 环境管理，请从 Desktop 或受管命令行启动')
    const state = readState(data)
    if (state.pending || releaseRoot(data, state.current) !== project.root) throw new Error('环境已变更，请先重启')
    return state
  }
  async function discard() {
    const prior = plan
    plan = undefined
    if (prior) await rm(prior.root, { recursive: true, force: true })
  }
  async function previewEnvironment(changes: Record<string, string | null>, registry: string,
    options: { dryRun?: boolean } = {}): Promise<Preview> {
    return exclusive(async () => {
      const state = editable()
      const report: Preview = { id: randomUUID(), changes: [], warnings: [], errors: [] }
      const active = project!.root
      const expected = fingerprint(data, active)
      const before = project!.dependencies
      const pinned = new Set(state.pinned)
      const env = network()?.env()
      let staging: string | undefined
      try {
        registry = registryUrl(registry || network()?.registry().registry || state.registry || 'https://registry.npmjs.org/')
        const manifest = readProject(active)
        const requests: Versions = {}
        const removed: string[] = []
        for (const [name, value] of Object.entries(changes)) {
          assertPackage(name, value)
          if (pinned.has(name) && value !== before[name]) throw new Error(name + ' 已锁定，请先解锁')
          if (value === null) {
            if (isDefaultPlugin(name)) throw new Error(name + ' 是 Runtime 的必需依赖，不能卸载')
            if (name === runtimeName || protectedDriver && builtinPluginId(name) === protectedDriver) {
              throw new Error('不能卸载 Runtime 或正在使用的数据库驱动')
            }
            delete manifest.dependencies[name]
            if (Object.hasOwn(before, name)) removed.push(name)
          } else requests[name] = value
        }
        const root = await mkdtemp(join(data, 'environment', 'releases', 'npm-'))
        staging = root
        await copyFile(join(active, 'package.json'), join(root, 'package.json'))
        await copyFile(join(active, 'package-lock.json'), join(root, 'package-lock.json'))
        const target = requests[runtimeName] ? await npmManifest(root, registry, runtimeName, requests[runtimeName], env)
          : installedManifest(active, runtimeName)
        checkRuntime(target)
        if (requests[runtimeName]) requests[runtimeName] = target.version
        const joined = new Set<string>()
        if (target.version !== version) {
          // 单独更新过的默认插件交还给新 Runtime：锁文件里的版本仍符合它的依赖范围就保留，否则换成它要求的版本。
          for (const name of Object.keys(manifest.dependencies)) {
            if (!isDefaultPlugin(name) || pinned.has(name) || Object.hasOwn(requests, name)) continue
            delete manifest.dependencies[name]
            removed.push(name)
          }
          report.warnings.push('将重启 Runtime。请先备份数据目录及外部数据库，切回旧程序不会撤销数据迁移。')
          // Unlocked direct plugins only join the update when their peer contract would break.
          // Explicit requests, all transitive dependencies and conflicts are resolved by npm.
          for (const name of Object.keys(manifest.dependencies)) {
            if (name === runtimeName || Object.hasOwn(requests, name)) continue
            const old = installedManifest(active, name)
            if (compatible(old, target)) continue
            if (pinned.has(name)) {
              report.errors.push(name + ' 已锁定且与目标 Runtime 不兼容')
              continue
            }
            requests[name] = 'latest'
            joined.add(name)
          }
        }
        if (report.errors.length) return report
        // 这些包得先从锁文件里拿掉，留着的话它们的 peer 要求仍参与下面的解析。
        if (removed.length) await dropPackages(root, registry, removed, env)
        async function inspect(names: string[], check: (name: string) => Promise<void>) {
          for (let offset = 0; offset < names.length; offset += 4) {
            const results = await Promise.allSettled(names.slice(offset, offset + 4).map(check))
            for (const result of results) if (result.status === 'rejected') report.errors.push(result.reason.message)
          }
        }
        // 解析之前先核对要装的版本：交给 npm 只会得到 ERESOLVE，点到的常常是别的插件。
        const manifests = new Map<string, Manifest>()
        await inspect(Object.keys(requests).filter(name => name !== runtimeName), async name => {
          const plugin = await npmManifest(root, registry, name, requests[name]!, env)
          manifests.set(name, plugin)
          const reason = incompatibility(plugin, target)
          if (!reason) {
            if (joined.has(name)) report.warnings.push(`${name} ${before[name]} 与目标版本不兼容，需同时更新到 ${plugin.version}`)
            return
          }
          if (requests[name] !== 'latest') throw new Error(`${name}@${plugin.version} ${reason}`)
          let advice = ''
          if (isDefaultPlugin(name)) advice = '。请同时更新 Runtime，或指定兼容版本'
          else if (Object.hasOwn(before, name) && !compatible(installedManifest(active, name), target)) {
            advice = protectedDriver && builtinPluginId(name) === protectedDriver
              ? '。它是正在使用的数据库驱动，需等兼容版本发布' : '。请卸载该插件，或指定兼容版本'
          }
          throw new Error(`${name} 最新版 ${plugin.version} ${reason}${advice}`)
        })
        if (report.errors.length) return report
        await runNpm(root, registry, 'plan', requests, undefined, env)
        const after = readProject(root).dependencies
        const tree = await lockTree(root)
        const prior = await lockTree(active)
        for (const [name, requested] of Object.entries(requests)) {
          if (!after[name] || requested !== 'latest' && after[name] !== requested) throw new Error(name + ' 未解析出目标版本')
        }
        const plugins: string[] = []
        for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
          const installed = tree['node_modules/' + name]
          if (after[name]) {
            if (installed?.version !== after[name]) throw new Error(name + ' 未按清单锁定')
            if (name !== runtimeName && !installed.peerDependencies?.[runtimeName]) {
              report.warnings.push(name + ' 未声明 Runtime 兼容范围，需人工核实')
            }
          }
          const from = activeVersion(prior, before, name)
          const to = activeVersion(tree, after, name)
          if (from === to) continue
          if (pinned.has(name)) throw new Error(name + ' 已锁定，请先解锁')
          const cascade = !Object.hasOwn(changes, name)
          report.changes.push({ name, before: from, after: to,
            reason: !cascade ? undefined : Object.hasOwn(after, name) ? '兼容性联动' : 'Runtime 依赖' })
          if (from && to && semver.lt(to, from)) report.warnings.push(name + ' 将降级到 ' + to)
          if (name !== runtimeName && after[name]) plugins.push(name)
        }
        // npm's lockfile does not include custom plugin ABI metadata.
        await inspect(plugins, async name => {
          const known = manifests.get(name)
          const plugin = known?.version === after[name] ? known : await npmManifest(root, registry, name, after[name]!, env)
          assertPlugin(plugin, target)
          const missing = requiredServices(plugin).filter(service => !hasService(service))
          // Another plugin in the same plan may provide it, and the plugin only waits until someone does.
          if (missing.length) report.warnings.push(`${name} 需要服务 ${missing.join('、')}，当前没有已启用的插件提供。安装并启用提供方后，该插件才会工作。`)
        })
        if (report.errors.length) return report
        for (const key of new Set([...Object.keys(prior), ...Object.keys(tree)])) {
          const name = key.split('node_modules/').at(-1)!
          if (!name.startsWith('@auto-mas/') || before[name] || after[name]) continue
          if (tree[key]?.version !== prior[key]?.version) report.changes.push({ name,
            before: prior[key]?.version, after: tree[key]?.version, reason: 'Runtime 依赖' })
        }
        if (report.changes.length && !options.dryRun) {
          await discard()
          plan = { id: report.id, registry, root, dependencies: after, fingerprint: expected, candidate: projectDigest(root) }
          staging = undefined
        }
      } catch (error) {
        report.errors.push((error as Error).message)
      } finally {
        if (staging) await rm(staging, { recursive: true, force: true })
      }
      return report
    })
  }

  return {
    environment() {
      const state = project && readState(data)
      return { managed: !!project, version, packages: { ...project?.dependencies },
        /** Default plugins, which come with the Runtime. They can be updated on their own but not uninstalled. */
        defaults: project ? Object.keys(installedManifest(project.root, runtimeName).dependencies ?? {}).filter(isDefaultPlugin) : [], pinned: [...state?.pinned ?? []],
        pending: !!state?.pending, previous: !!state?.previous, registry: state?.registry, failed: state?.failed }
    },
    previewEnvironment,
    async applyEnvironment(id: string) {
      return exclusive(async () => {
        const state = editable()
        const selected = plan
        if (!selected || selected.id !== id) throw new Error('当前预检已失效，请重新预检')
        function validate(p: Plan) {
          if (fingerprint(data, project!.root) !== p.fingerprint || projectDigest(p.root) !== p.candidate) throw new Error('环境或锁文件已变化，请重新预检')
        }
        validate(selected)
        await runNpm(selected.root, selected.registry, 'ci', {}, undefined, network()?.env())
        validate(selected)
        verifyEnvironment(selected.root, selected.dependencies)
        const pending = basename(selected.root)
        writeState(data, { ...state, pending, pendingRegistry: selected.registry })
        plan = undefined
        restart()
        return { message: '环境安装完成，空闲时重启并验证插件。启动失败将恢复原环境。' }
      })
    },
    async pinEnvironment(name: string, pinned: boolean) {
      return exclusive(async () => {
        const state = editable()
        if (!Object.hasOwn(project!.dependencies, name)) throw new Error('只能锁定已安装的直接依赖')
        const names = new Set(state.pinned)
        if (pinned) names.add(name); else names.delete(name)
        writeState(data, { ...state, pinned: [...names] })
        await discard()
      })
    },
    async rollbackEnvironment() {
      return exclusive(async () => {
        const state = editable()
        if (!state.previous) throw new Error('没有上一次运行环境')
        const root = releaseRoot(data, state.previous)
        const deps = readProject(root).dependencies
        verifyEnvironment(root, deps)
        writeState(data, { ...state, pending: state.previous, pendingRegistry: state.previousRegistry })
        restart()
        return { message: '空闲时切回上一套程序。数据库及用户配置不会回退。' }
      })
    },
    discard,
    busy: () => busy,
  }
}
