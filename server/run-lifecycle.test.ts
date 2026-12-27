import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Runner, type Script } from './execution.ts'
import type { RunnerLifecycle, RunStageEvent } from './run-lifecycle.ts'
import { startStorage } from './storage-runtime.ts'

const script: Script = { id: 'target', name: 'test task', adapter: 'sample' }
type Storage = Awaited<ReturnType<typeof startStorage>>

async function fixture(run: (storage: Storage) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'masc-lifecycle-'))
  const storage = await startStorage(dir)
  try { await run(storage) } finally {
    try { await storage.close() } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

test('the runner records all phases, executes hooks and releases the target before the final event', async () => fixture(async ({ database, historyQueries }) => {
  const calls: string[] = []
  const events: RunStageEvent[] = []
  const lifecycle: RunnerLifecycle = {
    resourceKeys: () => ['device:shared'],
    prepare: async (target, options) => {
      calls.push('prepare')
      options.report?.('game', 'completed')
      return { script: { ...target, prepared: true }, target: { kind: 'other' }, close: async () => { calls.push('close') } }
    },
    before: async target => { assert.equal(target.prepared, true); calls.push('before') },
    after: async (_target, _options, outcome) => { calls.push(`after:${outcome}`) },
    stage: event => events.push(event),
  }
  const runner = new Runner(database, historyQueries, () => {}, () => { calls.push('finished') }, {}, lifecycle)
  try {
    runner.register('sample', async (_target, options) => {
      calls.push('script')
      options.started?.()
      options.output?.({ sample: 42 })
    })
    const { done } = await runner.startAsync(script)
    await assert.rejects(runner.startAsync({ ...script, id: 'other' }), /占用/)
    const run = await done
    assert.deepEqual(calls, ['prepare', 'before', 'script', 'after:success', 'close', 'finished'])
    assert.deepEqual(events.map(event => `${event.stage}:${event.status}`), [
      'prepare-game:started', 'game:completed', 'prepare-game:completed',
      'start-script:started', 'start-script:completed', 'complete-script:started', 'complete-script:completed',
      'finish-task:started', 'finish-task:completed',
    ])
    assert.deepEqual(run.output, { sample: 42 })
    assert.deepEqual((await database.get('runs', run.id))?.stages, events)
  } finally { await runner.close() }
}))

test('a failed pre-launch hook skips execution and still cleans up the prepared target', async () => fixture(async ({ database, historyQueries }) => {
  const calls: string[] = []
  const runner = new Runner(database, historyQueries, () => {}, () => {}, {}, {
    prepare: async target => ({ script: target, target: { kind: 'other' }, close: async () => { calls.push('close') } }),
    before: async () => { throw new Error('prepare override failed') },
    after: async () => { calls.push('after') },
  })
  try {
    runner.register('sample', async () => { calls.push('run') })
    const result = await (await runner.startAsync(script)).done
    assert.equal(result.status, 'error')
    assert.deepEqual(calls, ['close'])
    assert(result.stages?.some(event => event.stage === 'complete-script' && event.status === 'skipped'))
    assert(result.stages?.some(event => event.stage === 'finish-task' && event.status === 'completed'))
  } finally { await runner.close() }
}))

test('restart marks unfinished stages as interrupted and records that cleanup was not confirmed', async () => fixture(async ({ database, historyQueries }) => {
  const started = new Date().toISOString()
  await database.put('runs', { id: 'previous', scriptId: script.id, name: 'previous', status: 'running', logs: [], started,
    stages: [{ runId: 'previous', scriptId: script.id, adapter: 'sample', sequence: 1, stage: 'prepare-game', status: 'started', at: started }] })
  const runner = new Runner(database, historyQueries, () => {})
  await runner.recoverInterrupted()
  const result = await runner.getAsync('previous')
  assert.equal(result?.status, 'error')
  assert.deepEqual(result?.stages?.map(event => [event.stage, event.status]), [
    ['prepare-game', 'started'], ['prepare-game', 'failed'], ['start-script', 'skipped'],
    ['complete-script', 'skipped'], ['finish-task', 'failed'],
  ])
}))
