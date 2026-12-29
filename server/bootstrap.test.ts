import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { access, copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test, { type TestContext } from 'node:test'
import { AdapterCatalog } from './adapters.ts'
import { Runner, type Script } from './execution.ts'
import { Scheduler, type Queue } from './scheduler.ts'
import { ScriptManager } from './script-manager.ts'
import { startStorage } from './storage-runtime.ts'

async function removeTestDirectory(dataDir: string) {
  const path = await realpath(dataDir)
  assert.equal(dirname(path), await realpath(tmpdir()))
  assert.match(basename(path), /^cordis-bootstrap-/u)
  await rm(path, { recursive: true, force: true })
}

const mainEntry = fileURLToPath(new URL('./main.ts', import.meta.url))

// 新数据目录先要注册超级管理员才能调用接口。注册后可信令牌按管理员访问，测试的请求都带上它。
const token = randomBytes(24).toString('base64url')
const headers = { authorization: `Bearer ${token}` }

/** Every backend a test started, so a directory they share is removed only after all of them have exited. */
// 单独跑时后端几秒就能起来；全套测试并行时几十个后端同时启动，要留足余量。
const startTimeout = 30_000
const testTimeout = 90_000
const started = new WeakMap<TestContext, (() => Promise<void>)[]>()
async function closeStarted(t: TestContext) {
  await Promise.allSettled((started.get(t) ?? []).map(close => close()))
}

async function boot(t: TestContext, hmr = false, headless = false, entry = mainEntry, env: NodeJS.ProcessEnv = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'cordis-bootstrap-'))
  const child = fork(entry, hmr ? ['--hmr'] : [], {
    execArgv: ['--expose-internals'], silent: true,
    env: { ...process.env, MAS_DATA_DIR: dataDir, MAS_HOST: '127.0.0.1', MAS_PORT: '0', MAS_HEADLESS: headless ? '1' : '0', MAS_TOKEN: token, ...env },
  })
  let output = ''
  child.stdout?.on('data', chunk => { output += chunk })
  child.stderr?.on('data', chunk => { output += chunk })
  const exited = once(child, 'exit')
  const drained = Promise.all([once(child.stdout!, 'end'), once(child.stderr!, 'end')])
  // 进程没有按时退出时（比如用例超时），结束整棵进程树，免得删掉目录后留下一直监视它的子进程。
  const killTree = () => {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    else child.kill('SIGKILL')
  }
  const close = async () => {
    if (child.connected) child.disconnect()
    const deadline = setTimeout(killTree, 5_000)
    const [code] = await exited
    clearTimeout(deadline)
    await drained
    assert.equal(code, 0, output)
  }
  started.set(t, [...started.get(t) ?? [], close])
  t.after(async () => {
    try { await close() } finally { await removeTestDirectory(dataDir) }
  })
  const [message] = await Promise.race([
    once(child, 'message', { signal: AbortSignal.timeout(startTimeout) }),
    exited.then(async ([code]) => { await drained; assert.fail(`Backend exited before listening (${code})\n${output}`) }),
  ])
  assert.equal(message.type, 'mas-listening', output)
  const address = `http://127.0.0.1:${message.port}`
  if (!headless) {
    const registered = await fetch(`${address}/api/auth/register`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'Masc-test-Admin-1!' }),
    })
    // 409 表示沿用的数据目录里已经注册过。
    assert(registered.status === 200 || registered.status === 409, await registered.text())
  }
  async function call(kind: 'actions' | 'query', id: string, input = {}, expected = 200) {
    const response = await fetch(`${address}/api/ui/v1/${kind}`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ id, input }),
    })
    const body = await response.json()
    assert.equal(response.status, expected, JSON.stringify(body))
    return expected === 200 ? body.data : body.error
  }
  return { address, dataDir, call, close, output: () => output }
}

async function until(callback: () => Promise<boolean>) {
  for (let attempts = 0; attempts < 400; attempts += 1) {
    if (await callback()) return
    await delay(50)
  }
  assert.fail('The expected update did not arrive')
}

