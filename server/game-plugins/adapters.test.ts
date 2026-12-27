import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { officialPluginIds, builtinPluginGroup } from '../builtin-sources.ts'
import type { Script } from '../execution.ts'
import { runObservedProcess, type NativeObservation } from '../native-program.ts'
import { blueArchiveLaunch } from './baah.ts'
import { betterGiLaunch } from './bettergi.ts'
import { createMaa } from './maa.ts'

const adapterIds = officialPluginIds.filter(id => builtinPluginGroup(id) === 'adapter')
const maa = createMaa({} as Parameters<typeof createMaa>[0], async () => { throw new Error('原生 MAA 不在本测试范围') })

/**
 * Each adapter module exports its specification, or a factory taking the plugin's private files. The specification is all
 * the catalog test needs, so the factories get no usable files.
 */
async function adapterSpecs() {
  return Promise.all(adapterIds.map(async id => {
    const module: Record<string, unknown> = await import(`./${id}.ts`)
    const factory = Object.entries(module).find(([name]) => name.toLowerCase() === `create${id}`)?.[1]
    const spec = (typeof factory === 'function' ? factory({}, async () => '') : module[id]) as { id: string } | undefined
    assert.ok(spec, `专项 ${id} 没有导出规格或工厂`)
    return spec
  }))
}

type Rules = { success: RegExp; failure?: RegExp; successClearsFailure?: boolean }

/**
 * The completion rules the removed nativeAdapter applied, now written as an observation: a run succeeds only on a completion
 * line written after the start, a failure line fails it unless a later success clears it.
 */
function observation({ success, failure, successClearsFailure }: Rules): NativeObservation {
  let complete = false
  let failed: string | undefined
  return {
    get complete() { return complete },
    consume(line) {
      if (failure?.test(line)) failed = line
      if (success.test(line)) {
        complete = true
        if (successClearsFailure) failed = undefined
      }
    },
    finish(processError) {
      if (failed) throw new Error(failed)
      if (processError) throw processError
      if (!complete) throw new Error('程序退出但未报告完成')
    },
  }
}

function launcher(root: string, args: string[]): Script {
  return { id: 'test', name: 'test', adapter: 'test', command: process.execPath, cwd: root, args } as Script
}

async function workspace(callback: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'cordis-mas-game-'))
  try { await callback(root) } finally { await rm(root, { recursive: true, force: true }) }
}

test('game adapter entries use unique ids and distinct upstream options', async () => {
  const specs = await adapterSpecs()
  assert.deepEqual(specs.map(spec => spec.id), adapterIds)
  assert.equal(new Set(specs.map(spec => spec.id)).size, specs.length)
  assert.ok(specs.length >= 5)
  // The maa-cli command line (`run <task> --batch --profile …`) is checked by the per-account run in maa.test.ts.
})

test('the optional MAA directories round-trip through its editor as blank paths', async () => {
  // The maa-cli executable is now the selected script program; the remaining optional paths stay blank.
  const config = await maa.prepare!({}, undefined, undefined)
  assert.deepEqual(config, { mode: 'cli', configRoot: '', dataRoot: '', profile: '' })
  assert.deepEqual(await maa.prepare!(config, config, undefined), config)
})

test('native profile selection verifies account overrides without falling back', async () => {
  await workspace(async root => {
    await mkdir(join(root, 'User', 'OneDragon'), { recursive: true })
    await writeFile(join(root, 'User', 'OneDragon', 'Daily Run.json'), '{}')
    await mkdir(join(root, 'BAAH_CONFIGS'))
    await writeFile(join(root, 'BAAH_CONFIGS', 'second.json'), '{}')
    assert.deepEqual((await betterGiLaunch({ installRoot: root, command: 'BetterGI.exe' }, { profile: 'Daily Run' })).args,
      ['startOneDragon', 'Daily Run'])
    assert.deepEqual((await blueArchiveLaunch({ installRoot: root, command: 'BAAH.exe' }, { profile: 'second.json' })).args,
      ['second.json'])
    await assert.rejects(() => betterGiLaunch({ installRoot: root, command: 'BetterGI.exe' }, { profile: 'missing' }), /不存在/)
    await assert.rejects(() => blueArchiveLaunch({ installRoot: root, command: 'BAAH.exe' }, { profile: '../other' }), /配置名称/)
  })
})

test('a GUI launcher must emit a fresh completion record even when it exits with code zero', async () => {
  await workspace(async root => {
    const path = join(root, 'task.log')
    await writeFile(path, 'DONE\n')
    const files = { directory: root, filenames: /^task\.log$/u }
    const rules = { success: /DONE/u, failure: /FAILED/u }
    const run = (extra: string) => runObservedProcess(
      launcher(root, ['-e', `require('node:fs').appendFileSync(process.argv[1], ${JSON.stringify(extra)})`, path]),
      options, files, observation(rules))
    const lines: string[] = []
    const options = { signal: new AbortController().signal, log: (line: string) => lines.push(line) }
    await assert.rejects(() => run(''), /未报告完成/)
    await appendFile(path, 'DONE\n')
    await assert.rejects(() => run('FAILED\nDONE\n'), /FAILED/)
    await run('启动任务\nDONE\n')
    assert.ok(lines.includes('启动任务'))
  })
})

test('a native process can report recovery after retrying its own task', async () => {
  await workspace(async root => {
    const path = join(root, 'task.log')
    await runObservedProcess(
      launcher(root, ['-e', `require('node:fs').writeFileSync(process.argv[1], 'FAILED\\nDONE\\n')`, path]),
      { signal: new AbortController().signal, log: () => {} },
      { directory: root, filenames: /^task\.log$/u },
      observation({ success: /DONE/u, failure: /FAILED/u, successClearsFailure: true }))
  })
})

test('a native launcher that stays open is stopped after its fresh completion log', async () => {
  await workspace(async root => {
    await runObservedProcess(
      launcher(root, ['-e', "require('node:fs').writeFileSync('task.log', 'DONE\\n'); setInterval(() => {}, 1000)"]),
      { signal: AbortSignal.timeout(7000), log: () => {} },
      { directory: root, filenames: /^task\.log$/u },
      observation({ success: /DONE/u }), { closeOnCompletion: true })
  })
})
