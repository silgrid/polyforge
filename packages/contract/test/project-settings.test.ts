import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configChecks, configFields, defaultWorkflow, parseProjectSettings, type ProjectSettings } from '../src/project-settings.ts';

const sample: ProjectSettings = {
  models: ['pi:example/model', 'claude:demo:high'],
  task: { models: ['pi:task-model'] },
  memory_policy: { record: ['决定'], skip: [] },
  butler: { auto_run: true, file: [{ lane: 'ship', goal: 'demo', count: ['pf', 'run'], min: 2, every_minutes: 30 }],
    project: { models: ['pi:butler-project'] }, ticket: { models: ['pi:butler-ticket'] } },
  default_workflow: 'micro',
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
  assert.deepEqual(parseProjectSettings({ task: { models: [] } }).task?.models, []);
});

test('project settings reject unknown keys and any hub binding', () => {
  assert.throws(() => parseProjectSettings({ hub: 'demo' }), (error: Error & { key?: string }) => {
    assert.equal(error.key, 'settings.hub');
    assert.match(error.message, /Invalid project settings: settings\.hub \(allowed: models, task, memory_policy, butler, default_workflow, workflows\)/);
    return true;
  });
  refuses({ models: ['pi:demo'], extra: true }, 'settings.extra');
});

test('project settings validate unique canonical model candidates and task harnesses', () => {
  refuses({ models: ['demo'] }, 'settings.models[0]');
  refuses({ models: ['codex:demo'] }, 'settings.models[0]');
  refuses({ models: ['pi:'] }, 'settings.models[0]');
  refuses({ models: 'pi:demo' }, 'settings.models');
  refuses({ models: ['pi:demo', 'pi: demo'] }, 'settings.models[1]');
  refuses({ task: { models: ['antigravity:gemini-4-neon-low'] } }, 'settings.task.models');
  refuses({ task: [] }, 'settings.task');
  assert.deepEqual(parseProjectSettings({ models: ['pi:demo', 'claude:demo'] }).models, ['pi:demo', 'claude:demo']);
});

test('project settings validate memory policy lists and require one of them', () => {
  refuses({ memory_policy: {} }, 'settings.memory_policy');
  refuses({ memory_policy: { record: ['a', 'a'] } }, 'settings.memory_policy.record');
  refuses({ memory_policy: { skip: [' '] } }, 'settings.memory_policy.skip[0]');
  assert.deepEqual(parseProjectSettings({ memory_policy: { skip: [] } }).memory_policy, { skip: [] });
});

test('config checks apply the caller wording to every primitive rule', () => {
  const { text, nonblank, string, bool, positive, count } = configChecks('Invalid demo settings');
  const schema = configFields({ name: string, enabled: bool, workers: count, weight: positive, tag: text(s => s.startsWith('@')) }, ['name'], 'Invalid demo settings');
  const rule = (key: string, message: RegExp) => (error: Error & { key?: string }) => {
    assert.equal(error.key, key);
    assert.match(error.message, message);
    return true;
  };
  assert.throws(() => schema({ name: ' ', workers: 1 }, 'demo'), rule('demo.name', /^Invalid demo settings: demo\.name$/));
  assert.throws(() => schema({ name: 'ok', enabled: 'yes' }, 'demo'), rule('demo.enabled', /^Invalid demo settings: demo\.enabled$/));
  assert.throws(() => schema({ name: 'ok', weight: 0 }, 'demo'), rule('demo.weight', /^Invalid demo settings: demo\.weight$/));
  assert.throws(() => schema({ name: 'ok', workers: 1.5 }, 'demo'), rule('demo.workers', /^Invalid demo settings: demo\.workers$/));
  assert.throws(() => schema({ name: 'ok', tag: 'plain' }, 'demo'), rule('demo.tag', /^Invalid demo settings: demo\.tag$/));
  assert.throws(() => schema({ name: 'ok', extra: 1 }, 'demo'), rule('demo.extra', /\(allowed: name, enabled, workers, weight, tag\)$/));
  assert.throws(() => configFields({ name: string }, ['name'], 'Invalid demo settings')({}, 'demo'), rule('demo.name', /^Invalid demo settings: demo\.name$/));
  assert.throws(() => configFields({ name: string }, ['name'], 'Invalid demo settings')(null, 'demo'), rule('demo', /^Invalid demo settings: demo$/));
  assert.equal(nonblank('x'), true);
  assert.equal(nonblank(' '), false);
  assert.doesNotThrow(() => schema({ name: 'ok', enabled: true, workers: 2, weight: 0.5, tag: '@ok' }, 'demo'));
});

test('project settings validate butler filing rules and step fields', () => {
  refuses({ butler: { auto_run: 1 } }, 'settings.butler.auto_run');
  refuses({ butler: { auto_start: true } }, 'settings.butler.auto_start');
  refuses({ butler: { file: [{ lane: 'ship', goal: 'demo', count: [], min: 1, every_minutes: 5 }] } }, 'settings.butler.file[0].count');
  refuses({ butler: { file: [{ lane: 'ship', goal: 'demo', count: ['pf'], min: 0, every_minutes: 5 }] } }, 'settings.butler.file[0].min');
  refuses({ butler: { project: {} } }, 'settings.butler.project.models');
  refuses({ butler: { project: { models: ['bad'] } } }, 'settings.butler.project.models[0]');
  refuses({ butler: { project: { models: ['pi:a'], extra: true } } }, 'settings.butler.project.extra');
  refuses({ butler: { ticket: { models: 'pi:a' } } }, 'settings.butler.ticket.models');
  refuses({ butler: { ticket: { models: ['pi:a', 'pi:a'] } } }, 'settings.butler.ticket.models[1]');
  refuses({ butler: { ticket: { models: ['pi:a'] }, project: { models: ['pi:a'], extra: true } } }, 'settings.butler.project.extra');
  assert.deepEqual(parseProjectSettings({ butler: { project: { models: ['pi:project'] }, ticket: { models: [] } } }),
    { butler: { project: { models: ['pi:project'] }, ticket: { models: [] } } });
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
  assert.throws(() => parseProjectSettings({ step: {} }), (error: Error & { key?: string }) => {
    assert.equal(error.key, 'settings.step');
    assert.match(error.message, /Invalid project settings: settings\.step \(allowed: models, task, memory_policy, butler, default_workflow, workflows\)/);
    return true;
  });
  const two = parseProjectSettings({ workflows: {
    develop: { step: { build: { skip: true } } },
    ship: { step: { build: { by: 'human' } } },
  } });
  assert.equal(two.workflows?.develop?.step?.build?.skip, true);
  assert.equal(two.workflows?.ship?.step?.build?.by, 'human');
});

test('project settings validate default_workflow and resolve it to develop when absent', () => {
  for (const bad of ['', ' ', 1, null]) refuses({ default_workflow: bad }, 'settings.default_workflow');
  refuses({ default_workflow: ['develop'] }, 'settings.default_workflow');
  assert.equal(parseProjectSettings({ default_workflow: 'a/b' }).default_workflow, 'a/b');
  assert.equal(defaultWorkflow(undefined), 'develop');
  assert.equal(defaultWorkflow(null), 'develop');
  assert.equal(defaultWorkflow({}), 'develop');
  assert.equal(defaultWorkflow({ default_workflow: 'micro' }), 'micro');
});
