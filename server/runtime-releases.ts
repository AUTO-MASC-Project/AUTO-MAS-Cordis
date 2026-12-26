import { randomUUID, createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { builtinPluginId } from './builtin-sources.ts'
import { assertPackage, assertPlugin, checkRuntime, compatible, installedManifest, npmManifest, readProject, registryUrl,
  requiredServices, runNpm, runtimeName, verifyEnvironment, type Versions } from './environment-install.ts'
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

async function lockTree(root: string) {
  return JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8')).packages as
    Record<string, { version?: string; peerDependencies?: Versions }>
}

export function environmentManager(data: string, version: string, restart: () => void, protectedDriver?: string,
  hasService: (name: string) => boolean = () => true) {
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
      let staging: string | undefined
      try {
        registry = registryUrl(registry || state.registry || 'https://registry.npmjs.org/')
        const manifest = readProject(active)
        const requests: Versions = {}
        for (const [name, value] of Object.entries(changes)) {
          assertPackage(name, value)
          if (pinned.has(name) && value !== before[name]) throw new Error(name + ' 已锁定，请先解锁')
          if (value === null) {
            if (name === runtimeName || protectedDriver && builtinPluginId(name) === protectedDriver) {
              throw new Error('不能卸载 Runtime 或正在使用的数据库驱动')
            }
            delete manifest.dependencies[name]
          } else requests[name] = value
        }
        const root = await mkdtemp(join(data, 'environment', 'releases', 'npm-'))
        staging = root
        await writeFile(join(root, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
        await copyFile(join(active, 'package-lock.json'), join(root, 'package-lock.json'))
        const target = requests[runtimeName] ? await npmManifest(root, registry, runtimeName, requests[runtimeName])
          : installedManifest(active, runtimeName)
        checkRuntime(target)
        if (requests[runtimeName]) requests[runtimeName] = target.version
        if (target.version !== version) {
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
            report.warnings.push(name + ' ' + before[name] + ' 与目标版本不兼容，需同时更新。若最新版不兼容，请指定兼容版本。')
          }
        }
        if (report.errors.length) return report
        await runNpm(root, registry, 'plan', requests)
        const after = readProject(root).dependencies
        const tree = await lockTree(root)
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
          if (before[name] === after[name]) continue
          if (pinned.has(name)) throw new Error(name + ' 已锁定，请先解锁')
          const cascade = !Object.hasOwn(changes, name)
          report.changes.push({ name, before: before[name], after: after[name], reason: cascade ? '兼容性联动' : undefined })
          if (before[name] && after[name] && semver.lt(after[name], before[name])) report.warnings.push(name + ' 将降级到 ' + after[name])
          if (name !== runtimeName && after[name]) plugins.push(name)
        }
        // npm's lockfile does not include custom plugin ABI metadata.
        for (let offset = 0; offset < plugins.length; offset += 4) {
          const checks = await Promise.allSettled(plugins.slice(offset, offset + 4).map(async name => {
            const plugin = await npmManifest(root, registry, name, after[name])
            assertPlugin(plugin, target)
            const missing = requiredServices(plugin).filter(service => !hasService(service))
            // Another plugin in the same plan may provide it, and the plugin only waits until someone does.
            if (missing.length) report.warnings.push(`${name} 需要服务 ${missing.join('、')}，当前没有已启用的插件提供。安装并启用提供方后，该插件才会工作。`)
          }))
          for (const check of checks) if (check.status === 'rejected') report.errors.push(check.reason.message)
        }
        if (report.errors.length) return report
        const prior = await lockTree(active)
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
      return { managed: !!project, version, packages: { ...project?.dependencies }, pinned: [...state?.pinned ?? []],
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
        await runNpm(selected.root, selected.registry, 'ci')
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
