import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createBlocklyProjects, createPublishedNodes, publishedNodeCollection } from './blockly.ts'
import { nodeModule } from './node-module.ts'
import { startStorage } from './storage-runtime.ts'

type Block = { type: string; fields?: object; inputs?: Record<string, { block: Block }>; next?: { block: Block } }
const input = (block: Block) => ({ block })
const text = (value: string): Block => ({ type: 'text', fields: { TEXT: value } })
const statement = (type: string, value: Block, next?: Block): Block => ({ type, inputs: { VALUE: input(value) }, ...(next ? { next: input(next) } : {}) })
const workspace = (...blocks: Block[]) => ({ blocks: { languageVersion: 0, blocks } })

async function fixture(t: TestContext) {
  const base = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(base, 'masc-blockly-'))
  const storage = await startStorage(dataDir)
  const { database: store } = storage
  t.after(async () => {
    await storage.close()
    const target = await realpath(dataDir)
    const local = relative(base, target)
    assert(local.startsWith('masc-blockly-') && !local.includes(sep))
    await rm(target, { force: true, recursive: true })
  })
  return { store, dataDir, editor: createBlocklyProjects(store), published: createPublishedNodes(store, dataDir) }
}

test('saved Blockly revisions publish immutable Node modules and retain structured outputs', async t => {
  const { dataDir, editor, published } = await fixture(t)
  const value: Block = { type: 'math_arithmetic', fields: { OP: 'ADD' }, inputs: {
    A: input({ type: 'mas_path', fields: { PATH: 'stats.value' } }), B: input({ type: 'math_number', fields: { NUM: 1 } }),
  } }
  const node = workspace(statement('mas_log', text('workbench'), statement('mas_return', {
    type: 'mas_object', fields: { KEY: 'answer' }, inputs: { VALUE: input(value) },
  })))
  const draft = await editor.save({ name: '读取输入', workspace: node })
  assert.deepEqual((await editor.get(draft.id)).workspace, node)
  assert.match(editor.preview(node).source, /export default/u)
  const first = await editor.publish({ id: draft.id, revision: draft.revision })
  assert.deepEqual(await editor.publish({ id: draft.id, revision: draft.revision }), first)
  const saved = await editor.save({ id: draft.id, revision: draft.revision, name: '第二版', workspace: workspace(statement('mas_return', text('new'))) })
  await assert.rejects(editor.save({ id: draft.id, revision: draft.revision, name: '旧版本', workspace: node }), /版本|修改/u)
  await assert.rejects(editor.publish({ id: draft.id, revision: draft.revision }), /版本|修改/u)
  assert.equal((await editor.publish({ id: saved.id, revision: saved.revision })).version, 2)
  assert.deepEqual(await published.list(), [{ id: draft.id, name: '第二版', versions: [1, 2],
    ports: { 1: { inputs: [], outputs: [] }, 2: { inputs: [], outputs: [] } } }])

  const frozen = await published.resolve(draft.id, 1)
  assert.equal(frozen.name, '读取输入')
  assert.equal(dirname(frozen.modulePath), join(dataDir, 'blockly-artifacts'))
  assert.match(basename(frozen.modulePath), /^[a-f0-9]{64}\.mjs$/u)
  const log: string[] = []
  let output: unknown
  await nodeModule.run({ id: 'node', name: '读取输入', adapter: 'node-module', modulePath: frozen.modulePath, nodeInput: { stats: { value: 41 } } }, {
    signal: new AbortController().signal, log: line => log.push(line), output: value => { output = value },
  })
  assert.deepEqual(log, ['workbench'])
  assert.deepEqual(output, { answer: 42 })
})

test('Blockly compilation rejects unsupported code and revalidates restored artifacts', async t => {
  const { editor, published, store } = await fixture(t)
  const unsupported = workspace({ type: 'raw_javascript', fields: { CODE: 'unsupported' } })
  const saved = await editor.save({ name: '未完成', workspace: unsupported })
  assert.throws(() => editor.preview(unsupported), /积木/u)
  await assert.rejects(editor.publish({ id: saved.id, revision: saved.revision }), /积木/u)
  assert.deepEqual(await published.list(), [])
  assert.throws(() => editor.preview(workspace(statement('mas_return', { type: 'mas_path', fields: { PATH: 'foo.constructor' } }))), /路径/u)
  await assert.rejects(published.resolve('../node', 1), /节点/u)

  const draft = await editor.save({ name: '字面量', workspace: workspace(statement('mas_return', text('` ${notCode}'))), source: 'rejected input' })
  await editor.publish({ id: draft.id, revision: draft.revision, source: 'rejected input' })
  const { modulePath } = await published.resolve(draft.id, 1)
  assert.doesNotMatch(await readFile(modulePath, 'utf8'), /rejected input/u)
  await writeFile(modulePath, 'tampered file')
  await assert.rejects(published.resolve(draft.id, 1), /模块文件/u)
  const row = (await store.list(publishedNodeCollection))[0]
  // Simulate a corrupted backup read from disk, outside the program type.
  await store.put(publishedNodeCollection, { ...row, program: JSON.parse('[{"kind":"native-code","value":"do not run"}]') })
  await assert.rejects(published.resolve(draft.id, 1), /节点/u)
})

test('compiled conditions execute only the selected branch and report deliberate failures', async t => {
  const { editor, published } = await fixture(t)
  const name = { type: 'mas_path', fields: { PATH: 'name' } }
  const literal = '` ${notCode}';
  const node = workspace({ type: 'controls_if', inputs: {
    IF0: input({ type: 'logic_compare', fields: { OP: 'EQ' }, inputs: { A: input(name), B: input(text('allowed')) } }),
    DO0: input(statement('mas_return', text(literal))),
    ELSE: input(statement('mas_fail', text('拒绝运行'))),
  } })
  const draft = await editor.save({ name: '检查条件', workspace: node })
  await editor.publish({ id: draft.id, revision: draft.revision })
  const { modulePath } = await published.resolve(draft.id, 1)
  let output: unknown
  const run = (name: string) => nodeModule.run({ id: 'node', name: '检查条件', adapter: 'node-module', modulePath, nodeInput: { name } }, {
    signal: new AbortController().signal, log() {}, output: value => { output = value },
  })
  await run('allowed')
  assert.equal(output, literal)
  await assert.rejects(run('other'), /拒绝运行/u)
})

test('generated Blockly limits a long log before publishing it to stdout', async t => {
  const { editor, published } = await fixture(t)
  const message = 'x'.repeat(20_000)
  const draft = await editor.save({ name: '日志长度限制', workspace: workspace(
    statement('mas_log', text('普通日志'), statement('mas_log', text(message))),
  ) })
  const release = await editor.publish({ id: draft.id, revision: draft.revision })
  const { modulePath } = await published.resolve(release.id, release.version)
  const logs: string[] = []
  await nodeModule.run({ id: 'bounded-log', name: '日志长度限制', adapter: 'node-module', modulePath }, {
    signal: new AbortController().signal, log: line => logs.push(line),
  })
  assert.equal(logs.length, 2)
  assert.equal(logs[0], '普通日志')
  assert.equal(logs[1].length, 16_000)
  assert(logs[1] === message.slice(0, 16_000))
})
