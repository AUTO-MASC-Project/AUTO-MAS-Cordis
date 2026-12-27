import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { AdapterCatalog, type AdapterSpec } from './adapters.ts'
import { Runner } from './execution.ts'
import { Scheduler } from './scheduler.ts'
import { ScriptManager } from './script-manager.ts'
import { startStorage } from './storage-runtime.ts'

// An adapter without targets or a program, so runs reach the registered executor without touching the host.
const example: AdapterSpec = { id: 'example', title: '示例', description: '测试专项', isolation: { mode: 'arguments' },
  scriptFields: [{ key: 'task', label: '任务', plannable: true }], run: async () => {} }

/** One open database with the services the scheduler needs. `restart` closes them and opens the same directory again. */
async function fixture(t: TestContext, prefix: string) {
  const path = await mkdtemp(join(tmpdir(), prefix))
  let current: Awaited<ReturnType<typeof open>> | undefined
  async function open() {
    const storage = await startStorage(path)
    const adapters = new AdapterCatalog()
    adapters.register(example)
    const scripts = await ScriptManager.create(storage.database, adapters)
    const runner = new Runner(storage.database, storage.historyQueries, () => {}, () => {}, {}, { snapshot: script => scripts.prepareRun(script) })
    await runner.recoverInterrupted()
    const scheduler = new Scheduler(storage.database, runner, scripts)
    const close = async () => {
      await scheduler.close()
      await runner.close()
      scripts.dispose()
      await storage.close()
    }
    return { database: storage.database, scripts, runner, scheduler, close }
  }
  const restart = async () => {
    await current?.close()
    return current = await open()
  }
  t.after(async () => {
    try { await current?.close() } finally { await rm(path, { force: true, recursive: true }) }
  })
  return { first: await restart(), restart }
}

async function settle(scheduler: Scheduler) {
  while (scheduler.busy()) await new Promise(resolve => setTimeout(resolve, 5))
}

test('scheduled wall-clock slot is deduplicated across restarts and the plan reaches the account', async t => {
  const now = new Date(2026, 10, 25, 12, 0)
  const { first, restart } = await fixture(t, 'mas-scheduler-')
  const { database, runner, scheduler } = first
  await database.put('scripts', { id: 'script', name: 'Test', adapter: 'example', adapterConfig: { task: 'saved' } })
  await database.put('plans', { id: 'plan', name: '日常计划', adapter: 'example', cycle: { kind: 'fixed' }, base: { script: { task: 'daily' } }, days: {}, dates: {} })
  await database.put('accounts', { id: 'account', scriptId: 'script', name: 'Primary', enabled: true, planId: 'plan' })
  await database.put('queues', { id: 'schedule', name: 'Schedule', mode: 'daily', time: '12:00', scriptIds: ['script'] })
  const records: unknown[] = []
  runner.register('example', async script => { records.push({ account: script.accountId, task: (script.adapterConfig as { task?: string })?.task }) })
  await scheduler.tick(now)
  await settle(scheduler)
  assert.deepEqual(records, [{ account: 'account', task: 'daily' }])
  const next = await restart()
  let repeated = 0
  next.runner.register('example', async () => { repeated++ })
  await next.scheduler.tick(now)
  assert.equal(next.scheduler.busy(), false)
  assert.equal(repeated, 0)
  assert.equal((await next.database.list('runs')).length, 1)
})

test('multiple daily times run independently and remember earlier slots for the day', async t => {
  const morning = new Date(2026, 10, 25, 9)
  const evening = new Date(2026, 10, 25, 21)
  const { first, restart } = await fixture(t, 'mas-daily-times-')
  await first.database.put('scripts', { id: 'script', name: 'Daily', adapter: 'example' })
  await first.database.put('queues', { id: 'schedule', name: 'Schedule', mode: 'daily', time: '21:00', times: ['21:00', '09:00'], scriptIds: ['script'] })
  let count = 0
  first.runner.register('example', async () => { count++ })
  for (const slot of [morning, morning, evening]) {
    await first.scheduler.tick(slot)
    await settle(first.scheduler)
  }
  assert.equal(count, 2)
  const next = await restart()
  next.runner.register('example', async () => { count++ })
  await next.scheduler.tick(morning)
  await next.scheduler.tick(evening)
  assert.equal(next.scheduler.busy(), false)
  assert.equal(count, 2)
  assert.equal((await next.database.list('runs')).length, 2)
})