test('the normal backend entry prints official Loader lifecycle logs and protects plugin configuration', { timeout: testTimeout }, async t => {
  const app = await boot(t)
  await until(async () => /loader apply component execution/u.test(app.output()))
  await app.call('actions', 'plugins.save', { id: 'scheduler', config: { checkIntervalMs: 1250 } })
  await until(async () => /loader reload component scheduler/u.test(app.output()))
  await writeFile(join(app.dataDir, 'plugins', 'private.mjs'), `export default { apply(ctx) {
    ctx.logger.warn('lifecycle-private-config'); throw new Error('lifecycle-private-config');
  } }`)
  const extension = await app.call('actions', 'plugins.install', { name: 'private', source: 'private.mjs', trusted: true })
  await app.call('actions', 'plugins.toggle', { id: extension.id, enabled: true }, 400)
  await app.close()
  assert.doesNotMatch(app.output(), /lifecycle-private-config/u)
  assert.match(app.output(), /loader unload component execution/u)
  assert.equal(app.output().match(/\[I\] webui MASuzuran WebUI: .*$/gmu)?.join('\n'), `[I] webui MASuzuran WebUI: ${app.address}`)
})

test('the headless backend binds without announcing an unavailable WebUI', { timeout: testTimeout }, async t => {
  const app = await boot(t, false, true)
  assert.equal((await fetch(`${app.address}/health`)).status, 200)
  assert.equal((await fetch(app.address)).status, 404)
  await app.close()
  assert.doesNotMatch(app.output(), /MASuzuran WebUI:/u)
})

test('the normal and HMR backend entries use the same default database', { timeout: testTimeout }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'cordis-bootstrap-'))
  // Registered before either backend starts, so the shared home goes away even when a start times out.
  t.after(async () => {
    try { await closeStarted(t) } finally { await removeTestDirectory(home) }
  })
  const env = { HOME: home, USERPROFILE: home, MAS_DATA_DIR: '' }
  const normal = await boot(t, false, false, mainEntry, env)
  assert.equal((await normal.call('query', 'plugins.detail', { id: 'hmr' })).enabled, false)
  assert.doesNotMatch(normal.output(), /hmr Watching plugin modules/u)
  await normal.call('actions', 'plugins.toggle', { id: 'hmr', enabled: true })
  await until(async () => /\[I\] hmr Watching plugin modules/u.test(normal.output()))
  await normal.call('actions', 'plugins.toggle', { id: 'hmr', enabled: false })
  const script = await normal.call('actions', 'scripts.create', { name: 'Existing configuration', command: process.execPath })
  await normal.close()
  const development = await boot(t, true, false, mainEntry, env)
  assert.equal((await development.call('query', 'plugins.detail', { id: 'hmr' })).enabled, true)
  await until(async () => /\[I\] hmr Watching plugin modules/u.test(development.output()))
  const records = await development.call('query', 'scripts.list')
  assert.deepEqual(records.map((record: { id: string }) => record.id), [script.id])
})

