import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { restoreBackup } from '../backup.ts'
import { startStorage } from '../storage-runtime.ts'
import { migrationBackup, previewMigration } from './index.ts'

test('previews active YAML, archived JSON, and SQLite without changing the source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-preview-'))
  let source: DatabaseSync | undefined
  try {
    await mkdir(join(root, 'config', 'legacy-json'), { recursive: true })
    await mkdir(join(root, 'data'))
    const scripts = join(root, 'config', 'scripts.yaml')
    const scriptSource = `order:
  - uid: script-one
    type: GeneralConfig
  - uid: script-m9a
    type: M9AConfig
  - uid: script-mss
    type: MSSConfig
data:
  script-m9a:
    Info: {Name: Reverse, Path: 'C:\\M9A'}
  script-mss:
    Info: {Name: Stella, Path: 'C:\\MSS'}
  script-one:
    Info: {Name: Demo, RootPath: 'C:\\Demo'}
    Script: {ScriptPath: 'C:\\Demo\\demo.exe'}
    UserData:
      order: [{uid: account-one, type: GeneralUserConfig}]
      data:
        account-one:
          Info: {Name: player, Password: TEST-PASSWORD, PlanMode: plan-one}
          Notify: {ServerChanKey: TEST-SERVER-KEY}
          Opaque:
            CustomInput: retained
            Credential: TEST-CREDENTIAL
            Arguments: [--api-key, TEST-ARGUMENT]
            WebhookUrl: https://example.invalid/TEST-WEBHOOK
            Chain: &cycle {next: *cycle}
`
    await writeFile(scripts, scriptSource)
    await writeFile(join(root, 'config', 'legacy-json', 'ScriptConfig.json'), '{"instances":[]}')
    await writeFile(join(root, 'config', 'legacy-json', 'QueueConfig.json'), JSON.stringify({
      instances: [{ uid: 'queue-one', type: 'QueueConfig' }],
      'queue-one': {
        Info: { Name: 'Daily', TimeEnabled: true },
        SubConfigsInfo: {
          QueueItem: { instances: [{ uid: 'item-one' }], 'item-one': { Info: { ScriptId: 'script-one' } } },
          TimeSet: { instances: [{ uid: 'time-one' }], 'time-one': { Info: { Time: '8:15', Enabled: true, Days: ['Monday', 'Wednesday'] } } },
        },
      },
    }))
    await writeFile(join(root, 'config', 'plans.yaml'), 'order: [{uid: plan-one, type: UniversalPlanConfig}]\ndata: {plan-one: {Info: {Name: Sample plan}}}\n')

    const database = join(root, 'data', 'history.db')
    source = new DatabaseSync(database)
    source.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE records (
        id TEXT, time TEXT, timestamp REAL, date TEXT, username TEXT, script_name TEXT,
        status TEXT, message TEXT, data TEXT, log_path TEXT, log_text_fallback TEXT, storage_errors TEXT
      );
      INSERT INTO records VALUES (
        'run-one', '2026-01-01T01:00:00Z', 1767229200, '2026-01-01', 'player', 'Demo',
        'success', 'OK', '{"items":4}', '2026-01-01/run-one/0.log', 'TEST-RAW-LOG', '[]'
      );`)
    const before = await Promise.all([readFile(database), readFile(database + '-wal')])
    const preview = await previewMigration(root)
    assert.deepEqual(preview.warnings, ['Imported scripts, accounts and schedules are disabled until reviewed.'])
    assert.equal(preview.scripts[0].id, 'script-one')
    assert.equal(preview.scripts[0].name, 'Demo')
    assert.equal(preview.scripts[0].command, 'C:\\Demo\\demo.exe')
    assert.equal(preview.scripts[0].enabled, false)
    assert.deepEqual(preview.scripts.slice(1).map(script => [script.adapter, script.projectPath, script.enabled]),
      [['m9a', 'C:\\M9A', false], ['mss', 'C:\\MSS', false]])
    assert.match(JSON.stringify(preview.scripts[0].legacy), /account-one.*retained/s)
    assert.equal(preview.accounts[0].id, 'account-one')
    assert.equal(preview.accounts[0].scriptId, 'script-one')
    assert.equal(preview.accounts[0].planId, 'plan-one')
    assert.equal(preview.accounts[0].enabled, false)
    assert.deepEqual(preview.queues[0].scriptIds, ['script-one'])
    assert.equal(preview.queues[0].mode, 'daily')
    assert.equal(preview.queues[0].time, '08:15')
    assert.deepEqual(preview.queues[0].weekdays, [1, 3])
    assert.equal(preview.queues[0].enabled, false)
    assert.equal(preview.history[0].id, 'run-one')
    assert.equal(preview.history[0].scriptId, 'script-one')
    assert.equal(preview.history[0].status, 'success')
    assert.doesNotMatch(JSON.stringify(preview), /TEST-(PASSWORD|SERVER-KEY|CREDENTIAL|RAW-LOG|ARGUMENT|WEBHOOK)/)
    assert.equal(await readFile(scripts, 'utf8'), scriptSource)
    assert.deepEqual(await Promise.all([readFile(database), readFile(database + '-wal')]), before)
  } finally {
    source?.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('reports unknown and damaged files, retaining usable old plans and JSON history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-preview-json-'))
  try {
    await mkdir(join(root, 'config'))
    const history = join(root, 'history', '2026-01-01', 'Example')
    await mkdir(history, { recursive: true })
    await writeFile(join(root, 'config', 'scripts.yaml'), 'order: broken\ndata: false')
    await writeFile(join(root, 'config', 'PlanConfig.json'), JSON.stringify({
      instances: [{ uid: 'plan-one', type: 'MaaPlanConfig' }],
      'plan-one': { Info: { Name: 'Example plan' }, Days: { Monday: { Stage: '1-7' } } },
    }))
    await writeFile(join(history, '05-00-00.json'), '{"maa_result":"Success!","sanity":60}')
    const preview = await previewMigration(root)
    assert.equal(preview.scripts.length, 0)
    assert.equal(preview.plans[0].id, 'plan-one')
    assert.equal(preview.plans[0].name, 'Example plan')
    assert.equal(preview.history[0].started, '2026-01-01T01:00:00.000Z')
    assert.equal(preview.history[0].status, 'success')
    assert(preview.warnings.some(item => item.includes('config/scripts.yaml')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('translates explicit legacy paths and related profiles with stable IDs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-target-migration-'))
  try {
    await mkdir(join(root, 'config'))
    const emulators = join(root, 'config', 'emulators.yaml')
    const emulatorSource = `order: [{uid: emulator-one, type: EmulatorConfig}]
data:
  emulator-one:
    Info: {Name: Demo Emulator, Type: mumu, Path: 'C:\\MuMu\\Manager.exe', MaxWaitTime: 300}
`
    await writeFile(emulators, emulatorSource)
    await writeFile(join(root, 'config', 'scripts.yaml'), `order:
  - {uid: legacy-maa, type: MaaConfig}
  - {uid: script-one, type: GeneralConfig}
data:
  legacy-maa:
    Info: {Name: MAA GUI, Path: 'C:\\MAA'}
    Emulator: {Id: emulator-one, Index: '3'}
  script-one:
    Info: {Name: Demo Script, RootPath: 'C:\\Demo'}
    Script: {ScriptPath: 'runner.exe', Arguments: 'TEST-SCRIPT-SECRET'}
    Game: {Enabled: true, Type: Client, Path: 'D:\\Game\\Game.exe', Arguments: 'TEST-GAME-SECRET'}
`)

    const preview = await previewMigration(root, { includeHistory: false })
    assert.equal(preview.history.length, 0)
    assert.equal(preview.scripts[0].cwd, 'C:\\MAA')
    assert.equal(preview.scripts[0].emulatorId, 'emulator-one')
    assert.deepEqual((preview.scripts[0].legacy as { device: unknown }).device, { emulatorId: 'emulator-one', index: '3' })
    assert.equal(preview.scripts[1].command, 'C:\\Demo\\runner.exe')
    assert.equal(preview.scripts[1].enabled, false)
    assert.equal(preview.emulators[0].id, 'emulator-one')
    assert.equal(preview.emulators[0].address, '')
    assert.equal(preview.emulators[0].enabled, false)
    assert.equal(preview.games[0].command, 'D:\\Game\\Game.exe')
    assert.equal(preview.games[0].enabled, false)
    assert.equal(preview.scripts[1].gameId, preview.games[0].id)
    assert.equal((await previewMigration(root, { includeHistory: false })).games[0].id, preview.games[0].id)
    assert.doesNotMatch(JSON.stringify(migrationBackup(preview)), /TEST-(SCRIPT|GAME)-SECRET/)
    assert.equal(await readFile(emulators, 'utf8'), emulatorSource)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('migration backup adds new rows without replacing saved rows on repeat', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-repeat-migration-'))
  const storage = await startStorage(join(root, 'destination'))
  const store = storage.database
  try {
    await mkdir(join(root, 'config'))
    await writeFile(join(root, 'config', 'scripts.yaml'), 'order: [{uid: script-one, type: GeneralConfig}]\ndata: {script-one: {Info: {Name: Source}}}\n')
    const preview = await previewMigration(root, { includeHistory: false })
    const payload = JSON.stringify(migrationBackup(preview))
    assert.equal((await restoreBackup(store, payload)).inserted.scripts, 1)
    await store.put('scripts', { ...(await store.get('scripts', 'script-one'))!, id: 'script-one', name: 'Locally edited', enabled: true })
    assert.equal((await restoreBackup(store, payload)).inserted.scripts, 0)
    assert.equal((await store.get('scripts', 'script-one'))?.name, 'Locally edited')
    assert.equal((await store.get('scripts', 'script-one'))?.enabled, true)
  } finally {
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('migrates MAA display remarks and login selectors independently', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mas-account-migration-'))
  const storage = await startStorage(join(root, 'destination'))
  const store = storage.database
  try {
    await mkdir(join(root, 'config'))
    await writeFile(join(root, 'config', 'scripts.yaml'), `order: [{uid: maa, type: MaaConfig}, {uid: general, type: GeneralConfig}]
data:
  maa:
    Info: {Name: Legacy MAA}
    UserData:
      order: [{uid: suffix, type: MaaUserConfig}, {uid: official, type: MaaUserConfig}, {uid: bilibili, type: MaaUserConfig}]
      data:
        suffix: {Info: {Name: Main remark, Id: '0042', Server: Official, Password: TEST-ACCOUNT-PASSWORD}}
        official: {Info: {Name: Full phone remark, Id: '00012345678'}}
        bilibili: {Info: {Name: Alternate remark, Id: 'bili-demo', Server: Bilibili}}
  general:
    Info: {Name: General}
    UserData:
      order: [{uid: generic, type: GeneralUserConfig}]
      data:
        generic: {Info: {Name: Generic remark, Id: 'unrelated'}}
`)
    const preview = await previewMigration(root, { includeHistory: false })
    const expected = [['Main remark', '0042'], ['Full phone remark', '000****5678'], ['Alternate remark', 'bili-demo'], ['Generic remark', undefined]]
    assert.deepEqual(preview.accounts.map(({ name, loginAccount }) => [name, loginAccount]), expected)

    const payload = JSON.stringify(migrationBackup(preview))
    assert.doesNotMatch(payload, /00012345678|TEST-ACCOUNT-PASSWORD/)
    assert.equal((await restoreBackup(store, payload)).inserted.accounts, 4)
    assert.deepEqual((await store.list('accounts')).map(({ name, loginAccount }) => [name, loginAccount]), expected)
  } finally {
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})
