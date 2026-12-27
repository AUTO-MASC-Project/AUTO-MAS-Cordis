import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { AdapterCatalog } from './adapters.ts'
import { restoreBackup } from './backup.ts'
import { Runner, type Run } from './execution.ts'
import { ScriptManager } from './script-manager.ts'
import { startStorage } from './storage-runtime.ts'
import { Schema } from './schema.ts'
import { WorkflowEngine } from './workflow-engine.ts'
import { evaluateWorkflowValue, type WorkflowStep, type WorkflowValue } from './workflow-model.ts'
import { WorkflowNodeRegistry } from './workflow-nodes.ts'

const literal = (value: unknown) => ({ kind: 'literal', value })
const variable = (id: string) => ({ kind: 'variable', id })
const manual = { kind: 'manual' }
const counter = { id: 'count', name: '计数', type: 'number', initial: 0 }
const add = (id: string, amount = 1) => ({ id, kind: 'set-variable', variable: 'count', value: { kind: 'math', op: 'ADD', left: variable('count'), right: literal(amount) } })
const program = (threads: object[], variables: object[] = [counter]) => ({ revision: 1, variables, threads })
const definition = (name: string, body: object, extra: object = {}) => ({ id: '', revision: 0, name, program: body, ...extra })

async function setup(t: TestContext, options: { overdueToleranceMs?: number; busyWaitSeconds?: number | null } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mas-flow-engine-'))
  const storage = await startStorage(dataDir)
  const { database: store } = storage
  const finished: ((run: Run) => void)[] = []
  const runner = new Runner(store, storage.historyQueries, () => {}, run => { for (const listener of finished) listener(run) })
  const gates = new Map<string, () => void>()
  const entered: string[] = []
  // A script named "hold…" blocks until released, anything else returns at once.
  runner.register('fixture', async (script, { started, signal, log, result, output }) => {
    started?.()
    entered.push(script.id)
    if (script.name.startsWith('fail')) throw new Error('fixture failed')
    if (script.name.startsWith('report')) {
      const shape = script as unknown as { lines?: number; width?: number }
      for (let index = 0; index < (shape.lines ?? 2); index++) log?.(`line ${index} ${'x'.repeat(shape.width ?? 0)}`)
      result?.({ outcome: 'incomplete', summary: '刷了 3 次', fields: { sanity: 12 }, sections: [{ title: '掉落', rows: [{ label: '源石', value: '2' }] }] })
      output?.({ total: 3 })
      return
    }
    if (!script.name.startsWith('hold')) return
    await new Promise<void>((resolve, reject) => {
      gates.set(script.id, resolve)
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  })
  const scripts = await ScriptManager.create(store, new AdapterCatalog())
  const script = (id: string, name: string, extra: object = {}) => store.put('scripts', { id, name, adapter: 'fixture', enabled: true, ...extra })
  await script('quick', 'quick')
  await script('hold', 'hold')
  const warnings: unknown[] = []
  const registry = new WorkflowNodeRegistry(() => { for (const engine of engines) engine.rearmAll() })
  const engines: WorkflowEngine[] = []
  const create = async () => {
    const { busyWaitSeconds = 5, ...rest } = options
    const engine = new WorkflowEngine(store, runner, scripts, { changed: () => {}, warn: error => { warnings.push(error) }, registry,
      ...(busyWaitSeconds === null ? {} : { busyWaitSeconds }), ...rest })
    finished.push(run => engine.emit('run-finished', run))
    await engine.initialize()
    engines.push(engine)
    return engine
  }
  t.after(async () => {
    for (const engine of engines) await engine.close()
    await runner.close()
    scripts.dispose()
    await storage.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  const until = async <T>(read: () => T | undefined | false | Promise<T | undefined | false>, label: string) => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const value = await read()
      if (value) return value
      await delay(10)
    }
    assert.fail(`timed out: ${label}`)
  }
  // `clock` keeps ticking the engine with that moment, the way the scheduler's check loop would.
  const settled = (engine: WorkflowEngine, id: string, clock?: Date) =>
    until(async () => {
      if (clock) void engine.tick(clock)
      const run = await engine.readRun(id)
      return ['success', 'error', 'cancelled', 'blocked', 'interrupted'].includes(run.status) ? run : undefined
    }, `run ${id} to end`)
  return { store, runner, scripts, script, registry, warnings, create, until, settled, gates, entered }
}

const statuses = (run: { threads: { id: string; status: string }[] }) => Object.fromEntries(run.threads.map(thread => [thread.id, thread.status]))
const steps = (run: { stepList: WorkflowStep[] }) => run.stepList.map(step => `${step.threadId}:${step.kind}:${step.status}`)

test('threads run in parallel and the run ends only when every thread has ended', async t => {
  const { create, until, settled, gates } = await setup(t)
  const engine = await create()
  const workflow = await engine.save(definition('并行', program([
    { id: 'fast', label: '快线程', trigger: manual, body: [add('a1'), { id: 'a2', kind: 'run-script', scriptId: 'quick' }] },
    { id: 'slow', label: '慢线程', trigger: manual, body: [{ id: 'b1', kind: 'run-script', scriptId: 'hold' }, add('b2', 10)] },
  ])))
  assert.equal(workflow.revision, 1)
  const { id } = await engine.start(workflow.id)
  await until(async () => statuses(await engine.readRun(id)).fast === 'success' && gates.has('hold'), 'fast thread to finish first')
  const midway = await engine.readRun(id)
  assert.equal(midway.status, 'running')
  assert.equal(statuses(midway).slow, 'running')
  assert.equal(engine.busy(), true)
  await assert.rejects(engine.start(workflow.id), /正在运行/u)
  gates.get('hold')!()
  const run = await settled(engine, id)
  assert.equal(run.status, 'success')
  assert.deepEqual(statuses(run), { fast: 'success', slow: 'success' })
  assert.equal(run.variables.count, 11)
  assert.deepEqual(steps(run).sort(), ['fast:run-script:success', 'slow:run-script:success'])
  assert.equal((await engine.readRuns(workflow.id))[0].status, 'success')
})

test('end stops the other threads, a failing thread leaves the others alone, and loops, try and variables work', async t => {
  const { create, settled, until, gates } = await setup(t)
  const engine = await create()
  const ended = await engine.save(definition('结束', program([
    { id: 'ender', trigger: manual, body: [{ id: 'e1', kind: 'wait', wait: { mode: 'duration', seconds: literal(0.05) } }, { id: 'e2', kind: 'end' }, add('e3', 100)] },
    { id: 'worker', trigger: manual, body: [{ id: 'w1', kind: 'run-script', scriptId: 'hold' }, add('w2', 1)] },
  ])))
  const first = await engine.start(ended.id)
  await until(() => gates.has('hold'), 'the held script to start')
  const stopped = await settled(engine, first.id, new Date(Date.now() + 1000))
  assert.equal(stopped.status, 'success')
  assert.deepEqual(statuses(stopped), { ender: 'success', worker: 'cancelled' })
  assert.equal(stopped.variables.count, 0)
  assert(steps(stopped).includes('worker:run-script:cancelled'))

  const mixed = await engine.save(definition('失败与流程', program([
    { id: 'bad', label: '坏线程', trigger: manual, body: [{ id: 'f1', kind: 'fail', message: literal('boom') }] },
    { id: 'good', trigger: manual, body: [
      { id: 'r', kind: 'repeat', times: literal(3), body: [add('r1')] },
      { id: 'each', kind: 'for-each', list: literal([10, 20]), variable: 'item', body: [
        { id: 'each1', kind: 'set-variable', variable: 'count', value: { kind: 'math', op: 'ADD', left: variable('count'), right: variable('item') } }] },
      { id: 'loop', kind: 'while', condition: { kind: 'compare', op: 'LT', left: variable('count'), right: literal(40) }, body: [add('loop1')] },
      { id: 'guard', kind: 'try', errorVariable: 'problem', body: [{ id: 'g1', kind: 'fail', message: literal('caught') }, add('g2', 1000)],
        handler: [{ id: 'g3', kind: 'if', condition: { kind: 'compare', op: 'EQ', left: variable('problem'), right: literal('caught') }, then: [add('g4', 2)], else: [add('g5', 500)] }] },
      { id: 'typed', kind: 'try', body: [{ id: 't1', kind: 'set-variable', variable: 'count', value: literal('text') }], handler: [add('t2', 0.5)] },
    ] },
  ], [counter, { id: 'item', name: '当前项', type: 'number', initial: 0 }, { id: 'problem', name: '错误', type: 'string', initial: '' }])))
  const run = await settled(engine, (await engine.start(mixed.id)).id)
  assert.equal(run.status, 'error')
  assert.match(run.error!, /坏线程：boom/u)
  assert.deepEqual(statuses(run), { bad: 'error', good: 'success' })
  assert.equal(run.variables.count, 42.5)
  assert.equal(run.variables.problem, 'caught')
})

test('saving rejects undeclared variables, a second end block and references that do not exist', async t => {
  const { create } = await setup(t)
  const engine = await create()
  const thread = (body: object[]) => program([{ id: 'main', trigger: manual, body }])
  await assert.rejects(engine.save(definition('未声明', thread([{ id: 'a', kind: 'set-variable', variable: 'ghost', value: literal(1) }]))), /未声明的变量/u)
  await assert.rejects(engine.save(definition('未声明读取', thread([{ id: 'a', kind: 'log', message: variable('ghost') }]))), /未声明的变量/u)
  await assert.rejects(engine.save(definition('两个结束', program([
    { id: 'one', trigger: manual, body: [{ id: 'a', kind: 'end' }] }, { id: 'two', trigger: manual, body: [{ id: 'b', kind: 'end' }] },
  ]))), /最多只能有一个/u)
  await assert.rejects(engine.save(definition('没有线程', program([]))), /至少需要一个开始积木/u)
  await assert.rejects(engine.save(definition('未知语句', thread([{ id: 'a', kind: 'teleport' }]))), /不支持的语句积木/u)
  await assert.rejects(engine.save(definition('未知版本', { ...thread([]), revision: 2 })), /不支持的工作流程序版本/u)
  await assert.rejects(engine.save(definition('缺托管', thread([{ id: 'a', kind: 'run-script', scriptId: 'missing' }]))), /托管已停用或不存在/u)
  await assert.rejects(engine.save(definition('缺节点', thread([{ id: 'a', kind: 'plugin', node: 'ghost:node' }]))), /插件节点 ghost:node 不可用/u)
  await assert.rejects(engine.save(definition('重复 ID', thread([add('a'), add('a')]))), /重复的积木 ID/u)
  const saved = await engine.save(definition('有效', thread([add('a')])))
  await assert.rejects(engine.save({ ...saved, revision: 0 }), /已被修改/u)
})

test('a waiting run survives an engine rebuild, an interrupted one freezes until retried', async t => {
  const { create, until, settled, gates, entered, store } = await setup(t)
  const first = await create()
  const waiting = await first.save(definition('等待', program([
    { id: 'main', trigger: manual, body: [add('a'), { id: 'w', kind: 'wait', wait: { mode: 'duration', seconds: literal(3600) } }, add('b', 10)] },
  ])))
  const waitRun = await first.start(waiting.id)
  await until(async () => (await first.readRun(waitRun.id)).status === 'waiting', 'the thread to wait')
  assert.equal(first.busy(), false, 'a run whose threads all wait must not block host maintenance')
  await first.close()
  assert.equal((await store.get('workflow-runs', waitRun.id))!.status, 'waiting')
  const second = await create()
  assert.equal((await second.readRun(waitRun.id)).status, 'waiting')
  const resumed = await settled(second, waitRun.id, new Date(Date.now() + 3600_000 + 1000))
  assert.equal(resumed.status, 'success')
  assert.equal(resumed.variables.count, 11)
  assert.deepEqual(steps(resumed), ['main:wait:success'])

  const scripted = await second.save(definition('中断', program([
    { id: 'runner', trigger: manual, body: [add('a'), { id: 's', kind: 'run-script', scriptId: 'hold' }, add('b', 10)] },
    { id: 'sleeper', trigger: manual, body: [{ id: 'w', kind: 'wait', wait: { mode: 'duration', seconds: literal(3600) } }, add('c', 100)] },
  ])))
  const cut = await second.start(scripted.id)
  await until(() => gates.has('hold'), 'the held script to start')
  assert.equal(second.busy(), true)
  await second.close()
  const frozen = (await store.get('workflow-runs', cut.id))!
  assert.equal(frozen.status, 'interrupted')
  assert.deepEqual(statuses(frozen), { runner: 'interrupted', sleeper: 'waiting' })
  const third = await create()
  void third.tick(new Date(Date.now() + 7200_000))
  await delay(30)
  assert.equal((await third.readRun(cut.id)).status, 'interrupted', 'a frozen run executes nothing')
  assert.equal((await third.readRun(cut.id)).variables.count, 1)
  gates.delete('hold')
  const before = entered.filter(id => id === 'hold').length
  await third.retry(cut.id)
  await until(() => gates.has('hold'), 'the interrupted statement to run again')
  assert.equal(entered.filter(id => id === 'hold').length, before + 1)
  gates.get('hold')!()
  const finished = await settled(third, cut.id, new Date(Date.now() + 7200_000))
  assert.equal(finished.status, 'success')
  assert.equal(finished.variables.count, 111)
  assert.deepEqual(steps(finished).filter(step => step.startsWith('runner')), ['runner:run-script:interrupted', 'runner:run-script:success'])
})

test('an overdue wake-up continues with a warning, fails, or pauses for confirmation', async t => {
  const { create, until, settled } = await setup(t, { overdueToleranceMs: 1000 })
  const engine = await create()
  const flow = (overdue?: string) => definition(`过期 ${overdue}`, program([{ id: 'main', trigger: manual, body: [
    { id: 'w', kind: 'wait', wait: { mode: 'duration', seconds: literal(60) }, ...(overdue ? { overdue } : {}) }, add('a')] }]))
  const late = new Date(Date.now() + 3600_000)
  const launch = async (overdue?: string) => {
    const workflow = await engine.save(flow(overdue))
    const { id } = await engine.start(workflow.id)
    await until(async () => (await engine.readRun(id)).status === 'waiting', 'the thread to wait')
    void engine.tick(late)
    return id
  }
  const continued = await settled(engine, await launch())
  assert.equal(continued.status, 'success')
  assert.match(continued.stepList[0].warning!, /已继续执行/u)
  const failed = await settled(engine, await launch('fail'))
  assert.equal(failed.status, 'error')
  assert.match(failed.error!, /记为失败/u)
  const pausedId = await launch('pause')
  await until(async () => (await engine.readRun(pausedId)).threads[0].wait?.overdue, 'the thread to pause')
  void engine.tick(new Date(late.getTime() + 3600_000))
  await delay(30)
  assert.equal((await engine.readRun(pausedId)).status, 'waiting')
  engine.confirm(pausedId)
  const confirmed = await settled(engine, pausedId)
  assert.equal(confirmed.status, 'success')
  assert.equal(confirmed.variables.count, 1)

  const onTime = await engine.save(definition('准时', program([{ id: 'main', trigger: manual, body: [
    { id: 'w', kind: 'wait', wait: { mode: 'duration', seconds: literal(60), from: 'run-start' }, overdue: 'fail' },
    { id: 'w2', kind: 'wait', wait: { mode: 'duration', seconds: literal(0), from: 'run-start' } }, add('a')] }])))
  const { id } = await engine.start(onTime.id)
  await until(async () => (await engine.readRun(id)).status === 'waiting', 'the thread to wait')
  void engine.tick(new Date(Date.now() + 60_500))
  assert.equal((await settled(engine, id)).status, 'success')
})

test('two threads competing for one device wait instead of failing', async t => {
  const { create, script, until, settled, gates } = await setup(t)
  await script('first', 'hold first', { device: 'emulator-1' })
  await script('second', 'hold second', { device: 'emulator-1' })
  const engine = await create()
  const workflow = await engine.save(definition('抢设备', program([
    { id: 'a', trigger: manual, body: [{ id: 'a1', kind: 'run-script', scriptId: 'first' }] },
    { id: 'b', trigger: manual, body: [{ id: 'b0', kind: 'wait', wait: { mode: 'duration', seconds: literal(0.03) } }, { id: 'b1', kind: 'run-script', scriptId: 'second' }] },
    { id: 'c', trigger: manual, body: [{ id: 'c0', kind: 'wait', wait: { mode: 'duration', seconds: literal(0.03) } },
      { id: 'c2', kind: 'run-script', scriptId: 'second', busyWaitSeconds: 0, result: 'seen' },
      { id: 'c1', kind: 'if', condition: { kind: 'json', op: 'get', args: [variable('seen'), literal('success')] }, then: [add('c4', 1000)], else: [add('c3', 7)] }] },
  ], [counter, { id: 'seen', name: '结果', type: 'json', initial: null }])))
  const { id } = await engine.start(workflow.id)
  await until(() => gates.has('first'), 'the first script to hold the device')
  const early = await until(async () => {
    void engine.tick(new Date(Date.now() + 1000))
    const run = await engine.readRun(id)
    const waiting = run.stepList.find(step => step.statementId === 'b1')?.warning
    return waiting && statuses(run).c === 'success' ? run : undefined
  }, 'the second script to wait and the zero-limit thread to finish')
  assert.equal(gates.has('second'), false)
  assert.equal(early.variables.count, 7, 'a zero limit gives up at once, and the thread goes on with a failed result')
  assert.equal((early.variables.seen as { success: boolean }).success, false)
  assert.equal(early.stepList.find(step => step.statementId === 'c2')!.status, 'error')
  gates.get('first')!()
  await until(() => gates.has('second'), 'the second script to start once the device is free')
  gates.get('second')!()
  const run = await settled(engine, id)
  assert.equal(run.status, 'success')
  assert.deepEqual(statuses(run), { a: 'success', b: 'success', c: 'success' })
})

test('triggers arm only while enabled, carry their payload, skip or queue while running and never fire on their own scripts', async t => {
  const { create, until, settled, gates, runner, store } = await setup(t)
  const engine = await create()
  const payload = { id: 'seen', name: '载荷', type: 'json', initial: null }
  const workflow = await engine.save(definition('触发', program([
    { id: 'hook', trigger: { kind: 'http', name: 'deploy' }, body: [
      { id: 'h1', kind: 'set-variable', variable: 'seen', value: { kind: 'path', base: { kind: 'payload' }, path: ['branch'] } },
      { id: 'h2', kind: 'run-script', scriptId: 'hold' }] },
    { id: 'after', trigger: { kind: 'run-finished', status: 'success' }, body: [
      { id: 'r1', kind: 'set-variable', variable: 'seen', value: { kind: 'path', base: { kind: 'payload' }, path: ['scriptId'] } },
      { id: 'r2', kind: 'run-script', scriptId: 'quick' }] },
    { id: 'idle', trigger: { kind: 'scheduler-idle' }, body: [add('i1')] },
    { id: 'idle2', trigger: { kind: 'scheduler-idle' }, body: [add('i2', 10)] },
    { id: 'timed', trigger: { kind: 'schedule', times: ['08:10'], weekdays: [1] }, body: [add('t1', 5)] },
  ], [counter, payload])))
  const path = engine.hookPath(workflow.id, 'deploy')
  assert.deepEqual(engine.hookPaths(), [], 'a disabled workflow has no hook')
  await assert.rejects(engine.hook(path, {}), /未启用/u)
  engine.emit('scheduler-idle', {})
  void engine.tick(new Date(2026, 0, 5, 8, 10))
  await delay(30)
  assert.equal((await engine.readRuns(workflow.id)).length, 0, 'a disabled workflow ignores events and the clock')

  await engine.setEnabled(workflow.id, true)
  assert.deepEqual(engine.hookPaths(), [path])
  const started = await engine.hook(path, { branch: 'main' })
  assert.equal(started.status, 'started')
  await until(() => gates.has('hold'), 'the hook thread to reach its script')
  assert.equal((await engine.readRun(started.id)).variables.seen, 'main')
  assert.equal((await engine.hook(path, { branch: 'again' })).status, 'skipped')
  assert.equal((await engine.readRuns(workflow.id)).filter(run => run.status === 'skipped').length, 1)
  gates.get('hold')!()
  assert.equal((await settled(engine, started.id)).status, 'success')
  await delay(30)
  assert.equal((await engine.readRuns(workflow.id)).filter(run => run.trigger === 'run-finished').length, 0, 'its own script must not start it')

  gates.delete('hold')
  const outside = await runner.startAsync((await store.get('scripts', 'quick'))!)
  await outside.done
  const reacted = await until(async () => (await engine.readRuns(workflow.id)).find(run => run.trigger === 'run-finished'), 'a foreign run to trigger the workflow')
  const reaction = await settled(engine, reacted.id)
  assert.equal(reaction.status, 'success')
  assert.equal(reaction.variables.seen, 'quick')
  await delay(30)
  assert.equal((await engine.readRuns(workflow.id)).filter(run => run.trigger === 'run-finished').length, 1)

  engine.emit('scheduler-idle', {})
  const idle = await until(async () => (await engine.readRuns(workflow.id)).find(run => run.trigger === 'scheduler-idle'), 'the idle event to start a run')
  const both = await settled(engine, idle.id)
  assert.deepEqual(statuses(both), { idle: 'success', idle2: 'success' }, 'start blocks hit by one event share a run')
  assert.equal(both.variables.count, 11)

  void engine.tick(new Date(2026, 0, 4, 8, 10))
  const monday = new Date(2026, 0, 5, 8, 10)
  await engine.tick(monday)
  await engine.tick(monday)
  await delay(30)
  const timed = (await engine.readRuns(workflow.id)).filter(run => run.trigger === 'schedule')
  assert.equal(timed.length, 1)
  assert.equal((await settled(engine, timed[0].id)).variables.count, 5)

  const queued = await engine.save({ ...(await engine.read(workflow.id)), options: { retrigger: 'queue' } })
  assert.equal(queued.enabled, true)
  const head = await engine.hook(path, { branch: 'one' })
  await until(() => gates.has('hold'), 'the first queued run to hold')
  const tail = await engine.hook(path, { branch: 'two' })
  assert.equal(tail.status, 'queued')
  gates.get('hold')!()
  gates.delete('hold')
  await settled(engine, head.id)
  await until(() => gates.has('hold'), 'the queued run to start')
  assert.equal((await engine.readRun(tail.id)).variables.seen, 'two')
  gates.get('hold')!()
  assert.equal((await settled(engine, tail.id)).status, 'success')

  await engine.setEnabled(workflow.id, false)
  assert.deepEqual(engine.hookPaths(), [])
  await restoreBackup(store, JSON.stringify({ format: 'cordis-mas-backup', version: 1, data: { workflows: [{ ...queued, id: 'restored' }] } }))
  assert.equal((await store.get('workflows', 'restored'))!.enabled, false)
})

/** Holds the final write of the chosen run until released, so a test can act while the outcome is readable but not yet stored. */
function slowFinalWrite(store: Awaited<ReturnType<typeof setup>>['store']) {
  const put = store.put.bind(store)
  let target: string | undefined
  let release!: () => void
  const released = new Promise<void>(resolve => { release = resolve })
  let held = false
  store.put = async (collection, row) => {
    const status = (row as { status?: string }).status
    if (collection === 'workflow-runs' && row.id === target && status && ['success', 'error', 'cancelled', 'blocked', 'interrupted'].includes(status)) {
      held = true
      await released
    }
    return put(collection, row)
  }
  return { hold: (id: string) => { target = id }, release, held: () => held }
}

test('a trigger right after a run ends is not skipped while the last write is slow', async t => {
  const { create, until, settled, gates, store } = await setup(t)
  const engine = await create()
  const write = slowFinalWrite(store)
  // Released before teardown, which waits for the held write.
  try {
    const workflow = await engine.save(definition('写库较慢', program([
      { id: 'hook', trigger: { kind: 'http', name: 'deploy' }, body: [{ id: 'h1', kind: 'run-script', scriptId: 'hold' }] },
    ])))
    await engine.setEnabled(workflow.id, true)
    const path = engine.hookPath(workflow.id, 'deploy')
    const first = await engine.hook(path, {})
    assert.equal(first.status, 'started')
    await until(() => gates.has('hold'), 'the first run to hold')
    write.hold(first.id)
    gates.get('hold')!()
    gates.delete('hold')
    await until(async () => (await engine.readRun(first.id)).status === 'success', 'the outcome to be readable')
    const again = await engine.hook(path, {})
    assert.equal(again.status, 'started', 'the workflow is free once its outcome is readable')
    assert.equal(write.held(), true, 'the last write is still on its way')
    assert.equal((await engine.readRun(first.id)).status, 'success', 'the outcome stays readable during the last write')
    write.release()
    await until(async () => (await store.get('workflow-runs', first.id))?.status === 'success', 'the last write to land')
    await until(() => gates.has('hold'), 'the second run to hold')
    gates.get('hold')!()
    assert.equal((await settled(engine, again.id)).status, 'success')
    const runs = await engine.readRuns(workflow.id)
    assert.equal(runs.filter(run => run.status === 'skipped').length, 0)
  } finally { write.release() }
})

test('with queueing, a queued trigger starts before a trigger that arrives during the last write', async t => {
  const { create, until, settled, gates, store } = await setup(t)
  const engine = await create()
  const write = slowFinalWrite(store)
  // Released before teardown, which waits for the held write.
  try {
    const payload = { id: 'seen', name: '载荷', type: 'json', initial: null }
    const workflow = await engine.save(definition('排队写库较慢', program([
      { id: 'hook', trigger: { kind: 'http', name: 'deploy' }, body: [
        { id: 'h1', kind: 'set-variable', variable: 'seen', value: { kind: 'path', base: { kind: 'payload' }, path: ['branch'] } },
        { id: 'h2', kind: 'run-script', scriptId: 'hold' }] },
    ], [counter, payload]), { options: { retrigger: 'queue' } }))
    await engine.setEnabled(workflow.id, true)
    const path = engine.hookPath(workflow.id, 'deploy')
    const head = await engine.hook(path, { branch: 'one' })
    assert.equal(head.status, 'started')
    await until(() => gates.has('hold'), 'the first run to hold')
    const tail = await engine.hook(path, { branch: 'two' })
    assert.equal(tail.status, 'queued')
    write.hold(head.id)
    gates.get('hold')!()
    gates.delete('hold')
    await until(async () => (await engine.readRun(head.id)).status === 'success', 'the outcome to be readable')
    assert.equal((await engine.readRun(tail.id)).status, 'running', 'the queued trigger starts as soon as the outcome is readable')
    const late = await engine.hook(path, { branch: 'three' })
    assert.equal(late.status, 'queued', 'a later trigger waits behind the queued one')
    assert.equal(write.held(), true, 'the last write is still on its way')
    write.release()
    await until(() => gates.has('hold'), 'the queued run to hold')
    assert.equal((await engine.readRun(tail.id)).variables.seen, 'two')
    assert.equal((await engine.readRun(late.id)).status, 'queued')
    gates.get('hold')!()
    gates.delete('hold')
    assert.equal((await settled(engine, tail.id)).status, 'success')
    await until(() => gates.has('hold'), 'the late run to hold')
    assert.equal((await engine.readRun(late.id)).variables.seen, 'three')
    gates.get('hold')!()
    assert.equal((await settled(engine, late.id)).status, 'success')
    assert.equal((await engine.readRuns(workflow.id)).filter(run => run.status === 'skipped').length, 0)
  } finally { write.release() }
})

test('contributed nodes and triggers appear and disappear with their plugin, and event waits use the same subscriptions', async t => {
  const { create, until, settled, registry, warnings } = await setup(t)
  const engine = await create()
  const calls: unknown[] = []
  const spec = { id: 'demo:echo', name: '回显', category: '示例', input: { label: '输入' }, output: { label: '输出' },
    async run({ input, log, config }: { input: unknown; log(line: string): void; config: unknown }) {
      calls.push(config)
      log('echo')
      return { output: { echoed: input } }
    } }
  assert.throws(() => registry.registerNode({ ...spec, id: 'echo' }), /插件 ID/u)
  let dispose = registry.registerNode(spec)
  let fire: ((payload?: unknown) => void) | undefined
  const disposeTrigger = registry.registerTrigger({ id: 'demo:signal', name: '信号', category: '示例', arm(_config, emit) { fire = emit; return () => { fire = undefined } } })
  assert.deepEqual((await engine.sources()).nodes.map(node => node.id), ['demo:echo'])
  assert.deepEqual((await engine.sources()).triggers.map(trigger => trigger.id), ['demo:signal'])
  const workflow = await engine.save(definition('插件节点', program([
    { id: 'main', trigger: manual, body: [{ id: 'n', kind: 'plugin', node: 'demo:echo', input: literal('hi'), output: 'result' }] },
    { id: 'signalled', trigger: { kind: 'plugin', trigger: 'demo:signal' }, body: [
      { id: 'w', kind: 'wait', wait: { mode: 'event', trigger: { kind: 'plugin', trigger: 'demo:signal' }, timeoutSeconds: 60, output: 'result' } }] },
  ], [{ id: 'result', name: '结果', type: 'json', initial: null }]), { enabled: true }))
  const ran = await settled(engine, (await engine.start(workflow.id)).id)
  assert.equal(ran.status, 'success')
  assert.deepEqual(ran.variables.result, { echoed: 'hi' })
  assert.deepEqual(ran.stepList[0].logs, ['echo'])
  assert.deepEqual(calls, [{}])

  assert(fire, 'an enabled workflow arms the contributed trigger')
  fire({ step: 1 })
  const signalled = await until(async () => (await engine.readRuns(workflow.id)).find(run => run.trigger === 'plugin'), 'the contributed trigger to start a run')
  await until(async () => (await engine.readRun(signalled.id)).status === 'waiting', 'the thread to wait for the event')
  fire!({ step: 2 })
  const waited = await settled(engine, signalled.id)
  assert.equal(waited.status, 'success')
  assert.deepEqual(waited.variables.result, { step: 2 })

  dispose()
  assert.deepEqual((await engine.sources()).nodes, [])
  await assert.rejects(engine.save({ ...(await engine.read(workflow.id)) }), /插件节点 demo:echo 不可用/u)
  const blocked = await settled(engine, (await engine.start(workflow.id)).id)
  assert.equal(blocked.status, 'blocked')
  assert.match(blocked.error!, /demo:echo/u)
  dispose = registry.registerNode(spec)
  assert.equal((await settled(engine, (await engine.start(workflow.id)).id)).status, 'success')
  dispose()
  disposeTrigger()
  assert.equal(fire, undefined, 'removing the trigger disarms it')
  assert.equal(warnings.length, 1, 'the workflow reports that its trigger could not be armed')
})

test('data operations look things up without failing on a missing key, and stay within their limits', async t => {
  const scope = { variables: {}, payload: null, now: new Date() }
  const json = (op: string, ...args: unknown[]) => evaluateWorkflowValue({ kind: 'json', op, args: args.map(literal) } as WorkflowValue, scope)
  const drops = [{ name: '源石', count: 2, tags: ['稀有'] }, { name: '龙门币', count: 500 }, { name: '源石', count: 1 }]
  assert.equal(json('get', { a: 1 }, 'a'), 1)
  assert.equal(json('get', { a: 1 }, 'missing'), null)
  assert.equal(json('get', { a: 1 }, 'missing', 'fallback'), 'fallback')
  assert.equal(json('get', null, 'a'), null)
  assert.equal(json('get', ['x', 'y'], 1), 'y')
  assert.equal(json('has', { a: null }, 'a'), true)
  assert.equal(json('has', { a: 1 }, 'b'), false)
  assert.equal(json('contains', [1, { a: 1 }], { a: 1 }), true)
  assert.equal(json('contains', 'hello', 'ell'), true)
  assert.deepEqual(json('keys', { a: 1, b: 2 }), ['a', 'b'])
  assert.deepEqual(json('values', { a: 1, b: 2 }), [1, 2])
  assert.equal(json('length', drops), 3)
  assert.equal(json('length', 'abc'), 3)
  assert.deepEqual(json('first', drops), drops[0])
  assert.deepEqual(json('last', drops), drops[2])
  assert.equal(json('first', []), null)
  assert.deepEqual(json('at', drops, 2), drops[1])
  assert.deepEqual(json('at', drops, -1), drops[2])
  assert.equal(json('at', drops, 9), null)
  assert.deepEqual(json('find', drops, 'name', '龙门币'), drops[1])
  assert.equal(json('find', drops, 'name', '没有'), null)
  assert.deepEqual(json('filter', drops, 'name', '源石'), [drops[0], drops[2]])
  assert.deepEqual(json('pluck', drops, 'count'), [2, 500, 1])
  assert.deepEqual(json('pluck', drops, 'tags'), [['稀有'], null, null])
  assert.deepEqual(json('search', { run: { drops, more: [{ deep: { name: '深' } }] } }, 'name'), ['源石', '龙门币', '源石', '深'])
  assert.deepEqual(json('merge', { a: 1, b: 1 }, { b: 2 }), { a: 1, b: 2 })
  assert.deepEqual(json('merge', [1], [2]), [1, 2])
  assert.deepEqual(json('omit', { a: 1, b: 2 }, 'a'), { b: 2 })
  assert.deepEqual(json('parse', '{"a":[1,2]}'), { a: [1, 2] })
  assert.equal(JSON.parse(json('stringify', { a: 1 }) as string).a, 1)
  assert.equal(json('join', ['a', 1, null, { b: 2 }], ', '), 'a, 1, , {"b":2}')
  assert.throws(() => json('parse', 'not json'), /不是有效的 JSON/u)
  assert.throws(() => json('merge', { a: 1 }, [1]), /只能合并/u)
  assert.throws(() => json('first', 'text'), /列表/u)
  let nested: unknown = { key: 'bottom' }
  for (let depth = 0; depth < 60; depth++) nested = { inner: nested }
  assert.deepEqual(json('search', nested, 'key'), [], 'a key below the depth limit is not reached')
  assert.equal((json('search', Array.from({ length: 1500 }, () => ({ key: 1 })), 'key') as unknown[]).length, 1000)

  const { create, settled } = await setup(t)
  const engine = await create()
  const thread = (body: object[]) => program([{ id: 'main', trigger: manual, body }], [{ id: 'data', name: '数据', type: 'json', initial: null }])
  await assert.rejects(engine.save(definition('未知操作', thread([{ id: 'a', kind: 'set-variable', variable: 'data', value: { kind: 'json', op: 'explode', args: [literal(1)] } }]))), /数据操作无效/u)
  await assert.rejects(engine.save(definition('参数不对', thread([{ id: 'a', kind: 'set-variable', variable: 'data', value: { kind: 'json', op: 'find', args: [literal([])] } }]))), /参数数量/u)
  const endless = await engine.save(definition('预算', thread([{ id: 'loop', kind: 'while', condition: { kind: 'json', op: 'has', args: [literal({ a: 1 }), literal('a')] },
    body: [{ id: 'a', kind: 'set-variable', variable: 'data', value: { kind: 'json', op: 'length', args: [{ kind: 'json', op: 'keys', args: [literal({ a: 1 })] }] } }] }])))
  const run = await settled(engine, (await engine.start(endless.id)).id)
  assert.equal(run.status, 'error')
  assert.match(run.error!, /超过 \d+ 条/u)
})

test('a script step always completes and hands over success, logs and what the adapter reported', async t => {
  const { create, settled, script, store } = await setup(t)
  await script('bad', 'fail always')
  await script('drops', 'report drops')
  await script('noisy', 'report noisy', { lines: 3000, width: 200 })
  await script('gone', 'quick gone')
  const engine = await create()
  const result = (id: string) => ({ id, name: id, type: 'json', initial: null })
  const workflow = await engine.save(definition('托管结果', program([{ id: 'main', trigger: manual, body: [
    { id: 's1', kind: 'run-script', scriptId: 'bad', result: 'failed' }, add('a1'),
    { id: 's2', kind: 'run-script', scriptId: 'drops', result: 'reported', output: 'raw' }, add('a2', 10),
    { id: 's3', kind: 'run-script', scriptId: 'noisy', result: 'noisy' }, add('a3', 100),
    { id: 's4', kind: 'run-script', scriptId: 'gone', result: 'missing' }, add('a4', 1000),
  ] }], [counter, result('failed'), result('reported'), result('raw'), result('noisy'), result('missing')])))
  await store.put('scripts', { ...(await store.get('scripts', 'gone'))!, enabled: false })
  const run = await settled(engine, (await engine.start(workflow.id)).id)
  assert.equal(run.status, 'success', run.error)
  assert.equal(run.variables.count, 1111, 'every step completed and the thread went on')
  const failed = run.variables.failed as { success: boolean; status: string; error: string; runId: string; logs: string[] }
  assert.equal(failed.success, false)
  assert.equal(failed.status, 'error')
  assert.match(failed.error, /fixture failed/u)
  assert(failed.runId)
  const reported = run.variables.reported as Record<string, unknown>
  assert.equal(reported.success, true)
  assert.equal(reported.outcome, 'incomplete')
  assert.equal(reported.summary, '刷了 3 次')
  assert.deepEqual(reported.fields, { sanity: 12 })
  assert.deepEqual(reported.sections, [{ title: '掉落', rows: [{ label: '源石', value: '2' }] }])
  assert.deepEqual(reported.output, { total: 3 })
  assert((reported.logs as string[]).some(line => line.includes('line 1')))
  assert.equal(typeof reported.seconds, 'number')
  assert.deepEqual(run.variables.raw, { total: 3 })
  const noisy = run.variables.noisy as { logs: string[]; logsTruncated?: boolean; success: boolean }
  assert.equal(noisy.success, true)
  assert.equal(noisy.logsTruncated, true)
  assert(Buffer.byteLength(JSON.stringify(noisy)) <= 64 * 1024)
  assert(noisy.logs.at(-1)!.includes('line 2999'), 'the newest lines are the ones kept')
  assert.match((run.variables.missing as { error: string }).error, /停用或不存在/u)
  assert.equal((run.variables.missing as { success: boolean }).success, false)
  assert.deepEqual(steps(run), ['main:run-script:error', 'main:run-script:success', 'main:run-script:success', 'main:run-script:error'])
})

test('without a limit a busy device is waited for, and the workflow options set the limit and the overdue policy', async t => {
  const { create, script, until, settled, gates } = await setup(t, { busyWaitSeconds: null, overdueToleranceMs: 1000 })
  await script('first', 'hold first', { device: 'emulator-1' })
  await script('second', 'quick second', { device: 'emulator-1' })
  const engine = await create()
  const seen = { id: 'seen', name: '结果', type: 'json', initial: null }
  const body = program([
    { id: 'a', trigger: manual, body: [{ id: 'a1', kind: 'run-script', scriptId: 'first' }] },
    { id: 'b', trigger: manual, body: [{ id: 'b0', kind: 'wait', wait: { mode: 'duration', seconds: literal(0.03) } }, { id: 'b1', kind: 'run-script', scriptId: 'second', result: 'seen' }] },
  ], [counter, seen])
  const patient = await engine.save(definition('一直等', body))
  const first = await engine.start(patient.id)
  await until(() => gates.has('first'), 'the first script to hold the device')
  await until(async () => {
    void engine.tick(new Date(Date.now() + 1000))
    return (await engine.readRun(first.id)).stepList.find(step => step.statementId === 'b1')?.warning
  }, 'the second script to wait for the device')
  await delay(700)
  assert.equal((await engine.readRun(first.id)).variables.seen, null, 'still waiting')
  gates.get('first')!()
  gates.delete('first')
  const waited = await settled(engine, first.id)
  assert.equal((waited.variables.seen as { success: boolean }).success, true)

  const hasty = await engine.save(definition('不等', body, { options: { busyWaitMinutes: 0 } }))
  assert.equal(hasty.options?.busyWaitMinutes, 0)
  const second = await engine.start(hasty.id)
  await until(() => gates.has('first'), 'the first script to hold the device again')
  await until(async () => {
    void engine.tick(new Date(Date.now() + 1000))
    return (await engine.readRun(second.id)).variables.seen
  }, 'the second script to give up')
  assert.equal(((await engine.readRun(second.id)).variables.seen as { success: boolean }).success, false)
  gates.get('first')!()
  assert.equal((await settled(engine, second.id)).status, 'success')
  await assert.rejects(engine.save(definition('无效', body, { options: { busyWaitMinutes: -1 } })), /分钟|等待/u)

  const late = await engine.save(definition('过期即失败', program([{ id: 'main', trigger: manual, body: [
    { id: 'w', kind: 'wait', wait: { mode: 'duration', seconds: literal(60) } }, add('x')] }]), { options: { overdue: 'fail' } }))
  const third = await engine.start(late.id)
  await until(async () => (await engine.readRun(third.id)).status === 'waiting', 'the thread to wait')
  void engine.tick(new Date(Date.now() + 3600_000))
  const overdue = await settled(engine, third.id)
  assert.equal(overdue.status, 'error')
  assert.match(overdue.error!, /记为失败/u)
})

test('contributed nodes take named inputs and a choice with its own fields, and an event wait can have no limit', async t => {
  const { create, until, settled, registry } = await setup(t)
  const engine = await create()
  const seen: unknown[] = []
  let options = [{ value: 'mail', label: '邮件', fields: Schema.object({ target: Schema.string().default('').description('收件邮箱') }) }, { value: 'toast', label: '弹窗' }]
  registry.registerNode({ id: 'demo:notify', name: '通知', category: '示例', variants: { key: 'channel', label: '渠道', list: () => options },
    fields: Schema.object({ urgent: Schema.boolean().default(false) }), inputs: [{ key: 'title', label: '标题' }, { key: 'text', label: '正文' }], output: { label: '结果' },
    async run({ config, inputs }) { seen.push({ config, inputs }); return { output: true } } })
  let fire: ((payload?: unknown) => void) | undefined
  registry.registerTrigger({ id: 'demo:signal', name: '信号', category: '示例', arm(_config, emit) { fire = emit; return () => { fire = undefined } } })
  const summary = (await engine.sources()).nodes.find(node => node.id === 'demo:notify')!
  assert.deepEqual(summary.inputs, [{ key: 'title', label: '标题' }, { key: 'text', label: '正文' }])
  assert.deepEqual(summary.variants!.options.map(option => [option.value, Object.keys(option.fields?.dict ?? {})]), [['mail', ['target']], ['toast', []]])
  const node = (config: object) => ({ id: 'n', kind: 'plugin', node: 'demo:notify', config, inputs: { title: literal('标题'), text: variable('count') }, output: 'ok' })
  const flow = (name: string, config: object) => definition(name, program([{ id: 'main', trigger: manual, body: [node(config),
    { id: 'w', kind: 'wait', wait: { mode: 'event', trigger: { kind: 'plugin', trigger: 'demo:signal' }, timeoutSeconds: 0, output: 'got' } }, add('after')] }],
  [counter, { id: 'ok', name: '结果', type: 'boolean', initial: false }, { id: 'got', name: '事件', type: 'json', initial: null }]))
  await assert.rejects(engine.save(flow('没选渠道', {})), /请选择「渠道」/u)
  await assert.rejects(engine.save(flow('渠道不在', { channel: 'ghost' })), /现在不可用/u)
  const workflow = await engine.save(flow('有渠道', { channel: 'mail', target: 'a@example.com', urgent: true, stray: 1 }))
  const { id } = await engine.start(workflow.id)
  const waiting = await until(async () => { const run = await engine.readRun(id); return run.status === 'waiting' ? run : undefined }, 'the thread to wait for the event')
  assert.deepEqual(seen, [{ config: { urgent: true, target: 'a@example.com', channel: 'mail' }, inputs: { title: '标题', text: 0 } }])
  assert.equal(waiting.threads[0].wait?.until, undefined, 'no deadline is stored')
  void engine.tick(new Date(Date.now() + 365 * 86400_000))
  await delay(40)
  assert.equal((await engine.readRun(id)).status, 'waiting', 'a wait without a limit never times out')
  fire!({ ok: 1 })
  const run = await settled(engine, id)
  assert.equal(run.status, 'success', run.error)
  assert.deepEqual(run.variables.got, { ok: 1 })
  assert.equal(run.variables.count, 1)

  options = options.slice(1)
  const blocked = await settled(engine, (await engine.start(workflow.id)).id)
  assert.notEqual(blocked.status, 'success', 'a choice that went away does not silently send somewhere else')
  assert.match(JSON.stringify([blocked.error, blocked.stepList.map(step => step.error)]), /现在不可用/u)
})

test('a contributed node keeps only the newest lines of its step log', async t => {
  const { create, settled, registry } = await setup(t)
  const engine = await create()
  const limit = 200
  registry.registerNode({ id: 'demo:noisy', name: '大量输出', category: '示例',
    async run({ log }: { log(line: string): void }) {
      for (let index = 0; index < limit + 50; index++) log(`line ${index}`)
      return { output: null }
    } })
  const workflow = await engine.save(definition('大量日志', program([{ id: 'main', trigger: manual, body: [{ id: 'n', kind: 'plugin', node: 'demo:noisy' }] }], [])))
  const ran = await settled(engine, (await engine.start(workflow.id)).id)
  assert.equal(ran.status, 'success')
  const logs = ran.stepList[0].logs!
  assert.equal(logs.length, limit)
  assert.equal(logs[0], 'line 50', 'the oldest lines are dropped')
  assert.equal(logs.at(-1), `line ${limit + 49}`, 'the last output stays visible for troubleshooting')
})