test('one-off queue starts at the requested entry and cannot run a different script’s account', async t => {
  const { first: { database, runner, scheduler } } = await fixture(t, 'mas-scope-')
  for (const id of ['first', 'second', 'third']) {
    await database.put('scripts', { id, name: id, adapter: 'example' })
    await database.put('accounts', { id: `${id}-account`, scriptId: id, enabled: true, name: id })
  }
  const recorded: unknown[] = []
  runner.register('example', async script => { recorded.push(script.accountId) })
  const queue = { id: 'queue', name: 'Queue', mode: 'manual' as const, scriptIds: ['first', 'second', 'third'] }
  assert.throws(() => scheduler.run(queue, { startAt: 'second', accounts: new Map([['second', ['first-account']]]) }), /账号范围/)
  assert.equal((await database.list('runs')).length, 0)
  scheduler.run(queue, { startAt: 'second', scriptIds: ['third', 'first', 'second'], accounts: new Map([['third', []]]) })
  await settle(scheduler)
  assert.deepEqual(recorded, ['second-account'])
})

test('queue results retain the failed stage and continue with later selected tasks', async t => {
  const { first: { database, runner, scheduler } } = await fixture(t, 'mas-scheduler-result-')
  await database.put('scripts', { id: 'first', name: 'First', adapter: 'example' })
  await database.put('scripts', { id: 'second', name: 'Second', adapter: 'example' })
  runner.register('example', async script => {
    if (script.id === 'first') throw new Error('脚本拒绝启动')
  })
  const queue = { id: 'queue', name: 'Queue', mode: 'manual' as const, scriptIds: ['first', 'second'] }
  await scheduler.start(queue)
  await settle(scheduler)
  const result = await database.get('queue-results', queue.id)
  assert(Array.isArray(result?.results))
  assert.deepEqual(result.results.map(({ scriptId, status, stage, error }) => ({ scriptId, status, stage, error })), [
    { scriptId: 'first', status: 'error', stage: 'start-script', error: '脚本拒绝启动' },
    { scriptId: 'second', status: 'success', stage: undefined, error: undefined },
  ])
})

test('live queue progress identifies the running account and records pending accounts on cancellation', async t => {
  const { first: { database, runner, scheduler } } = await fixture(t, 'mas-queue-progress-')
  await database.put('scripts', { id: 'script', name: 'Example', adapter: 'example' })
  for (const id of ['first', 'second']) await database.put('accounts', { id, scriptId: 'script', name: id, enabled: true })
  const entered = Promise.withResolvers<void>()
  runner.register('example', async (_, { signal, started }) => {
    started?.()
    entered.resolve()
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
  })
  const queue = { id: 'queue', name: 'Queue', mode: 'manual' as const, scriptIds: ['script'] }
  await scheduler.start(queue)
  await entered.promise
  const live = scheduler.progress(queue.id)
  assert.deepEqual(scheduler.activeIds(), [queue.id])
  assert(live.running)
  assert.deepEqual(live.rows.map(({ accountId, status, stage }) => ({ accountId, status, stage })), [
    { accountId: 'first', status: 'running', stage: 'complete-script' },
    { accountId: 'second', status: 'pending', stage: undefined },
  ])
  assert(live.rows[0].id)
  scheduler.stop(queue.id)
  assert(scheduler.progress(queue.id).stopping)
  await scheduler.close()
  const complete = await scheduler.readProgress(queue.id)
  assert(complete.finished)
  assert.equal(complete.running, false)
  assert.deepEqual(complete.rows.map(row => [row.status, row.id]), [['cancelled', live.rows[0].id], ['cancelled', undefined]])
})
