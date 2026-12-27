import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runMaa } from './index.ts';
import { inspectProject, loadProject, planRun } from './project.ts';

test('reads JSONC fragments, resolves translations, and plans the selected PI v2 tasks', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cordis-maa-project-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const main = join(directory, 'interface.json');
  await writeFile(main, `{
    // The main interface may be JSONC.
    "interface_version": 2, "name": "Demo", "label": "$title",
    "languages": {"zh_cn": "zh.json"},
    "controller": [{"name":"Android", "type":"Adb", "attach_resource_path":["overlay"], "option":["Controller"]}],
    "resource": [{"name":"Other", "path":["unused"], "controller":["Win"]}, {"name":"Official", "path":["base"], "option":["Resource"]}],
    "task": [{"name":"Main", "entry":"Start", "default_check":true, "option":["Nested"], "pipeline_override":{"Start":{"enabled":true}}}],
    "global_option": ["Global"], "import": ["fragment.json"],
  }`);
  await writeFile(join(directory, 'zh.json'), '{"title":"Translated"}');
  await writeFile(join(directory, 'fragment.json'), JSON.stringify({
    task: [{ name: 'Imported', entry: 'Second', controller: ['Android'] }, { name: 'Restricted', entry: 'Off', resource: ['Other'] }],
    option: {
      Global: { cases: [{ name: 'Default', pipeline_override: { Start: { priority: 1, global: true } } }] },
      Resource: { cases: [{ name: 'Default', pipeline_override: { Start: { priority: 2 } } }] },
      Controller: { cases: [{ name: 'Default', pipeline_override: { Start: { priority: 3 } } }] },
      Nested: { default_case: 'Run', cases: [{ name: 'Run', option: ['Input'], pipeline_override: { Start: { priority: 4 } } }] },
      Input: { type: 'input', inputs: [{ name: 'count', default: '30', pipeline_type: 'int' }], pipeline_override: { Start: { count: '{count}', label: 'x{count}' } } },
    },
  }));

  const summary = await inspectProject(directory);
  assert.equal(summary.label, 'Translated');
  assert.deepEqual(summary.tasks.map((task) => task.name), ['Main', 'Imported', 'Restricted']);
  const project = await loadProject(main);
  const plan = planRun(project, { projectPath: main, tasks: ['Imported', 'Main'] });
  assert.deepEqual(plan.resourcePaths, [join(directory, 'base')]);
  assert.deepEqual(plan.attachedPaths, [join(directory, 'overlay')]);
  assert.deepEqual(plan.tasks.map((task) => task.name), ['Imported', 'Main']);
  assert.deepEqual(plan.tasks[1].override, { Start: { enabled: true, priority: 4, global: true, count: 30, label: 'x30' } });
  assert.deepEqual(planRun(project, { projectPath: main }).tasks.map((task) => task.name), ['Main']);
  assert.throws(() => planRun(project, { projectPath: main, tasks: ['Restricted'] }), /cannot run/i);
  assert.throws(() => planRun(project, { projectPath: main, tasks: [] }), /no tasks/i);
});

test('rejects unsupported versions and circular interface imports', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cordis-maa-invalid-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const main = join(directory, 'interface.json');
  await writeFile(main, '{"interface_version":1}');
  await assert.rejects(inspectProject(main), /version 2/i);
  await writeFile(main, '{"interface_version":2,"import":["interface.json"]}');
  await assert.rejects(inspectProject(main), /circular import/i);
});

test('reports a project error from the isolated worker and preserves cancellation reasons', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cordis-maa-worker-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const projectPath = join(directory, 'interface.json');
  await writeFile(projectPath, '{"interface_version":1}');
  const log = () => undefined;
  await assert.rejects(runMaa({ projectPath }, { signal: AbortSignal.timeout(5_000), log }), /ProjectInterface version 2 is required/);
  const reason = new Error('Cancelled by caller');
  await assert.rejects(runMaa({ projectPath }, { signal: AbortSignal.abort(reason), log }), (error) => error === reason);
});

test('inspects and applies explicit ProjectInterface option values', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cordis-maa-options-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'interface.json'), JSON.stringify({
    interface_version: 2, name: 'Options',
    controller: [{ name: 'ADB', type: 'Adb' }],
    resource: [{ name: 'Base', path: ['resource'] }],
    task: [{ name: 'Run', entry: 'Start', default_check: true, option: ['Choice', 'Toggle', 'Multiple', 'Fields'] }],
    global_option: ['Global'],
    option: {
      Global: { type: 'input', inputs: [{ name: 'name', default: 'default' }], pipeline_override: { Start: { name: '{name}' } } },
      Choice: { cases: [{ name: 'A' }, { name: 'B', pipeline_override: { Start: { select: true } } }] },
      Toggle: { type: 'switch', cases: [{ name: 'No' }, { name: 'Yes', pipeline_override: { Start: { enabled: true } } }] },
      Multiple: { type: 'checkbox', max_count: 2, cases: [
        { name: 'First', pipeline_override: { Start: { order: 1 } } },
        { name: 'Second', pipeline_override: { Start: { order: 2 } } },
      ] },
      Fields: { type: 'input', inputs: [
        { name: 'count', default: '1', pipeline_type: 'int', verify: '^\\d+$' },
        { name: 'password', password: true },
      ], pipeline_override: { Start: { count: '{count}' } } },
    },
    pretask: { exec: 'example', option: ['Toggle', 'Fields'] },
  }));
  const summary = await inspectProject(directory);
  assert.deepEqual(summary.globalOptions, ['Global']);
  assert.deepEqual(summary.tasks[0].options, ['Choice', 'Toggle', 'Multiple', 'Fields']);
  assert.deepEqual(summary.options.find((entry) => entry.name === 'Choice')!.cases.map((entry) => entry.name), ['A', 'B']);
  assert.equal(summary.options.find((entry) => entry.name === 'Fields')!.inputs[1].password, true);
  assert.equal(summary.options.find((entry) => entry.name === 'Fields')!.inputs[1].default, undefined);

  const project = await loadProject(directory);
  const input = { projectPath: directory };
  const plan = planRun(project, {
    ...input, options: { Global: { name: 'override' }, Choice: 'B', Toggle: true, Multiple: ['Second', 'First'], Fields: { count: '7' } },
  });
  assert.deepEqual(plan.tasks[0].override, { Start: { name: 'override', select: true, enabled: true, order: 2, count: 7 } });
  // A password input has no default; at run time it carries the revealed value, otherwise an empty string.
  assert.deepEqual(JSON.parse(plan.pretasks[0].optionArgument!), { Toggle: 'Yes', Fields: { count: '7', password: '' } });
  assert.throws(() => planRun(project, { ...input, options: { Unknown: true } }), /unknown option/i);
  assert.throws(() => planRun(project, { ...input, options: { Choice: true } }), /case name/i);
  assert.throws(() => planRun(project, { ...input, options: { Multiple: ['Unknown'] } }), /unknown case/i);
  assert.throws(() => planRun(project, { ...input, options: { Multiple: 'First' } }), /array of case names/i);
  assert.throws(() => planRun(project, { ...input, options: { Fields: { extra: 'no' } } }), /unknown input/i);
  assert.throws(() => planRun(project, { ...input, options: { Fields: { count: 'abc' } } }), /needs a value/i);
  // Passwords are sealed by the plugin and revealed only for a run, so planRun accepts the revealed value.
  const revealed = planRun(project, { ...input, options: { Fields: { password: 'placeholder' } } });
  assert.deepEqual(JSON.parse(revealed.pretasks[0].optionArgument!).Fields, { count: '1', password: 'placeholder' });
});
