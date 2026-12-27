import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from 'cordis'
import { owned } from './features.ts'

/** A resource whose opening the test finishes by hand. */
function slowResource<T>() {
  let finish!: (value: T) => void
  let fail!: (error: Error) => void
  const opening = new Promise<T>((resolve, reject) => { finish = resolve; fail = reject })
  return { open: () => opening, finish, fail }
}

test('a plugin stopped while it is still opening a resource releases that resource once it opens', async () => {
  const root = new Context()
  const released: string[] = []
  const resource = slowResource<string>()
  const fork = root.plugin({ name: 'owned-fixture', apply(ctx: Context) {
    void owned(ctx, resource.open, value => { released.push(value) }).catch(() => {})
  } })
  await new Promise(resolve => setImmediate(resolve))
  // Stopped during startup: the release is already registered, so it runs as soon as the resource exists.
  const disposing = fork.dispose()
  assert.deepEqual(released, [])
  resource.finish('handle')
  await disposing
  assert.deepEqual(released, ['handle'])
})

test('a resource that fails to open is not released, and the plugin still stops', async () => {
  const root = new Context()
  const released: string[] = []
  const resource = slowResource<string>()
  let failure: unknown
  const fork = root.plugin({ name: 'owned-failing-fixture', apply(ctx: Context) {
    void owned(ctx, resource.open, value => { released.push(value) }).catch(error => { failure = error })
  } })
  await new Promise(resolve => setImmediate(resolve))
  resource.fail(new Error('打开失败'))
  await fork.dispose()
  assert.deepEqual(released, [])
  assert.equal((failure as Error).message, '打开失败')
})

test('a plugin stopped after its resource opened releases it exactly once', async () => {
  const root = new Context()
  const released: string[] = []
  const fork = root.plugin({ name: 'owned-opened-fixture', async apply(ctx: Context) {
    await owned(ctx, async () => 'opened', value => { released.push(value) })
  } })
  await new Promise(resolve => setImmediate(resolve))
  await fork.dispose()
  await fork.dispose()
  assert.deepEqual(released, ['opened'])
})