test('saving built-in plugin sources updates the live UI and preserves storage and authentication', { timeout: testTimeout }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cordis-bootstrap-'))
  const source = fileURLToPath(new URL('../', import.meta.url))
  await cp(join(source, 'server'), join(root, 'server'), { recursive: true })
  await copyFile(join(source, 'package.json'), join(root, 'package.json'))
  await symlink(join(source, 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  // 从源码运行时，宿主在 ../packages/ 和 ../dist/official-plugins/ 里找内置和官方插件包。
  await symlink(join(source, 'packages'), join(root, 'packages'), process.platform === 'win32' ? 'junction' : 'dir')
  await mkdir(join(root, 'dist'))
  await symlink(join(source, 'dist', 'official-plugins'), join(root, 'dist', 'official-plugins'), process.platform === 'win32' ? 'junction' : 'dir')
  const app = await boot(t, true, false, join(root, 'server', 'main.ts'))
  t.after(async () => {
    try { await app.close() } finally { await removeTestDirectory(root) }
  })
  const pages = async () => {
    const response = await fetch(`${app.address}/api/ui/v1/pages`, { headers })
    return response.ok ? (await response.json()).pages : []
  }
  const scheduler = async () => (await pages()).find((page: { id: string }) => page.id === 'queues')
  assert.equal((await scheduler()).title, '调度中心')
  const script = await app.call('actions', 'scripts.create', { name: 'Survives HMR', command: process.execPath })
  const sourcePath = join(root, 'server', 'run-pages.ts')
  const original = await readFile(sourcePath, 'utf8')
  await writeFile(sourcePath, original.replace("title: '调度中心'", "title: '热更新后的调度'"))
  await until(async () => (await scheduler())?.title === '热更新后的调度')
  assert.equal((await app.call('query', 'scripts.list'))[0].id, script.id)

  const credentials = { username: 'hmr-test', password: 'hmr-test-password' }
  await app.call('actions', 'plugins.save', { id: 'auth', config: credentials })
  await app.call('actions', 'plugins.toggle', { id: 'auth', enabled: true })
  const login = await fetch(`${app.address}/api/auth`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials),
  })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]
  const authPath = join(root, 'server', 'builtin-plugins', 'auth.ts')
  const authSource = await readFile(authPath, 'utf8')
  await writeFile(authPath, authSource.replace("name: '控制台认证'", "name: '热更新后的认证'"))
  await until(async () => {
    assert.equal((await fetch(`${app.address}/api/ui/v1/pages`)).status, 401)
    const detail = await fetch(`${app.address}/api/ui/v1/query`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ id: 'plugins.detail', input: { id: 'auth' } }),
    })
    assert.equal(detail.status, 200)
    return (await detail.json()).data.name === '热更新后的认证'
  })
  assert.equal(app.output().match(/\[I\] webui MASuzuran WebUI:/gu)?.length, 1)
})

