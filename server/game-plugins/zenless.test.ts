import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import type { Script } from '../execution.ts'
import { validateZenlessRun, zenless, zenlessLaunch } from './zenless.ts'
// @ts-expect-error The loader is plain JavaScript; it resolves the same plugin build the adapter import uses.
import { moduleUrl } from '../../scripts/legacy-plugin-imports.mjs'

// Completion is followed by the adapter's log reader rather than a launch pattern.
const { ZenlessLog } = await import(moduleUrl('zenless', 'game-plugins/zenless-log.ts', 'lib/game-plugins/zenless-log.ts'))

const accounts = [
  'instance_list:',
  '  - idx: 1',
  '    active: true',
  '    active_in_od: true',
  '  - idx: 2',
  '    active: false',
  '    active_in_od: false',
].join('\n')

async function install() {
  const root = await mkdtemp(join(tmpdir(), 'mas-zenless-'))
  const command = join(root, 'OneDragon-RuntimeLauncher.exe')
  const yaml = join(root, 'config', 'one_dragon.yml')
  await mkdir(dirname(yaml))
  await writeFile(command, '')
  await writeFile(yaml, accounts)
  return { root, command, yaml, async close() {
    const resolved = await realpath(root)
    assert.equal(dirname(resolved), await realpath(tmpdir()))
    assert.match(basename(resolved), /^mas-zenless-/u)
    await rm(resolved, { recursive: true })
  } }
}

test('Zenless verifies a named instance and follows only its one-dragon completion log', async t => {
  const app = await install()
  t.after(app.close)
  // The launcher folder comes from the selected script program; the config keeps only the instance settings.
  const installation = { path: app.root }
  const saved = await zenless.prepare!({ command: app.command, instance: 1 }, undefined, { installation })
  const launch = await zenlessLaunch(saved, {}, installation)
  assert.deepEqual(launch.args, ['-o', '-c', '-i', '1'])
  assert.deepEqual((await zenlessLaunch(saved, { instance: 2 }, installation)).args, ['-o', '-c', '-i', '2'])
  assert.equal(launch.cwd, await realpath(app.root))
  assert.equal(launch.logs.directory, join(launch.cwd, '.log'))
  assert(launch.logs.filenames.test('log.txt'))
  const other = new ZenlessLog(new Set(), (idx: number) => `实例 ${idx}`, 1)
  other.line('指令[ 运行应用组 ] 执行成功 返回状态 全部结束')
  assert.equal(other.success, false)
  const done = new ZenlessLog(new Set(), (idx: number) => `实例 ${idx}`, 1)
  done.line('指令[ 一条龙 ] 执行成功 返回状态 全部结束')
  assert.equal(done.success, true)
  await assert.rejects(() => zenlessLaunch(saved, { instance: 3 }, installation), /实例 3 不存在/)
  await assert.rejects(() => zenlessLaunch(saved, { instance: '1,2' }, installation), /实例编号/)
})

test('Zenless prevents launcher fallback when the installation only runs its active instance', async t => {
  const app = await install()
  t.after(app.close)
  await writeFile(app.yaml, `${accounts}\ninstance_run: 仅运行当前\n`)
  assert.deepEqual((await zenlessLaunch({ command: app.command, instance: 1 }, {}, { path: app.root })).args, ['-o', '-c', '-i', '1'])
  await assert.rejects(() => zenlessLaunch({ command: app.command, instance: 2 }, {}, { path: app.root }), /仅运行当前/)
})

test('Zenless preflight detects a detached UAC launcher without starting any process', async t => {
  const app = await install()
  t.after(app.close)
  const script: Script = { id: 'zenless', name: '示例', adapter: 'zenless',
    adapterConfig: { command: app.command, instance: 1 }, installation: { path: app.root } } as Script
  const { signal } = new AbortController()
  await assert.rejects(() => validateZenlessRun(script, signal, async probeSignal => {
    assert.equal(probeSignal, signal)
    return false
  }), /管理员权限/)
  await validateZenlessRun(script, signal, async () => true)
})
