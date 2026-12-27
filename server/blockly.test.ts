import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createBlocklyProjects, createPublishedNodes, publishedNodeCollection } from './blockly.ts'
import { runBlocklyProgram } from './blockly-compiler.ts'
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
  const published = createPublishedNodes(store)
  /** Runs a published version the way the workflow engine does: interpreted, with its log lines collected. */
  const run = async (id: string, version: number, input: unknown = {}) => {
    const logs: string[] = []
    const output = runBlocklyProgram((await published.program(id, version)).program, input, line => logs.push(line))
    return { output, logs }
  }
  return { store, editor: createBlocklyProjects(store), published, run }
}

test('saved Blockly revisions publish immutable programs that the engine interprets with structured outputs', async t => {
  const { editor, published, run } = await fixture(t)
  const value: Block = { type: 'math_arithmetic', fields: { OP: 'ADD' }, inputs: {
    A: input({ type: 'mas_path', fields: { PATH: 'stats.value' } }), B: input({ type: 'math_number', fields: { NUM: 1 } }),
  } }
  const node = workspace(statement('mas_log', text('workbench'), statement('mas_return', {
    type: 'mas_object', fields: { KEY: 'answer' }, inputs: { VALUE: input(value) },
  })))
  const draft = await editor.save({ name: '读取输入', workspace: node })
  assert.deepEqual((await editor.get(draft.id)).workspace, node)
  // The workspace trial run interprets the same program, with nothing written to disk.
  const trial = editor.preview(node, { stats: { value: 1 } })
  assert.equal('source' in trial, false)
  assert.deepEqual({ output: trial.output, logs: trial.logs, error: trial.error }, { output: { answer: 2 }, logs: ['workbench'], error: undefined })
  const first = await editor.publish({ id: draft.id, revision: draft.revision })
  assert.deepEqual(await editor.publish({ id: draft.id, revision: draft.revision }), first)
  const saved = await editor.save({ id: draft.id, revision: draft.revision, name: '第二版', workspace: workspace(statement('mas_return', text('new'))) })
  await assert.rejects(editor.save({ id: draft.id, revision: draft.revision, name: '旧版本', workspace: node }), /版本|修改/u)
  await assert.rejects(editor.publish({ id: draft.id, revision: draft.revision }), /版本|修改/u)
  assert.equal((await editor.publish({ id: saved.id, revision: saved.revision })).version, 2)
  assert.deepEqual(await published.list(), [{ id: draft.id, name: '第二版', versions: [1, 2],
    ports: { 1: { inputs: [], outputs: [] }, 2: { inputs: [], outputs: [] } } }])

  const frozen = await published.program(draft.id, 1)
  assert.equal(frozen.name, '读取输入')
  assert.deepEqual(await run(draft.id, 1, { stats: { value: 41 } }), { output: { answer: 42 }, logs: ['workbench'] })
  assert.deepEqual(await run(draft.id, 2), { output: 'new', logs: [] })
})

test('Blockly compilation rejects unsupported code and revalidates programs read back from storage', async t => {
  const { editor, published, store } = await fixture(t)
  const unsupported = workspace({ type: 'raw_javascript', fields: { CODE: 'unsupported' } })
  const saved = await editor.save({ name: '未完成', workspace: unsupported })
  assert.throws(() => editor.preview(unsupported), /积木/u)
  await assert.rejects(editor.publish({ id: saved.id, revision: saved.revision }), /积木/u)
  assert.deepEqual(await published.list(), [])
  assert.throws(() => editor.preview(workspace(statement('mas_return', { type: 'mas_path', fields: { PATH: 'foo.constructor' } }))), /路径/u)
  await assert.rejects(published.program('../node', 1), /节点/u)

  const draft = await editor.save({ name: '字面量', workspace: workspace(statement('mas_return', text('` ${notCode}'))), source: 'rejected input' })
  await editor.publish({ id: draft.id, revision: draft.revision, source: 'rejected input' })
  const { program } = await published.program(draft.id, 1)
  assert.doesNotMatch(JSON.stringify(program), /rejected input/u, 'a client cannot hand in its own code')
  const row = (await store.list(publishedNodeCollection))[0]
  // Simulate a corrupted backup read from disk, outside the program type.
  await store.put(publishedNodeCollection, { ...row, program: JSON.parse('[{"kind":"native-code","value":"do not run"}]') })
  await assert.rejects(published.program(draft.id, 1), /节点/u)
})

test('interpreted conditions execute only the selected branch and report deliberate failures', async t => {
  const { editor, run } = await fixture(t)
  const name = { type: 'mas_path', fields: { PATH: 'name' } }
  const literal = '` ${notCode}'
  const node = workspace({ type: 'controls_if', inputs: {
    IF0: input({ type: 'logic_compare', fields: { OP: 'EQ' }, inputs: { A: input(name), B: input(text('allowed')) } }),
    DO0: input(statement('mas_return', text(literal))),
    ELSE: input(statement('mas_fail', text('拒绝运行'))),
  } })
  const draft = await editor.save({ name: '检查条件', workspace: node })
  await editor.publish({ id: draft.id, revision: draft.revision })
  assert.equal((await run(draft.id, 1, { name: 'allowed' })).output, literal)
  await assert.rejects(run(draft.id, 1, { name: 'other' }), /拒绝运行/u)
  assert.equal(editor.preview(node, { name: 'other' }).error, '拒绝运行', 'the trial run reports the failure instead of throwing')
})

test('an interpreted Blockly node limits the length of a long log line', async t => {
  const { editor, run } = await fixture(t)
  const message = 'x'.repeat(20_000)
  const draft = await editor.save({ name: '日志长度限制', workspace: workspace(
    statement('mas_log', text('普通日志'), statement('mas_log', text(message))),
  ) })
  const release = await editor.publish({ id: draft.id, revision: draft.revision })
  const { logs } = await run(release.id, release.version)
  assert.equal(logs.length, 2)
  assert.equal(logs[0], '普通日志')
  assert.equal(logs[1].length, 16_000)
  assert(logs[1] === message.slice(0, 16_000))
})
