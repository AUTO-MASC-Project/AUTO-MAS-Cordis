import assert from 'node:assert/strict'
import test from 'node:test'
import type { Script } from '../execution.ts'
import type { RunTarget } from '../run-lifecycle.ts'
import type { EmulatorRegistry } from './emulators.ts'
import type { GameProfile, GameRegistry, TargetPlan } from './games.ts'
import type { EnvironmentHost, HostProcess } from './host.ts'
import { prepareEnvironment } from './prepare.ts'

/** A Windows host whose only programs are fake process rows: nothing real is started or ended. */
function fakeHost() {
  const running = new Map<number, string>()
  const terminated: number[] = []
  const started: string[] = []
  let next = 100
  const host: EnvironmentHost = {
    platform: 'win32',
    async command() { return { code: 0, stdout: '' } },
    async start(executable): Promise<HostProcess> {
      const pid = next++
      running.set(pid, executable)
      started.push(executable)
      return { pid, exited: () => !running.has(pid), close: async () => { running.delete(pid) } }
    },
    async desktop(executable) { return [...running].filter(([, name]) => name === executable).map(([pid]) => ({ pid })) },
    async terminate(pid) { terminated.push(pid); running.delete(pid) },
    async pause() {},
  }
  return { host, running, terminated, started }
}

const game = { id: 'game', name: '测试游戏', enabled: true, platform: 'pc', launcher: 'exe', command: process.execPath, timeoutSeconds: 5 } as GameProfile
const parts = (host: EnvironmentHost) => ({ host, emulators: {} as EmulatorRegistry, games: { identity: () => undefined } as unknown as GameRegistry })
const script = (plan: Partial<TargetPlan>) => ({ id: 'script', target: { kind: 'pc', launch: 'host', close: 'started', running: 'restart', game, ...plan } }) as unknown as Script
/** The game process the prepared pc target reports. */
function processOf(target: RunTarget) {
  assert.equal(target.kind, 'pc')
  return target.kind === 'pc' ? target.process : undefined
}
const options = (lines: string[]) => ({ signal: new AbortController().signal, log: (line: string) => { lines.push(line) } })

test('a desktop game that already runs is closed and started again by default', async () => {
  const fake = fakeHost()
  fake.running.set(7, process.execPath)
  const lines: string[] = []
  const prepared = await prepareEnvironment(parts(fake.host), script({}), options(lines))
  assert.deepEqual(fake.terminated, [7], 'the process found before the run is ended')
  assert.equal(fake.started.length, 1, 'the run starts a fresh one')
  assert.equal(processOf(prepared.target)?.started, true)
  assert(lines.some(line => line.includes('已在运行，关闭后重新打开')))
  await prepared.close('success')
  assert.equal(fake.running.size, 0, 'the process the run started is closed afterwards')
})

test('reusing a running desktop game neither restarts it nor closes it with the default policy', async () => {
  const fake = fakeHost()
  fake.running.set(7, process.execPath)
  const prepared = await prepareEnvironment(parts(fake.host), script({ running: 'reuse' }), options([]))
  assert.deepEqual(fake.started, [])
  assert.equal(processOf(prepared.target)?.pid, 7)
  assert.equal(processOf(prepared.target)?.started, false)
  await prepared.close('success')
  assert.deepEqual(fake.terminated, [], "'started' never ends a process the run only borrowed")
  assert(fake.running.has(7))
})

test('a script that launches the game itself still gets a fresh start, and only what appeared during the run is closed', async () => {
  const fake = fakeHost()
  fake.running.set(7, process.execPath)
  const prepared = await prepareEnvironment(parts(fake.host), script({ launch: 'script' }), options([]))
  assert.deepEqual(fake.terminated, [7])
  fake.running.set(8, process.execPath)
  await prepared.close('success')
  assert.deepEqual(fake.terminated, [7, 8])
})
