import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startStorage } from '../storage-runtime.ts'
import { InstallationRegistry, type InstallationProvider } from './installations.ts'

/**
 * A provider whose only action waits until its signal aborts, so the test can stop the environment
 * or the providing plugin while the action is running.
 */
function waitingProvider() {
  let started!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  const seen: { reason?: unknown; finished: boolean } = { finished: false }
  const provider: InstallationProvider = {
    label: '测试程序', pathKind: 'directory', inspect: async () => ({}),
    actions: [{ id: 'wait', label: '维护', async run(_installation, { signal }) {
      started()
      try {
        await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      } finally {
        seen.reason = signal.reason
        // Cleaning up after the abort takes a moment; dispose must wait for it.
        await new Promise(resolve => setTimeout(resolve, 50))
        seen.finished = true
      }
    } }],
  }
  return { provider, running, seen }
}

async function withRegistry(run: (registry: InstallationRegistry) => Promise<void>) {
  const temporary = await mkdtemp(join(await realpath(tmpdir()), 'masc-installations-'))
  const storage = await startStorage(join(temporary, 'database'))
  try {
    await storage.database.put('installations', {
      id: 'fixture-install', name: '测试安装', kind: 'fixture', path: temporary, enabled: true,
      update: { source: 'none', channel: 'stable', beforeRun: false },
    })
    const registry = await InstallationRegistry.open(storage.database, { mirrorchyan: () => undefined, revealCdk: async () => undefined })
    await run(registry)
  } finally {
    await storage.close()
    await rm(temporary, { recursive: true, force: true })
  }
}

test('stopping the environment aborts a running maintenance action and waits for it to finish', async () => {
  await withRegistry(async registry => {
    const { provider, running, seen } = waitingProvider()
    registry.register('fixture', provider)
    const action = registry.runAction('fixture-install', 'wait').catch((error: unknown) => error)
    await running
    await registry.dispose()
    // Disposing returned only after the action had cleaned up, so nothing writes after the environment stopped.
    assert.equal(seen.finished, true)
    assert.match(String((seen.reason as Error).message), /运行环境已停用/u)
    assert.match(String(((await action) as Error).message), /运行环境已停用/u)
    assert.equal(registry.progress('fixture-install'), undefined)
  })
})

test('disabling the plugin that provides a program aborts its running action', async () => {
  await withRegistry(async registry => {
    const { provider, running, seen } = waitingProvider()
    const unregister = registry.register('fixture', provider)
    const action = registry.runAction('fixture-install', 'wait').catch((error: unknown) => error)
    await running
    unregister()
    const result = await action
    assert.match(String((result as Error).message), /测试程序 插件已停用/u)
    assert.equal(seen.finished, true)
    assert.equal(registry.provider('fixture'), undefined)
    await registry.dispose()
  })
})