test('Cordis HMR replaces local and nested plugin dependencies after active runs', { timeout: testTimeout }, async t => {
  const app = await boot(t, true)
  const plugins = join(app.dataDir, 'plugins')
  // plugins/market/ 留给插件市场管理的 npm 包，这里用另一个子目录验证嵌套模块的依赖。
  await mkdir(join(plugins, 'nested'))
  const module = (query: string, expression: string) => `export default { inject: ['mas.ui'], apply(ctx) {
    ctx.get('mas.ui').scope(ctx, undefined, { '${query}': () => ${expression} });
  } }`
  await writeFile(join(plugins, 'value.mts'), 'export const version: number = 1')
  await writeFile(join(plugins, 'sample.mts'), `import { version } from './value.mts'; ${module('hmr.local', 'version')}`)
  const local = await app.call('actions', 'plugins.install', { name: 'sample', source: 'sample.mts', trusted: true })
  await app.call('actions', 'plugins.toggle', { id: local.id, enabled: true })
  assert.equal(await app.call('query', 'hmr.local'), 1)
  await writeFile(join(plugins, 'nested', 'version.json'), '{"version":1}')
  await writeFile(join(plugins, 'nested', 'sample.mjs'), `import data from './version.json' with { type: 'json' }; ${module('hmr.nested', 'data.version')}`)
  const nested = await app.call('actions', 'plugins.install', { name: 'nested sample', source: 'nested/sample.mjs', trusted: true })
  await app.call('actions', 'plugins.toggle', { id: nested.id, enabled: true })
  assert.equal(await app.call('query', 'hmr.nested'), 1)

  const script = await app.call('actions', 'scripts.create', {
    name: 'HMR busy', command: process.execPath, args: JSON.stringify(['-e', 'setTimeout(() => {}, 30000)']),
  })
  const run = await app.call('actions', 'scripts.run', { id: script.id })
  await writeFile(join(plugins, 'value.mts'), 'export const version: number = 2')
  await writeFile(join(plugins, 'nested', 'version.json'), '{"version":2}')
  await until(async () => /\[I\] hmr Reload deferred while tasks are active/u.test(app.output()))
  assert.equal(await app.call('query', 'hmr.local'), 1)
  assert.equal(await app.call('query', 'hmr.nested'), 1)
  await app.call('actions', 'runs.stop', { id: run.id })
  await until(async () => await app.call('query', 'hmr.local') === 2)
  await until(async () => await app.call('query', 'hmr.nested') === 2)

  await writeFile(join(plugins, 'value.mts'), 'invalid export hmr_private_source')
  await until(async () => /\[W\] hmr A changed module could not be imported/u.test(app.output()))
  assert.equal(await app.call('query', 'hmr.local'), 2)
  assert.doesNotMatch(app.output(), /hmr_private_source/u)
  const reconciled = () => app.output().match(/\[I\] hmr Reconciled /gu)?.length ?? 0
  const previous = reconciled()
  await writeFile(join(plugins, 'value.mts'), 'export const version: number = 3')
  await until(async () => reconciled() > previous)
  await until(async () => await app.call('query', 'hmr.local') === 3)
  await app.call('actions', 'plugins.toggle', { id: 'hmr', enabled: false })
  await writeFile(join(plugins, 'value.mts'), 'export const version: number = 4')
  await delay(450)
  assert.equal(await app.call('query', 'hmr.local'), 3)
  await app.call('actions', 'plugins.toggle', { id: 'hmr', enabled: true })
  await writeFile(join(plugins, 'value.mts'), 'export const version: number = 5')
  await until(async () => await app.call('query', 'hmr.local') === 5)

  const accounts = await app.call('query', 'accounts.list', { scriptId: script.id })
  const workflow = await app.call('actions', 'workflows.save', { workflow: {
    name: 'HMR workflow', revision: 0, enabled: true, program: { revision: 1, variables: [], threads: [{
      id: 'main', trigger: { kind: 'manual' }, body: [{ id: 'node', kind: 'run-script', scriptId: script.id, accountId: accounts[0].id }],
    }] },
  } })
  const flowRun = await app.call('actions', 'workflows.start', { id: workflow.id })
  await until(async () => (await app.call('query', 'workflows.run', { id: flowRun.id })).stepList[0]?.status === 'running')
  const deferred = () => app.output().match(/\[I\] hmr Reload deferred while tasks are active/gu)?.length ?? 0
  const beforeWorkflowEdit = deferred()
  await writeFile(join(plugins, 'value.mts'), 'export const version: number = 6')
  await until(async () => deferred() > beforeWorkflowEdit)
  assert.equal(await app.call('query', 'hmr.local'), 5)
  await app.call('actions', 'workflows.stop', { id: flowRun.id })
  await until(async () => (await app.call('query', 'workflows.run', { id: flowRun.id })).status === 'cancelled')
  await until(async () => await app.call('query', 'hmr.local') === 6)
  await app.close()
  assert.match(app.output(), /\[I\] loader unload component hmr/u)
  assert.match(app.output(), /\[I\] hmr Reconciled \d+ component fiber\(s\)\./u)
  assert.doesNotMatch(app.output(), /^\[Cordis HMR\]/mu)
})

test('HMR rotates a plugin page module URL when only its browser bundle changes', { timeout: testTimeout }, async t => {
  const app = await boot(t, true)
  const plugins = join(app.dataDir, 'plugins')
  const client = join(plugins, 'browser')
  await mkdir(client)
  await writeFile(join(client, 'entry.mjs'), 'export function mount() {}')
  await writeFile(join(client, 'theme.css'), '.test { color: red }')
  await writeFile(join(plugins, 'browser-page.mjs'), `
    import { fileURLToPath } from 'node:url'
    export default { inject: ['mas.ui'], apply(ctx) {
      const ui = ctx.get('mas.ui')
      ui.client(ctx, 'browser-page', {root: fileURLToPath(new URL('./browser/', import.meta.url)), entry: 'entry.mjs'})
      ui.scope(ctx, {id: 'browser-page', title: 'Browser page', view: 'browser-page', components: []})
    } }
  `)
  const plugin = await app.call('actions', 'plugins.install', { name: 'Browser page', source: 'browser-page.mjs', trusted: true })
  await app.call('actions', 'plugins.toggle', { id: plugin.id, enabled: true })
  const descriptor = async () => {
    const response = await fetch(`${app.address}/api/ui/v1/page?path=/browser-page`, { headers })
    return (await response.json()).page
  }
  // Let the module watcher settle the earlier creation of the plugin's Node entry.
  await delay(450)
  const before = (await descriptor()).viewModule
  await writeFile(join(client, 'theme.css'), '.test { color: blue }')
  await until(async () => (await descriptor()).viewModule !== before)
  const after = (await descriptor()).viewModule
  assert.equal((await fetch(app.address + before, { headers })).status, 404)
  assert.match(await (await fetch(app.address + after.replace('entry.mjs', 'theme.css'), { headers })).text(), /color: blue/u)
})

