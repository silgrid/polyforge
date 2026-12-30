import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configChecks, configFields, defaultWorkflow, parseProjectSettings, settingsProblems, withoutButler, type ProjectSettings } from '../src/project-settings.ts';

const sample: ProjectSettings = {
  memory_policy: { record: ['决定'], skip: [] },
  butler: { auto_run: true, file: [{ lane: 'ship', goal: 'demo', count: ['pf', 'run'], min: 2, every_minutes: 30 }],
    ticket: { models: ['pi:butler-ticket'] } },
  default_workflow: 'epic',
  workflows: {
    develop: {
      step: {
        build: { models: ['pi:build-model'], params: { mode: 'strict' }, skip: false },
        merge: { by: 'human' },
      },
    },
  },
};

function refuses(value: unknown, key: string) {
  assert.throws(() => parseProjectSettings(value), (error: Error & { key?: string }) => {
    assert.equal(error.key, key);
    assert.match(error.message, /^(Invalid project settings|Expected list): /);
    assert.ok(error.message.includes(key));
    return true;
  });
}

test('project settings accept the closed settings shape without a hub binding', () => {
  assert.deepEqual(parseProjectSettings(sample), sample);
  assert.deepEqual(parseProjectSettings({}), {});
  const key = parseProjectSettings(sample, 'project');
  assert.equal(key, sample);
});

test('project settings reject unknown keys and any hub binding', () => {
  assert.throws(() => parseProjectSettings({ hub: 'demo' }), (error: Error & { key?: string }) => {
    assert.equal(error.key, 'settings.hub');
    assert.match(error.message, /Invalid project settings: settings\.hub \(allowed: memory_policy, butler, default_workflow, workflows\)/);
    return true;
  });
  refuses({ default_workflow: 'develop', extra: true }, 'settings.extra');
});

test('settingsProblems names every unknown key and leaves the rest as it was', () => {
  assert.deepEqual(settingsProblems(sample), { unknown: [], rest: sample });
  const stored = { ...sample, old: 1, butler: { project: { models: ['pi:a'] }, ...sample.butler },
    workflows: { develop: { step: { ...sample.workflows!.develop!.step, 'a.b': { skip: true, wait: 5 } } } } };
  const before = structuredClone(stored);
  const found = settingsProblems(stored);
  assert.deepEqual(found.unknown.sort(), ['butler.project', 'old', 'workflows.develop.step.a.b.wait']);
  assert.deepEqual(found.rest, { ...sample, workflows: { develop: { step: { ...sample.workflows!.develop!.step, 'a.b': { skip: true } } } } });
  assert.deepEqual(stored, before);
});

test('settingsProblems drops a step or memory policy that held only unknown keys, and names an invalid value without a rest', () => {
  assert.deepEqual(settingsProblems({ memory_policy: { keep: [] }, butler: { project: {} }, workflows: { develop: { step: { build: { wait: 5 } } } } }),
    { unknown: ['memory_policy.keep', 'butler.project', 'workflows.develop.step.build.wait'], rest: { butler: {}, workflows: { develop: { step: {} } } } });
  assert.deepEqual(settingsProblems({ old: 1, butler: { auto_run: 'yes' } }), { unknown: ['old'], invalid: 'butler.auto_run' });
  assert.deepEqual(settingsProblems({ butler: { auto_run: 'yes', project: {}, file: ['x', { old: 1 }], ticket: { old: 1 } }, workflows: 1, old: 1 }),
    { unknown: ['butler.project', 'butler.file[1].old', 'butler.ticket.old', 'old'], invalid: 'butler.auto_run' });
  assert.deepEqual(settingsProblems([]), { unknown: [], invalid: 'settings' });
  assert.deepEqual(settingsProblems({ butler: { ticket: {} } }), { unknown: [], invalid: 'butler.ticket.models' });
  assert.deepEqual(settingsProblems({ memory_policy: {} }), { unknown: [], invalid: 'memory_policy' });
});

test('project settings validate unique canonical model candidates on step and butler chains', () => {
  const step = (models: unknown) => ({ workflows: { develop: { step: { build: { models } } } } });
  refuses(step(['demo']), 'settings.workflows.develop.step.build.models[0]');
  refuses(step(['opencode:demo']), 'settings.workflows.develop.step.build.models[0]');
  refuses(step(['pi:']), 'settings.workflows.develop.step.build.models[0]');
  refuses(step('pi:demo'), 'settings.workflows.develop.step.build.models');
  refuses(step(['pi:demo', 'pi: demo']), 'settings.workflows.develop.step.build.models[1]');
  refuses({ butler: { ticket: { models: ['bad'] } } }, 'settings.butler.ticket.models[0]');
  assert.deepEqual(parseProjectSettings(step(['pi:demo', 'claude:demo'])).workflows?.develop?.step?.build?.models, ['pi:demo', 'claude:demo']);
});

