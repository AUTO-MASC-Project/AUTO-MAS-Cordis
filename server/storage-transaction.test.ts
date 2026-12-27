import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseConflictError } from './database.ts'
import type { Run } from './execution.ts'
import { startStorage } from './storage-runtime.ts'

type Storage = Awaited<ReturnType<typeof startStorage>>

async function fixture(run: (storage: Storage) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'masc-transaction-'))
  const storage = await startStorage(dir)
  try { await run(storage) } finally {
    try { await storage.close() } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

function run(id: string, scriptId: string, status: Run['status'], accountId?: string): Run {
  return { id, name: id, scriptId, accountId, status, started: '2026-01-01T00:00:00.000Z', logs: [] }
}

/**
 * Runs a transaction that reads running runs of script `a` by condition, waits until `between` has written through
 * the database outside the transaction, then writes a marker row and commits.
 */
async function interleave(database: Storage['database'], between: () => Promise<void>) {
  const gate = Promise.withResolvers<void>()
  const read = Promise.withResolvers<void>()
  const pending = database.transaction(async tx => {
    const running = await tx.list('runs', { where: { status: 'running', scriptId: 'a' } })
    read.resolve()
    await gate.promise
    await tx.put('runs', run('marker', 'z', 'success'))
    return running.map(row => row.id).sort()
  })
  await read.promise
  try { await between() } finally { gate.resolve() }
  return pending
}

const isConflict = (error: unknown) => error instanceof DatabaseConflictError && /已被其他操作修改/.test(error.message)

test('a filtered read does not conflict with changes to rows outside its condition', async () => fixture(async ({ database }) => {
  await database.put('runs', run('a-running', 'a', 'running'))
  await database.put('runs', run('a-done', 'a', 'success'))
  await database.put('runs', run('b-running', 'b', 'running'))

  const ids = await interleave(database, async () => {
    // Updates of non-matching rows, a new non-matching row and a removed non-matching row.
    await database.put('runs', { ...run('b-running', 'b', 'success'), logs: ['done'] })
    await database.put('runs', { ...run('a-done', 'a', 'error'), error: 'failed' })
    await database.put('runs', run('b-new', 'b', 'running'))
    await database.put('runs', run('a-new-done', 'a', 'cancelled'))
    await database.remove('runs', 'a-done')
  })
  assert.deepEqual(ids, ['a-running'])
  assert.equal((await database.get('runs', 'marker'))?.status, 'success')
}))

test('a filtered read conflicts when a matching row changes', async () => fixture(async ({ database }) => {
  await database.put('runs', run('a-running', 'a', 'running'))
  await assert.rejects(interleave(database, async () => {
    await database.put('runs', { ...run('a-running', 'a', 'running'), logs: ['progress'] })
  }), isConflict)
  assert.equal(await database.get('runs', 'marker'), undefined)
}))

test('a filtered read conflicts when a matching row stops matching or is removed', async () => fixture(async ({ database }) => {
  await database.put('runs', run('a-running', 'a', 'running'))
  await assert.rejects(interleave(database, async () => {
    await database.put('runs', run('a-running', 'a', 'success'))
  }), isConflict)

  await database.put('runs', run('a-other', 'a', 'running'))
  await assert.rejects(interleave(database, async () => {
    await database.remove('runs', 'a-other')
  }), isConflict)
  assert.equal(await database.get('runs', 'marker'), undefined)
}))

test('a filtered read conflicts when a new matching row appears', async () => fixture(async ({ database }) => {
  await database.put('runs', run('b-running', 'b', 'running'))
  await assert.rejects(interleave(database, async () => {
    await database.put('runs', run('a-new', 'a', 'running'))
  }), isConflict)

  // An existing non-matching row that starts to match counts as a new matching row.
  await database.put('runs', run('a-done', 'a', 'success'))
  await assert.rejects(interleave(database, async () => {
    await database.put('runs', run('a-done', 'a', 'running'))
  }), isConflict)
  assert.equal(await database.get('runs', 'marker'), undefined)
}))

/** Runs `work` in a transaction; `pause` inside it waits until `between` has written outside the transaction. */
async function paused<T>(database: Storage['database'], work: (tx: Parameters<Parameters<Storage['database']['transaction']>[0]>[0],
  pause: () => Promise<void>) => Promise<T>, between: () => Promise<void>) {
  const gate = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  const pending = database.transaction(tx => work(tx, () => { reached.resolve(); return gate.promise }))
  pending.catch(() => {})
  await reached.promise
  try { await between() } finally { gate.resolve() }
  return pending
}

test('a full read after a filtered read fails at once when the matching rows changed in between', async () => fixture(async ({ database }) => {
  await database.put('runs', run('a-running', 'a', 'running'))
  await database.put('runs', run('b-running', 'b', 'running'))
  const steps: string[] = []
  await assert.rejects(paused(database, async (tx, pause) => {
    await tx.list('runs', { where: { status: 'running', scriptId: 'a' } })
    await pause()
    try { await tx.list('runs') } catch (error) {
      steps.push(isConflict(error) ? 'full read conflicted' : 'full read failed')
      throw error
    }
    steps.push('full read passed')
  }, async () => { await database.put('runs', run('a-new', 'a', 'running')) }), isConflict)
  assert.deepEqual(steps, ['full read conflicted'])
}))

test('a full read after a filtered read passes when only other rows changed in between', async () => fixture(async ({ database }) => {
  await database.put('runs', run('a-running', 'a', 'running'))
  await database.put('runs', run('b-running', 'b', 'running'))
  const statuses = await paused(database, async (tx, pause) => {
    await tx.list('runs', { where: { status: 'running', scriptId: 'a' } })
    await pause()
    const all = await tx.list('runs')
    await tx.put('runs', run('marker', 'z', 'success'))
    return Object.fromEntries(all.map(row => [row.id, row.status]))
  }, async () => { await database.put('runs', run('b-running', 'b', 'success')) })
  assert.deepEqual(statuses, { 'a-running': 'running', 'b-running': 'success' })
  assert.equal((await database.get('runs', 'marker'))?.status, 'success')
}))

test('editing an account while an unrelated run updates its record commits', async () => fixture(async ({ database }) => {
  await database.put('scripts', { id: 'script', name: 'script', adapter: 'sample' })
  await database.put('scripts', { id: 'other', name: 'other', adapter: 'sample' })
  await database.put('accounts', { id: 'account', scriptId: 'script', name: 'before' } as never)
  await database.put('runs', run('other-run', 'other', 'running'))
  await database.put('runs', run('old-run', 'script', 'success', 'account'))

  const gate = Promise.withResolvers<void>()
  const read = Promise.withResolvers<void>()
  const editing = database.transaction(async tx => {
    // The same check as ScriptManager.assertEditable before saving an account.
    const running = await tx.list('runs', { where: { status: 'running', scriptId: 'script' } })
    assert.equal(running.some(row => row.accountId === 'account'), false)
    const account = await tx.get('accounts', 'account')
    read.resolve()
    await gate.promise
    await tx.put('accounts', { ...account!, name: 'after' })
  })
  await read.promise
  // A run of another script writes its logs and finishes meanwhile.
  await database.put('runs', { ...run('other-run', 'other', 'running'), logs: ['line'] })
  await database.put('runs', run('other-run', 'other', 'success'))
  gate.resolve()
  await editing
  assert.equal((await database.get('accounts', 'account'))?.name, 'after')
}))