test('a theme JSON can hot-reload through Cordis during a running task', { timeout: testTimeout }, async t => {
  const app = await boot(t, true)
  const plugins = join(app.dataDir, 'plugins')
  const folder = join(plugins, 'theme-fixture')
  await mkdir(folder)
  const manifest = join(folder, 'theme.json')
  const contents = (primary: string) => JSON.stringify({
    schemaVersion: 1, id: 'fixture', label: 'Theme fixture', palettes: { light: { primary } },
  })
  await writeFile(manifest, contents('#224466'))
  await writeFile(join(plugins, 'theme-fixture.mjs'), `
    import { fileURLToPath } from 'node:url'
    export default { inject: ['mas.theme'], apply(ctx) {
      const root = fileURLToPath(new URL('./theme-fixture/', import.meta.url))
      ctx.get('mas.theme').register(ctx, 'theme.json', { root })
    } }
  `)
  const plugin = await app.call('actions', 'plugins.install', { name: 'Theme fixture', source: 'theme-fixture.mjs', trusted: true })
  await app.call('actions', 'plugins.toggle', { id: plugin.id, enabled: true })
  const before = await app.call('actions', 'theme.appearance.save', { themeId: 'fixture', mode: 'light' })
  const script = await app.call('actions', 'scripts.create', { name: 'Theme guard', command: process.execPath,
    args: JSON.stringify(['-e', 'console.log("waiting on theme"); setInterval(() => {}, 1000)']) })
  const { id } = await app.call('actions', 'scripts.run', { id: script.id })
  try {
    await until(async () => (await app.call('query', 'runs.logs', { id })).includes('waiting on theme'))
    await writeFile(manifest, contents('#447722'))
    await until(async () => {
      const response = await fetch(`${app.address}/api/ui/v1/pages`, { headers })
      const { appearance } = await response.json()
      return appearance.revision !== before.revision && appearance.preference.themeId === 'fixture' &&
        appearance.themes.find((theme: { id: string }) => theme.id === 'fixture')?.palettes.light.primary === '#447722'
    })
    assert((await app.call('query', 'runs.active')).some((run: { id: string }) => run.id === id))
  } finally { await app.call('actions', 'runs.stop', { id }) }
})

