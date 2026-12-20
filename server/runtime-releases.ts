import { randomUUID, createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { builtinPluginId } from './builtin-sources.ts'
import { assertPackage, checkRuntime, compatible, installedManifest, readProject, registryUrl, resolvePlugin,
  runNpm, runtimeName, verifyEnvironment, writeProject, type Manifest, type Versions } from './environment-install.ts'
import semver from 'semver'

type State = { format: 1; current: string; previous?: string; pending?: string; pinned?: string[]; registry?: string; failed?: string }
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
type Plan = { id: string; registry: string; root: string; dependencies: Versions; fingerprint: string; lock: string }
const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const fingerprint = (data: string, root: string) =>
  [stateFile(data), join(root, 'package.json'), join(root, 'package-lock.json')].map(digest).join(':')

async function targetRuntime(registry: string, version: string) {
  const response = await fetch(new URL('@auto-mas%2fruntime/' + version, registry), { signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new Error('不能读取 Runtime ' + version + ' 的版本信息，HTTP ' + response.status)
  const target = await response.json() as Manifest
  if (!semver.valid(target.version) || version !== 'latest' && target.version !== version) throw new Error('Runtime 版本与请求不一致')
  checkRuntime(target)
  return target
}

export function environmentManager(data: string, version: string, restart: () => void, protectedDriver?: string) {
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
  async function previewEnvironment(changes: Record<string, string | null>, registry: string): Promise<Preview> {
    return exclusive(async () => {
      const state = editable()
      await discard()
      const report: Preview = { id: randomUUID(), changes: [], warnings: [], errors: [] }
      const expected = fingerprint(data, project!.root)
      const before = project!.dependencies
      const after = { ...before }
      const pinned = new Set(state.pinned)
      let root: string | undefined
      try {
        registry = registryUrl(registry || state.registry || 'https://registry.npmjs.org/')
        for (const [name, value] of Object.entries(changes)) {
          assertPackage(name, value)
          if (pinned.has(name) && value !== before[name]) throw new Error(name + ' 已锁定，请先解锁')
          if (value === null) {
            if (name === runtimeName || protectedDriver && builtinPluginId(name) === protectedDriver) throw new Error('不能卸载 Runtime 或正在使用的数据库驱动')
            delete after[name]
          } else after[name] = value
        }
        const target = changes[runtimeName] ? await targetRuntime(registry, after[runtimeName]) : installedManifest(project!.root, runtimeName)
        after[runtimeName] = target.version
        if (target.version !== version) {
          report.warnings.push('将重启 Runtime。请先备份数据目录及外部数据库，切回旧程序不会撤销数据迁移。')
        }
        for (const [name, requested] of Object.entries(after)) {
          if (name === runtimeName) continue
          try {
            const old = before[name] && installedManifest(project!.root, name)
            const cascade = old && !compatible(old, target)
            if (cascade && pinned.has(name)) throw new Error(name + ' 已锁定且与目标 Runtime 不兼容')
            const requestedVersion = cascade && !Object.hasOwn(changes, name) ? 'latest' : requested
            const next = old && requestedVersion === before[name] && !cascade
              ? old : await resolvePlugin(registry, name, requestedVersion, target)
            if (!next.peerDependencies?.[runtimeName]) report.warnings.push(name + ' 未声明 Runtime 兼容范围，需人工核实')
            after[name] = next.version
            if (cascade) report.warnings.push(name + ' ' + before[name] + ' 与目标版本不兼容，需同时更新到 ' + next.version)
            if (old && semver.lt(next.version, old.version)) report.warnings.push(name + ' 将降级到 ' + next.version)
          } catch (error) { report.errors.push((error as Error).message) }
        }
        for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
          if (before[name] !== after[name]) report.changes.push({ name, before: before[name], after: after[name],
            reason: !Object.hasOwn(changes, name) ? '兼容性联动' : undefined })
        }
        if (report.errors.length || !report.changes.length) return report
        const parent = join(data, 'environment', 'releases')
        root = await mkdtemp(join(parent, 'npm-'))
        await writeProject(root, after)
        await copyFile(join(project!.root, 'package-lock.json'), join(root, 'package-lock.json'))
        await runNpm(root, registry, 'plan')
        const lock = join(root, 'package-lock.json')
        const tree = JSON.parse(await readFile(lock, 'utf8')).packages
        for (const [name, requested] of Object.entries(after)) {
          if (tree['node_modules/' + name]?.version !== requested) throw new Error(name + ' 未解析出目标版本')
        }
        const priorTree = JSON.parse(await readFile(join(project!.root, 'package-lock.json'), 'utf8')).packages
        for (const key of new Set([...Object.keys(priorTree), ...Object.keys(tree)])) {
          const name = key.replace(/^node_modules\//u, '')
          if (!name.startsWith('@auto-mas/') || before[name] || after[name]) continue
          if (tree[key]?.version !== priorTree[key]?.version) report.changes.push({ name,
            before: priorTree[key]?.version, after: tree[key]?.version, reason: 'Runtime 依赖' })
        }
        plan = { id: report.id, registry, root, dependencies: after, fingerprint: expected, lock: digest(lock) }
      } catch (error) {
        report.errors.push((error as Error).message)
        if (root) await rm(root, { recursive: true, force: true })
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
          if (fingerprint(data, project!.root) !== p.fingerprint || digest(join(p.root, 'package-lock.json')) !== p.lock ||
            JSON.stringify(readProject(p.root).dependencies) !== JSON.stringify(p.dependencies)) throw new Error('环境或锁文件已变化，请重新预检')
        }
        validate(selected)
        await runNpm(selected.root, selected.registry, 'ci')
        validate(selected)
        verifyEnvironment(selected.root, selected.dependencies)
        const pending = basename(selected.root)
        writeState(data, { ...state, pending, registry: selected.registry })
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
        writeState(data, { ...state, pending: state.previous })
        restart()
        return { message: '空闲时切回上一套程序。数据库及用户配置不会回退。' }
      })
    },
    discard,
    busy: () => busy,
  }
}