test('project settings validate memory policy lists and require one of them', () => {
  refuses({ memory_policy: {} }, 'settings.memory_policy');
  refuses({ memory_policy: { record: ['a', 'a'] } }, 'settings.memory_policy.record');
  refuses({ memory_policy: { skip: [' '] } }, 'settings.memory_policy.skip[0]');
  assert.deepEqual(parseProjectSettings({ memory_policy: { skip: [] } }).memory_policy, { skip: [] });
});

test('config checks apply the caller wording to every primitive rule', () => {
  const { text, nonblank, string, bool, count } = configChecks('Invalid demo settings');
  const schema = configFields({ name: string, enabled: bool, workers: count, tag: text(s => s.startsWith('@')) }, ['name'], 'Invalid demo settings');
  const rule = (key: string, message: RegExp) => (error: Error & { key?: string }) => {
    assert.equal(error.key, key);
    assert.match(error.message, message);
    return true;
  };
  assert.throws(() => schema({ name: ' ', workers: 1 }, 'demo'), rule('demo.name', /^Invalid demo settings: demo\.name$/));
  assert.throws(() => schema({ name: 'ok', enabled: 'yes' }, 'demo'), rule('demo.enabled', /^Invalid demo settings: demo\.enabled$/));
  assert.throws(() => schema({ name: 'ok', workers: 0 }, 'demo'), rule('demo.workers', /^Invalid demo settings: demo\.workers$/));
  assert.throws(() => schema({ name: 'ok', workers: 1.5 }, 'demo'), rule('demo.workers', /^Invalid demo settings: demo\.workers$/));
  assert.throws(() => schema({ name: 'ok', tag: 'plain' }, 'demo'), rule('demo.tag', /^Invalid demo settings: demo\.tag$/));
  assert.throws(() => schema({ name: 'ok', extra: 1 }, 'demo'), rule('demo.extra', /\(allowed: name, enabled, workers, tag\)$/));
  assert.throws(() => configFields({ name: string }, ['name'], 'Invalid demo settings')({}, 'demo'), rule('demo.name', /^Invalid demo settings: demo\.name$/));
  assert.throws(() => configFields({ name: string }, ['name'], 'Invalid demo settings')(null, 'demo'), rule('demo', /^Invalid demo settings: demo$/));
  assert.equal(nonblank('x'), true);
  assert.equal(nonblank(' '), false);
  assert.doesNotThrow(() => schema({ name: 'ok', enabled: true, workers: 2, tag: '@ok' }, 'demo'));
});

test('project settings validate butler filing rules and step fields', () => {
  refuses({ butler: { auto_run: 1 } }, 'settings.butler.auto_run');
  refuses({ butler: { auto_start: true } }, 'settings.butler.auto_start');
  refuses({ butler: { file: [{ lane: 'ship', goal: 'demo', count: [], min: 1, every_minutes: 5 }] } }, 'settings.butler.file[0].count');
  refuses({ butler: { file: [{ lane: 'ship', goal: 'demo', count: ['pf'], min: 0, every_minutes: 5 }] } }, 'settings.butler.file[0].min');
  refuses({ butler: { ticket: {} } }, 'settings.butler.ticket.models');
  refuses({ butler: { project: { models: ['pi:a'] } } }, 'settings.butler.project');
  refuses({ butler: { ticket: { models: 'pi:a' } } }, 'settings.butler.ticket.models');
  refuses({ butler: { ticket: { models: ['pi:a', 'pi:a'] } } }, 'settings.butler.ticket.models[1]');
  refuses({ butler: { ticket: { models: ['pi:a'], extra: true } } }, 'settings.butler.ticket.extra');
  assert.deepEqual(parseProjectSettings({ butler: { ticket: { models: [] } } }), { butler: { ticket: { models: [] } } });
  assert.deepEqual(parseProjectSettings({ workflows: {} }).workflows, {});
  assert.deepEqual(parseProjectSettings({ workflows: { develop: {} } }).workflows, { develop: {} });
  assert.deepEqual(parseProjectSettings({ workflows: { develop: { step: {} } } }).workflows, { develop: { step: {} } });
  refuses({ workflows: 'develop' }, 'settings.workflows');
  refuses({ workflows: { ' ': {} } }, 'settings.workflows. ');
  refuses({ workflows: { develop: { extra: true } } }, 'settings.workflows.develop.extra');
  refuses({ workflows: { develop: { step: { ' ': {} } } } }, 'settings.workflows.develop.step. ');
  refuses({ workflows: { develop: { step: { build: {} } } } }, 'settings.workflows.develop.step.build');
  refuses({ workflows: { develop: { step: { build: { skip: true, by: 'human' } } } } }, 'settings.workflows.develop.step.build');
  refuses({ workflows: { develop: { step: { build: { params: {} } } } } }, 'settings.workflows.develop.step.build.params');
  refuses({ workflows: { develop: { step: { build: { params: { '2bad': 'x' } } } } } }, 'settings.workflows.develop.step.build.params.2bad');
  refuses({ workflows: { develop: { step: { build: { params: { ok: 'a\nb' } } } } } }, 'settings.workflows.develop.step.build.params.ok');
  refuses({ workflows: { develop: { step: { build: { params: { ok: 'x'.repeat(257) } } } } } }, 'settings.workflows.develop.step.build.params.ok');
  refuses({ workflows: { develop: { step: { build: { by: 'robot' } } } } }, 'settings.workflows.develop.step.build.by');
});