test('HMR keeps separately exported Config, refreshes details and guards concurrent starts and plugin mutations', { timeout: testTimeout }, async t => {
  const app = await boot(t, true)
  const plugins = join(app.dataDir, 'plugins')
  const entry = join(plugins, 'schema.mjs')
  const source = (version: number, block = '') => `
    import Schema from ${JSON.stringify(import.meta.resolve('schemastery'))};
    ${block}
    export const Config = Schema.object({ label: Schema.string().default('ready'), version${version}: Schema.boolean() });
    export default { inject: ['mas.ui'], provide: ['hmr.version.${version}'], apply(ctx, config) {
      ctx.provide('hmr.version.${version}', ${version});
      ctx.get('mas.ui').scope(ctx, undefined, { 'hmr.config': () => [${version}, config.label] });
    } }`
  await writeFile(entry, source(1))
  const plugin = await app.call('actions', 'plugins.install', { name: 'sample', source: 'schema.mjs', trusted: true })
  await app.call('actions', 'plugins.toggle', { id: plugin.id, enabled: true })
  await app.call('actions', 'plugins.save', { id: plugin.id, config: { label: 'stored' } })
  assert.deepEqual(await app.call('query', 'hmr.config'), [1, 'stored'])
  assert.equal((await app.call('query', 'plugins.detail', { id: plugin.id })).schema.dict.version1.type, 'boolean')

  const script = await app.call('actions', 'scripts.create', { name: 'HMR gate', command: process.execPath, args: '["--version"]' })
  const entered = join(plugins, 'entered.marker')
  const released = join(plugins, 'released.marker')
  await writeFile(entry, source(2, `
    import { access, writeFile } from 'node:fs/promises';
    import { setTimeout } from 'node:timers/promises';
    await writeFile(new URL('./entered.marker', import.meta.url), '');
    for (let tries = 0; tries < 60; tries++) {
      if (await access(new URL('./released.marker', import.meta.url)).then(() => true, () => false)) break;
      await setTimeout(50);
    }`))
  try {
    await until(() => access(entered).then(() => true, () => false))
    assert.match(await app.call('actions', 'scripts.run', { id: script.id }, 400), /热重载/u)
    assert.match(await app.call('actions', 'plugins.toggle', { id: plugin.id, enabled: false }, 400), /插件配置正在更新/u)
  } finally { await writeFile(released, '') }
  await until(async () => (await app.call('query', 'hmr.config'))[0] === 2)
  assert.deepEqual(await app.call('query', 'hmr.config'), [2, 'stored'])
  await until(async () => (await app.call('query', 'plugins.detail', { id: plugin.id })).schema.dict.version2?.type === 'boolean')
  const details = await app.call('query', 'plugins.detail', { id: plugin.id })
  assert.deepEqual(details.provides, ['hmr.version.2'])
  assert.deepEqual(details.dependsOn, ['mas.ui'])
  assert(await app.call('actions', 'scripts.run', { id: script.id }))
  await app.call('actions', 'plugins.toggle', { id: plugin.id, enabled: false })
  await writeFile(entry, source(3))
  await until(async () => (await app.call('query', 'plugins.detail', { id: plugin.id })).schema.dict.version3?.type === 'boolean')
  await app.call('actions', 'plugins.toggle', { id: plugin.id, enabled: true })
  assert.deepEqual(await app.call('query', 'hmr.config'), [3, 'stored'])
})

test('suspending starts for HMR keeps the scheduler startup slot pending', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cordis-bootstrap-'))
  const storage = await startStorage(dataDir)
  const database = storage.database
  const adapters = new AdapterCatalog()
  adapters.register({ id: 'fake', title: '示例', description: '测试专项', isolation: { mode: 'arguments' }, scriptFields: [], run: async () => {} })
  const scripts = await ScriptManager.create(database, adapters)
  const runner = new Runner(database, storage.historyQueries, () => {}, () => {}, {}, { snapshot: script => scripts.prepareRun(script) })
  const scheduler = new Scheduler(database, runner, scripts)
  t.after(async () => {
    await scheduler.close()
    await runner.close()
    scripts.dispose()
    await storage.close()
    await removeTestDirectory(dataDir)
  })
  const script: Script = { id: 'script', name: 'script', adapter: 'fake' }
  const queue: Queue = { id: 'queue', name: 'queue', mode: 'startup', scriptIds: [script.id] }
  await database.put('scripts', script)
  await database.put('queues', queue)
  let runs = 0
  runner.register('fake', async () => { ++runs })

  const release = runner.pauseStarts()
  assert.throws(() => scheduler.run(queue), /热重载/u)
  await assert.rejects(runner.startAsync(script), /热重载/u)
  await scheduler.tick()
  assert.equal(await database.get('schedule', queue.id), undefined)
  release()
  await scheduler.tick()
  await until(async () => !!await database.get('queue-results', queue.id))
  assert.equal(runs, 1)
  await scheduler.tick()
  assert.equal(scheduler.busy(), false)
})
