import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createApp } from './app.ts'
import { blocklyDraftCollection, publishedNodeCollection } from './blockly.ts'
import type { Run } from './execution.ts'
import type { RunStageEvent } from './run-lifecycle.ts'
import type { Workflow, WorkflowProgram, WorkflowRun, WorkflowStatement, WorkflowStep, WorkflowValue } from './workflow-model.ts'

type Draft = { id: string; name: string; revision: number; workspace: object; versions: number[] }
type Release = { id: string; name: string; version: number }
type Sources = { published: { id: string; name: string; versions: number[] }[]; nodes: { id: string }[] }
type Recorded = WorkflowRun & { stepList: WorkflowStep[] }

const token = 'workflow-blockly-token'
// Nothing listens on this port: a send through this channel is attempted and fails.
const smtp = { host: '127.0.0.1', port: 2525, security: 'tls', username: '', password: '', from: 'from@example.com', to: ['to@example.com'] }

async function serve(t: TestContext) {
  const base = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(base, 'masc-workflow-blockly-'))
  let app: Awaited<ReturnType<typeof createApp>> | undefined
  t.after(async () => {
    try { await app?.close() } finally {
      const target = await realpath(dataDir)
      const local = relative(base, target)
      assert(local.startsWith('masc-workflow-blockly-') && !local.includes(sep))
      await rm(target, { force: true, recursive: true })
    }
  })
  app = await createApp({ dataDir, token })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const bound = app.server.address()
  assert(bound && typeof bound !== 'string')
  const origin = `http://127.0.0.1:${bound.port}`
  const api = `${origin}/api/ui/v1`
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` }
  // A fresh data directory answers nothing until its administrator exists.
  const registered = await fetch(`${origin}/api/auth/register`, { method: 'POST', headers, body: JSON.stringify({ username: 'admin', password: 'Workflow-blockly-1!' }) })
  assert.equal(registered.status, 200, await registered.text())

  async function request<T>(method: 'query' | 'actions', id: string, input: object = {}, expected = 200): Promise<T> {
    const response = await fetch(`${api}/${method}`, {
      method: 'POST', headers: headers, body: JSON.stringify({ id, input }),
    })
    const result = await response.json()
    assert.equal(response.status, expected, `${id}: ${JSON.stringify(result)}`)
    return result.data
  }
  return {
    api, dataDir, origin, headers,
    act: <T>(id: string, input: object = {}) => request<T>('actions', id, input),
    query: <T>(id: string, input: object = {}, status = 200) => request<T>('query', id, input, status),
  }
}

function returnWorkspace(value: object) {
  return { blocks: { languageVersion: 0, blocks: [{ type: 'mas_return', inputs: { VALUE: { block: value } } }] } }
}

const literal = (value: unknown) => ({ type: 'mas_json', fields: { JSON: JSON.stringify(value) } })
const variable = (id: string): WorkflowValue => ({ kind: 'variable', id })
const json = (id: string) => ({ id, name: id, type: 'json' as const, initial: null })

function program(body: WorkflowStatement[], variables: string[] = [], trigger: WorkflowProgram['threads'][number]['trigger'] = { kind: 'manual' }): WorkflowProgram {
  return { revision: 1, variables: variables.map(json), threads: [{ id: 'main', trigger, body }] }
}

async function settled(host: Awaited<ReturnType<typeof serve>>, id: string) {
  const deadline = Date.now() + 10_000
  do {
    const run = await host.query<Recorded>('workflows.run', { id })
    if (!['queued', 'running', 'waiting'].includes(run.status)) return run
    await delay(25)
  } while (Date.now() < deadline)
  assert.fail(`工作流运行 ${id} 未在预期时间内完成`)
}

test('published Blockly nodes keep their workflow versions, data flow, and backed-up drafts', { timeout: 40_000 }, async t => {
  const host = await serve(t)
  const original = { 'a/b': { '~false': false, '~null': null } }
  const producer = await host.act<Draft>('workflows.nodes.save', { name: '生产数据', workspace: returnWorkspace(literal(original)) })
  const producerV1 = await host.act<Release>('workflows.nodes.publish', { id: producer.id, revision: producer.revision })
  const echo = await host.act<Draft>('workflows.nodes.save', { name: '原样回显', workspace: returnWorkspace({ type: 'mas_input' }) })
  const echoV1 = await host.act<Release>('workflows.nodes.publish', { id: echo.id, revision: echo.revision })

  const modulePath = join(host.dataDir, 'fallback.mjs')
  await writeFile(modulePath, `export default ({ input, log }) => { log('原托管参数'); return input }`)
  const savedInput = { source: '保存的托管配置' }
  const script = await host.act<{ id: string }>('scripts.create', { adapter: 'node-module', name: '原托管', modulePath, nodeInput: JSON.stringify(savedInput) })
  const account = await host.act<{ id: string }>('accounts.create', { scriptId: script.id, name: '指定账号', enabled: true })

  const workflow = await host.act<Workflow>('workflows.save', { workflow: { name: 'Blockly 数据流联调', revision: 0, enabled: true, program: program([
    { id: 'produce', kind: 'call-node', nodeId: producerV1.id, version: producerV1.version, output: 'data' },
    { id: 'false-value', kind: 'call-node', nodeId: echoV1.id, version: echoV1.version, input: { kind: 'path', base: variable('data'), path: ['a/b', '~false'] }, output: 'flag' },
    { id: 'null-value', kind: 'call-node', nodeId: echoV1.id, version: echoV1.version, input: { kind: 'path', base: variable('data'), path: ['a/b', '~null'] }, output: 'empty' },
    { id: 'guard', kind: 'try', errorVariable: 'problem', body: [
      { id: 'give-up', kind: 'fail', message: { kind: 'literal', value: '改用保存的托管' } },
      { id: 'unexpected', kind: 'call-node', nodeId: echoV1.id, version: echoV1.version, input: { kind: 'literal', value: '不应执行' } },
    ], handler: [
      { id: 'fallback', kind: 'run-script', scriptId: script.id, accountId: account.id, output: 'saved' },
    ] },
  ], ['data', 'flag', 'empty', 'problem', 'saved']) } })

  async function verifyRun(instance: Awaited<ReturnType<typeof serve>>) {
    const { id } = await instance.act<{ id: string }>('workflows.start', { id: workflow.id })
    const run = await settled(instance, id)
    assert.equal(run.status, 'success', JSON.stringify(run.stepList))
    assert.equal(run.revision, workflow.revision)
    const pinned = run.definition.program.threads[0].body[0]
    assert(pinned.kind === 'call-node' && pinned.version === 1)
    const steps = run.stepList.filter(step => ['call-node', 'run-script', 'fail'].includes(step.kind))
    assert.deepEqual(steps.map(step => [step.statementId, step.status]), [
      ['produce', 'success'], ['false-value', 'success'], ['null-value', 'success'], ['give-up', 'error'], ['fallback', 'success'],
    ])
    assert.deepEqual(run.variables.data, original)
    assert.equal(run.variables.flag, false)
    assert.equal(run.variables.empty, null)
    assert.match(String(run.variables.problem), /改用保存的托管/u)
    assert.deepEqual(run.variables.saved, savedInput)
    const fallback = steps[4]
    // The engine interprets a published node itself: calling one is not a hosted run.
    assert(steps.slice(0, 3).every(step => !step.taskId))
    assert.equal(steps[1].input, false)
    assert.deepEqual(fallback.output, savedInput)
    assert(fallback.taskId)
    const [child] = await instance.query<Run[]>('history.list', { id: fallback.taskId })
    assert.equal(child.name, '原托管 · 指定账号')
    const timeline = await instance.query<RunStageEvent[]>('runs.timeline', { id: fallback.taskId })
    assert(timeline.some(event => event.stage === 'complete-script' && event.status === 'completed'))
    assert(timeline.every(event => event.workflow?.workflowRunId === run.id && event.workflow.workflowNodeId === 'fallback'))
    return run
  }

  const first = await verifyRun(host)
  const newer = await host.act<Draft>('workflows.nodes.save', { id: producer.id, revision: producer.revision, name: '新版数据',
    workspace: returnWorkspace(literal({ 'a/b': { '~false': true, '~null': '新版', missing: '已出现' } })),
  })
  assert.equal((await host.act<Release>('workflows.nodes.publish', { id: newer.id, revision: newer.revision })).version, 2)
  assert.deepEqual((await host.query<Sources>('workflows.sources')).published.find(node => node.id === producer.id)?.versions, [1, 2])
  await verifyRun(host)

  const response = await fetch(`${host.api}/download/backup`, { headers: host.headers })
  assert.equal(response.status, 200)
  const restored = await serve(t)
  const backup = await response.text()
  const result = await restored.act<{ inserted: Record<string, number> }>('backup.restore', { file: backup, confirmed: true })
  assert.equal(result.inserted[blocklyDraftCollection], 2)
  assert.equal(result.inserted[publishedNodeCollection], 3)
  assert.deepEqual(await restored.query<Draft>('workflows.nodes.get', { id: producer.id }), { ...newer, versions: [1, 2] })
  assert.equal((await restored.query<Recorded>('workflows.run', { id: first.id })).status, 'success')
  // Imported workflows arrive disabled so that their triggers stay quiet until the user turns them on.
  assert.equal((await restored.query<Workflow[]>('workflows.list')).find(item => item.id === workflow.id)?.enabled, false)
  await restored.act('scripts.toggle', { id: script.id })
  await restored.act('accounts.toggle', { id: account.id, enabled: true })
  await restored.act('workflows.enable', { id: workflow.id, enabled: true })
  await verifyRun(restored)
  // Published nodes live only in the database: no generated module files are written for them.
  for (const instance of [host, restored]) await assert.rejects(readdir(join(instance.dataDir, 'blockly-artifacts')), { code: 'ENOENT' })
})

test('the workflow editor compiles a workspace into a program the host runs', { timeout: 25_000 }, async t => {
  const host = await serve(t)
  const workspace = { blocks: { languageVersion: 0, blocks: [{ type: 'mas_wf_start_manual', id: 'start', x: 20, y: 20, next: { block: {
    type: 'mas_wf_log', id: 'say', inputs: { VALUE: { block: { type: 'text', id: 'words', fields: { TEXT: '来自工作区' } } } },
  } } }] } }
  const saved = await host.act<Workflow>('workflows.workspace.save', { revision: 0, name: '编译联调', enabled: true, workspace })
  assert.deepEqual(saved.program.threads.map(thread => [thread.id, thread.trigger.kind, thread.body.map(step => step.kind)]), [['start', 'manual', ['log']]])
  const { id } = await host.act<{ id: string }>('workflows.start', { id: saved.id })
  const run = await settled(host, id)
  assert.equal(run.status, 'success')
  assert.deepEqual(run.threads[0].logs?.map(line => line.replace(/^\S+ /u, '')), ['来自工作区'])
})

test('HTTP start blocks answer real requests and contributed nodes follow their plugin', { timeout: 25_000 }, async t => {
  const host = await serve(t)
  const hooked = await host.act<Workflow>('workflows.save', { workflow: { name: '钩子', revision: 0, enabled: true, program: program([
    { id: 'keep', kind: 'set-variable', variable: 'body', value: { kind: 'payload' } },
    { id: 'hold', kind: 'wait', wait: { mode: 'duration', seconds: { kind: 'literal', value: 1 } } },
  ], ['body'], { kind: 'http', name: 'deploy' }) } })
  const address = `${host.origin}/api/workflows/v1/hooks/${hooked.id}/deploy`
  const post = (headers: Record<string, string> = { authorization: `Bearer ${token}` }) =>
    fetch(address, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ ref: 'main' }) })
  assert.equal((await post({})).status, 401)
  const accepted = await post()
  assert.equal(accepted.status, 202, await accepted.clone().text())
  const { runId } = await accepted.json() as { runId: string }
  // The default policy skips a trigger that arrives while the previous run is still going.
  assert.equal((await post()).status, 409)
  const run = await settled(host, runId)
  assert.equal(run.status, 'success')
  assert.equal(run.trigger, 'http')
  assert.deepEqual(run.variables.body, { ref: 'main' })
  await host.act('workflows.enable', { id: hooked.id, enabled: false })
  assert.equal((await post()).status, 404)

  const node = 'notification-center:send'
  const has = async () => (await host.query<Sources>('workflows.sources')).nodes.some(item => item.id === node)
  assert.equal(await has(), true)
  await host.act('plugins.save', { id: 'notification-smtp', config: smtp })
  await host.act('plugins.toggle', { id: 'notification-smtp', enabled: true })
  await assert.rejects(host.act('workflows.save', { workflow: { name: '没选渠道', revision: 0, program: program([{ id: 'tell', kind: 'plugin', node, config: {} }]) } }), /请选择「渠道」/u)
  const notify = await host.act<Workflow>('workflows.save', { workflow: { name: '通知', revision: 0, enabled: true, program: program([
    { id: 'tell', kind: 'plugin', node, config: { channel: 'notification-smtp', target: 'someone@example.com' },
      inputs: { title: { kind: 'literal', value: '联调' }, text: { kind: 'literal', value: '正文' } } },
  ]) } })
  await host.act('plugins.toggle', { id: 'notification-center', enabled: false })
  assert.equal(await has(), false)
  const blocked = await settled(host, (await host.act<{ id: string }>('workflows.start', { id: notify.id })).id)
  assert.equal(blocked.status, 'blocked')
  assert.match(blocked.error ?? '', /notification-center:send|发送通知|通知/u)
  await host.act('plugins.toggle', { id: 'notification-center', enabled: true })
  assert.equal(await has(), true)
  const reached = await settled(host, (await host.act<{ id: string }>('workflows.start', { id: notify.id })).id)
  assert.notEqual(reached.status, 'blocked')
  assert.deepEqual(reached.stepList.map(step => [step.statementId, step.kind]), [['tell', 'plugin']])
})

test('result, lookup, unit and channel blocks compile into what the host runs', { timeout: 40_000 }, async t => {
  const host = await serve(t)
  await host.act('plugins.save', { id: 'notification-smtp', config: smtp })
  await host.act('plugins.toggle', { id: 'notification-smtp', enabled: true })
  const modulePath = join(host.dataDir, 'drops.mjs')
  await writeFile(modulePath, `export default ({ log }) => { log('掉落统计完成'); return { drops: [{ name: '源石', count: 2 }, { name: '龙门币', count: 500 }] } }`)
  const script = await host.act<{ id: string }>('scripts.create', { adapter: 'node-module', name: '刷图', modulePath, nodeInput: '{}' })
  const [account] = await host.query<{ id: string }[]>('accounts.list', { scriptId: script.id })

  const get = (id: string) => ({ type: 'mas_wf_var_get', fields: { VAR: { id } } })
  const words = (value: string) => ({ type: 'text', fields: { TEXT: value } })
  const socket = (inputs: Record<string, object>) => Object.fromEntries(Object.entries(inputs).map(([name, block]) => [name, { block }]))
  const set = (id: string, name: string, value: object, next?: object) => ({ type: 'mas_wf_var_set', id, fields: { VAR: { id: name } }, inputs: socket({ VALUE: value }),
    ...(next ? { next: { block: next } } : {}) })
  const part = (name: string) => ({ type: 'mas_wf_script_result', fields: { VAR: 'result', PART: name } })
  const drops = { type: 'mas_wf_json_get', inputs: socket({ VALUE: part('output'), KEY: words('drops') }) }
  const workspace = { variables: ['result', 'stone', 'names', 'missing', 'count', 'sent'].map(id => ({ id, name: id, type: 'json' })),
    blocks: { languageVersion: 0, blocks: [{ type: 'mas_wf_start_manual', id: 'start', x: 20, y: 20, next: { block: {
      type: 'mas_wf_run_script', id: 'run', fields: { SCRIPT: script.id, ACCOUNT: account.id, RESULT: { id: 'result' } }, next: { block: {
        type: 'controls_if', id: 'check', inputs: socket({ IF0: part('success'), DO0:
          set('find', 'stone', { type: 'mas_wf_json_find', fields: { OP: 'find' }, inputs: socket({ VALUE: drops, KEY: words('name'), EQUALS: words('源石') }) },
            set('join', 'names', { type: 'mas_wf_json_join', inputs: socket({ VALUE: { type: 'mas_wf_json_pluck', inputs: socket({ VALUE: drops, KEY: words('name') }) }, SEPARATOR: words('、') }) },
              set('none', 'missing', { type: 'mas_wf_json_get', inputs: socket({ VALUE: get('result'), KEY: words('nothing'), DEFAULT: words('没有') }) },
                set('size', 'count', { type: 'mas_wf_json_info', fields: { OP: 'length' }, inputs: socket({ VALUE: drops }) })))) }),
        next: { block: { type: 'mas_wf_wait', id: 'nap', fields: { UNIT: 'minutes', FROM: 'now' }, inputs: socket({ AMOUNT: { type: 'math_number', fields: { NUM: 0.0005 } } }), next: { block: {
          type: 'mas_wf_try', id: 'guard', fields: { ERRVAR: { id: 'sent' } }, inputs: socket({ TRY: {
            type: 'mas_wf_plugin', id: 'mail', extraState: { node: 'notification-center:send', name: '发送通知', variants: { key: 'channel', label: '渠道' },
              variantFields: [{ key: 'target', kind: 'string' }], inputs: [{ key: 'title', label: '标题' }, { key: 'text', label: '正文' }] },
            fields: { VARIANT: 'notification-smtp', V_target: 'someone@example.com' }, inputs: socket({ IN_title: words('刷完了'), IN_text: part('summary') }) } }) } } } },
      } } } } }] } }
  const saved = await host.act<Workflow>('workflows.workspace.save', { revision: 0, name: '新积木', workspace })
  const [thread] = saved.program.threads
  assert.deepEqual(thread.body.map(step => step.kind), ['run-script', 'if', 'wait', 'try'])
  assert.deepEqual(thread.body[0], { id: 'run', kind: 'run-script', scriptId: script.id, accountId: account.id, result: 'result' })
  const condition = (thread.body[1] as Extract<WorkflowStatement, { kind: 'if' }>).condition
  assert.deepEqual(condition, { kind: 'json', op: 'get', args: [variable('result'), { kind: 'literal', value: 'success' }] })
  assert.deepEqual((thread.body[2] as Extract<WorkflowStatement, { kind: 'wait' }>).wait, { mode: 'duration', seconds: { kind: 'literal', value: 0.03 } })
  const [mail] = (thread.body[3] as Extract<WorkflowStatement, { kind: 'try' }>).body
  assert.deepEqual(mail, { id: 'mail', kind: 'plugin', node: 'notification-center:send', config: { channel: 'notification-smtp', target: 'someone@example.com' },
    inputs: { title: { kind: 'literal', value: '刷完了' }, text: { kind: 'json', op: 'get', args: [variable('result'), { kind: 'literal', value: 'summary' }] } } })

  const run = await settled(host, (await host.act<{ id: string }>('workflows.start', { id: saved.id })).id)
  assert.equal(run.status, 'success', run.error)
  const result = run.variables.result as { success: boolean; logs: string[]; output: object }
  assert.equal(result.success, true)
  assert(result.logs.some(line => line.includes('掉落统计完成')))
  assert.deepEqual(run.variables.stone, { name: '源石', count: 2 })
  assert.equal(run.variables.names, '源石、龙门币')
  assert.equal(run.variables.missing, '没有')
  assert.equal(run.variables.count, 2)
  assert.equal(typeof run.variables.sent, 'string', 'the send was attempted through the chosen channel and its failure was caught')
  assert.deepEqual(run.stepList.map(step => [step.statementId, step.status]), [['run', 'success'], ['nap', 'success'], ['mail', 'error']])

  // Options on the editor page: how long to wait for a busy device, and what an overdue wait does.
  const options = await host.act<Workflow>('workflows.workspace.save', { id: saved.id, revision: saved.revision, name: '新积木', workspace, options: { busyWaitMinutes: 5, overdue: 'pause' } })
  assert.equal(options.options?.busyWaitMinutes, 5)
  assert.equal(options.options?.overdue, 'pause')
})