test('project settings reject the old top-level step key and keep same-named steps in workflows apart', () => {
  assert.throws(() => parseProjectSettings({ step: {} }), { key: 'settings.step' });
  const two = parseProjectSettings({ workflows: {
    develop: { step: { build: { skip: true } } },
    ship: { step: { build: { by: 'human' } } },
  } });
  assert.equal(two.workflows?.develop?.step?.build?.skip, true);
  assert.equal(two.workflows?.ship?.step?.build?.by, 'human');
});

test('a workflow has an agent of its own per project: a note, models, or both', () => {
  const settings: ProjectSettings = { workflows: { develop: { agent: { note: '先跑冒烟\n再说', models: ['pi:p/m:high'] }, step: {} }, note: { agent: { note: '短一点' } } } };
  assert.equal(parseProjectSettings(settings), settings);
  refuses({ workflows: { develop: { agent: {} } } }, 'settings.workflows.develop.agent');
  refuses({ workflows: { develop: { agent: { note: ' ' } } } }, 'settings.workflows.develop.agent.note');
  refuses({ workflows: { develop: { agent: { models: ['nope'] } } } }, 'settings.workflows.develop.agent.models[0]');
  refuses({ workflows: { develop: { agent: { access: 'look' } } } }, 'settings.workflows.develop.agent.access');
});

test('settings written before a workflow had an agent read as one: its models for every workflow that names none, the rest of butler gone', () => {
  const old = { default_workflow: 'note', butler: { auto_run: true, file: 1, ticket: { models: ['pi:old'] } },
    workflows: { develop: { step: { build: { skip: true } } }, epic: { agent: { models: ['pi:own'] } }, note: { agent: { note: '短一点' } } } };
  const before = structuredClone(old);
  assert.deepEqual(withoutButler(old, ['develop', 'epic', 'note', 'integrate']), { default_workflow: 'note', workflows: {
    develop: { step: { build: { skip: true } }, agent: { models: ['pi:old'] } }, epic: { agent: { models: ['pi:own'] } },
    note: { agent: { note: '短一点', models: ['pi:old'] } }, integrate: { agent: { models: ['pi:old'] } } } });
  assert.deepEqual(old, before);
  assert.deepEqual(withoutButler({ butler: { auto_run: true } }, ['develop']), {});
  const now = { workflows: {} };
  assert.equal(withoutButler(now, ['develop']), now);
});

test('project settings validate default_workflow and resolve it to develop when absent', () => {
  for (const bad of ['', ' ', 1, null]) refuses({ default_workflow: bad }, 'settings.default_workflow');
  refuses({ default_workflow: ['develop'] }, 'settings.default_workflow');
  assert.equal(parseProjectSettings({ default_workflow: 'a/b' }).default_workflow, 'a/b');
  assert.equal(defaultWorkflow(undefined), 'develop');
  assert.equal(defaultWorkflow(null), 'develop');
  assert.equal(defaultWorkflow({}), 'develop');
  assert.equal(defaultWorkflow({ default_workflow: 'epic' }), 'epic');
});
