import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { cliDirectories, createMaa, maaInstallation } from './maa.ts'
// @ts-expect-error The loader is plain JavaScript; it resolves the same plugin build the adapter import uses.
import { moduleUrl } from '../../scripts/legacy-plugin-imports.mjs'

// maa-cli is now the script program the host selects; its kind lives with the plugin's native module.
const { maaCliKind } = await import(moduleUrl('maa', 'native-maa.ts', 'native-maa.ts'))

/** The plugin's private directories, inside the test fixture. */
function pluginFiles(root: string) {
  return {
    data: async (...parts: string[]) => { const path = join(root, 'plugin-data', ...parts); await mkdir(path, { recursive: true }); return path },
    work: async () => { const path = join(root, 'plugin-work'); await mkdir(path, { recursive: true }); return path },
  } as unknown as Parameters<typeof createMaa>[0]
}

function adapter(root: string) {
  return createMaa(pluginFiles(root), async () => { throw new Error('原生 MAA 不在本测试范围') })
}

async function fixture(t: TestContext) {
  const home = await realpath(tmpdir())
  const root = await mkdtemp(join(home, 'masc-maa-test-'))
  t.after(async () => {
    const directory = await realpath(root)
    assert.equal(dirname(directory), home)
    await rm(directory, { recursive: true, force: true })
  })
  await mkdir(join(root, 'tasks'))
  await mkdir(join(root, 'profiles'))
  return root
}

test('MAA passes the prepared ADB serial and keeps its optional data and profile settings', async t => {
  const root = await fixture(t)
  const program = { kind: maaCliKind, path: 'maa' }
  const launch = maaInstallation(program, { configRoot: 'config', dataRoot: 'data' })
  assert.equal(launch.command, 'maa')
  assert.equal(launch.env?.MAA_CONFIG_DIR, 'config')
  assert.equal(launch.env?.MAA_DATA_DIR, 'data')
  assert.equal(maaInstallation(program, {}).env, undefined)
  assert.throws(() => maaInstallation(undefined, {}), /maa-cli 脚本程序/)
  // State and cache now live in the plugin's own data directory, kept apart for each MaaCore data folder.
  const files = pluginFiles(root)
  const state = (await cliDirectories(files, 'data')).MAA_STATE_DIR
  assert.ok(state.startsWith(join(root, 'plugin-data')))
  assert.notEqual(state, (await cliDirectories(files)).MAA_STATE_DIR)
  // The ADB serial and the profile reach the command line in the per-account run test below.
})

test('MAA runs a private per-account task while preserving the source task and removing the temporary file', async t => {
  const root = await fixture(t)
  const template = { client_type: 'Official', tasks: [
    { type: 'StartUp', params: { start_game_enabled: true, account_name: 'old-selector' } },
    { type: 'Fight', params: { stage: '1-7' } },
    { type: 'StartUp', variants: [{ params: { account_name: 'another-selector' } }] },
  ] }
  const original = join(root, 'tasks', 'weekday.json')
  const receipt = join(root, 'receipt.json')
  await writeFile(original, JSON.stringify(template))
  await writeFile(join(root, 'profiles', 'mumu.json'), JSON.stringify({ connection: { address: '127.0.0.1:5555' } }))
  await writeFile(join(root, 'run'), `
    const { readFileSync, writeFileSync } = require('node:fs');
    const [file, ...args] = process.argv.slice(2);
    const task = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ file, args, task }));
    console.log(task.tasks[0].params.account_name);
    if (process.env.MAA_LOG === 'info') console.error('[INFO] Task started for ' + task.tasks[0].params.account_name);
  `)
  const lines: string[] = []
  const script = { id: 'maa-test', name: 'MAA test', adapter: 'maa', cwd: root, loginAccount: '0763',
    installation: { kind: maaCliKind, path: process.execPath },
    adapterConfig: { configRoot: root, task: 'unused' },
    accountConfig: { task: 'weekday', profile: 'mumu' } } as Parameters<ReturnType<typeof createMaa>['run']>[0]
  // The prepared device now comes from the run target rather than a script field.
  const target = { kind: 'emulator', adb: { serial: '127.0.0.1:5555' } } as Parameters<ReturnType<typeof createMaa>['run']>[1]['target']
  await adapter(root).run(script, { signal: new AbortController().signal, log: line => lines.push(line), target })
  const received = JSON.parse(await readFile(receipt, 'utf8'))
  assert.equal(received.task.tasks[0].params.account_name, '0763')
  assert.deepEqual(received.task.tasks[1], template.tasks[1])
  assert.equal(received.task.tasks[2].variants[0].params.account_name, '0763')
  assert.deepEqual(received.args, ['--batch', '--profile', 'mumu', '--addr', '127.0.0.1:5555'])
  assert.deepEqual(JSON.parse(await readFile(original, 'utf8')), template)
  await assert.rejects(() => access(received.file), { code: 'ENOENT' })
  assert(lines.includes('[INFO] Task started for [已隐藏账号]'))
  assert(lines.every(line => !line.includes('0763')))
})

test('MAA preflight identifies missing CLI, GUI installation and a task unable to switch before any game runs', async t => {
  const root = await fixture(t)
  const maa = adapter(root)
  const script = { id: 'maa-test', name: 'MAA test', adapter: 'maa', loginAccount: '0763',
    installation: { kind: maaCliKind, path: join(root, 'maa.exe') },
    adapterConfig: { configRoot: root, task: 'daily' } } as Parameters<NonNullable<typeof maa.validateRun>>[0]
  await assert.rejects(async () => maa.validateRun!(script), /找不到 maa-cli/)
  await Promise.all(['maa.exe', 'MAA.dll', 'MAA.deps.json'].map(file => writeFile(join(root, file), '')))
  await assert.rejects(async () => maa.validateRun!(script), /图形版 MAA/)
  await writeFile(join(root, 'tasks', 'daily.json'), JSON.stringify({ tasks: [{ type: 'Fight' }] }))
  await assert.rejects(async () => maa.validateRun!({ ...script, installation: { kind: maaCliKind, path: process.execPath } } as typeof script), /StartUp/)
})
