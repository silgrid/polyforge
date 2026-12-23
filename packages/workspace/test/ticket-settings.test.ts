import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freezeSettings, override, overrideView, paramsView, staleKeys, type ProjectSettings } from '@polyforge/workspace';

const header = { lane: 'small', format: 1 as const, summary: 'test', params: { count: '1', audit: 'on' },
  steps: ['build', 'review'].map(id => ({ id, run: 'session' as const })) };
function fixture() {
  const project = { workflows: { small: { step: {
    build: { models: ['pi:p/fast'], params: { count: '2' } }, review: { skip: true },
  } } } };
  const settings = freezeSettings(project, 'small', ['pi:p/default']);
  project.workflows.small.step.build.models.length = 0;
  project.workflows.small.step.build.params.count = 'changed';
  return { wi: 'one', status: 'active', step: '', lane: { header }, settings };
}

test('freeze selects only the named project and workflow, copies step controls and defaults to host models', () => {
  const cfg: Record<string, ProjectSettings> = {
    p: { workflows: {
      small: { step: {
        build: { params: { count: '4' }, models: ['pi:p/small'] }, review: { skip: true }, merge: { by: 'human' },
      } },
      other: { step: { build: { skip: true }, merge: { by: 'human' } } },
    } },
    q: { workflows: { small: { step: { build: { skip: true } } } } },
  };
  assert.deepEqual(freezeSettings(cfg.p, 'small', ['pi:p/main']), { models: ['pi:p/main'], step: {
    build: { models: ['pi:p/small'], params: { count: '4' } }, review: { skip: true }, merge: { by: 'human' },
  } });
  assert.deepEqual(freezeSettings(cfg.p, 'other', ['pi:p/main']), { models: ['pi:p/main'], step: {
    build: { skip: true }, merge: { by: 'human' },
  } });
  assert.deepEqual(freezeSettings(cfg.p, 'missing', ['pi:p/main']), { models: ['pi:p/main'] });
  assert.deepEqual(freezeSettings(cfg.q, 'small', ['pi:p/host']), { models: ['pi:p/host'], step: { build: { skip: true } } });
  assert.deepEqual(staleKeys(cfg, [header]), [
    'project.p.workflows.other.step.build', 'project.p.workflows.other.step.merge', 'project.p.workflows.small.step.merge',
  ]);
  assert.deepEqual(staleKeys(cfg, []), ['project.p.workflows.other.step.build', 'project.p.workflows.other.step.merge',
    'project.p.workflows.small.step.build', 'project.p.workflows.small.step.merge', 'project.p.workflows.small.step.review',
    'project.q.workflows.small.step.build']);
  const second = { ...header, steps: [{ id: 'merge', run: 'tool:merge' as const }] };
  assert.deepEqual(staleKeys(cfg, [header, second]), ['project.p.workflows.other.step.build', 'project.p.workflows.other.step.merge']);
  assert.deepEqual(staleKeys(cfg, [{ ...header, params: {} }, second]), ['project.p.workflows.other.step.build',
    'project.p.workflows.other.step.merge', 'project.p.workflows.small.step.build.params.count']);
  assert.deepEqual(staleKeys({ p: { workflows: { small: { step: { build: { params: { bogus: 'x' } } } } } } }, [header]),
    ['project.p.workflows.small.step.build.params.bogus']);
});

test('a claim keeps its own memory lists across overrides and restart; only a fresh claim sees edits', () => {
  const memory_policy = { record: ['design'], skip: [] as string[] };
  const project = { butler: { auto_run: true }, memory_policy,
    workflows: { small: { step: { build: { models: ['pi:build'], params: { count: '2' } } } } } };
  const settings = freezeSettings(project, 'small', ['pi:host']);
  memory_policy.record[0] = 'summary';
  memory_policy.skip.push('notes');
  const original = { record: ['design'], skip: [] };
  assert.deepEqual(settings, { models: ['pi:host'], step: project.workflows.small.step, memory_policy: original });
  const run = { ...fixture(), settings };
  const changed = override(run, { step: 'build', models: ['pi:manual'] });
  const restored = { ...run, settings: JSON.parse(JSON.stringify(changed.settings)) };
  assert.deepEqual(restored.settings.memory_policy, original);
  const cleared = override(restored, { step: 'build', clear_models: true });
  assert.deepEqual(cleared.settings.memory_policy, original);
  assert.deepEqual(cleared.result.step.effective, ['pi:build']);
  assert.deepEqual(freezeSettings(project, 'small').memory_policy, { record: ['summary'], skip: ['notes'] });
  assert.deepEqual(freezeSettings({ memory_policy: { record: [] } }, 'small'), { memory_policy: { record: [] } });
  assert.deepEqual(freezeSettings({ memory_policy: { skip: [] } }, 'small'), { memory_policy: { skip: [] } });
  assert.deepEqual(freezeSettings({}, 'small'), {});
});

test('ticket overrides beat frozen step, project and lane defaults; clears reveal the original, not live config', () => {
  const run = fixture();
  const rows = overrideView(run).steps!;
  assert.deepEqual(rows.map(r => [r.id, r.effective, r.source]),
    [['build', ['pi:p/fast'], 'step'], ['review', ['pi:p/default'], 'host.default_models']]);
  const request = { step: 'build', operator: 'me', models: ['pi:provider/model', 'claude:opus'] };
  const first = override(run, request);
  assert.equal(first.result.changed, true);
  assert.equal(first.result.step.models_by, 'me');
  assert.deepEqual(first.result.step.effective, request.models);
  const next = { ...run, settings: first.settings };
  assert.equal(override(next, request).result.changed, false);
  const param = override(next, { step: 'build', param: { name: 'count', value: '3' }, operator: 'me' });
  assert.deepEqual(param.result.step.params, [{ name: 'count', value: '3', by: 'me' }]);
  const changed = { ...next, settings: JSON.parse(JSON.stringify(param.settings)) };
  assert.deepEqual(paramsView(changed).steps![0]!.params, [
    { name: 'audit', value: 'on', source: 'lane' }, { name: 'count', value: '3', source: 'step override' },
  ]);
  const cleared = override(changed, { step: 'build', clear_param: 'count' });
  assert.equal(paramsView({ ...run, settings: cleared.settings }).steps![0]!.params![1]!.value, '2');
  const clearedStep = override({ ...run, settings: cleared.settings }, { step: 'build', clear_models: true }).result.step;
  assert.deepEqual(clearedStep.effective, ['pi:p/fast']);
  assert.equal(clearedStep.source, 'step');
  assert.deepEqual(overrideView(run).steps, rows);
  assert.equal(override(run, { step: 'build', clear_models: true }).result.changed, false);
});

test('live model changes apply on next dispatch only; terminal runs and invalid actions refuse without mutation', () => {
  const run = { ...fixture(), step: 'build', session: 'live' };
  const before = structuredClone(run);
  const models = { step: 'build', models: ['pi:p/new'] };
  assert.equal(override(run, models).result.step.model_effect_scope, 'next_dispatch');
  for (const status of ['done', 'fail']) assert.throws(() => override({ ...run, status }, models));
  for (const request of [{}, { skip: true }, { models: [] }, { models: ['bad'] }, { models: ['pi:x', 'pi:x'] },
    { models: ['pi:a'], skip: true }, { tier: 'cheap' }, { clear_tier: true }, { clear_param: 'missing' },
    { param: { name: 'count', value: '2' } }]) assert.throws(() => override(run, { step: 'build', ...request }));
  for (const value of ['a\nb', 'x'.repeat(257)]) assert.throws(() => override(run, { step: 'review', param: { name: 'count', value } }));
  assert.throws(() => override(run, { step: 'missing', skip: true }));
  assert.throws(() => override(run, { step: 'review', skip: false }));
  assert.deepEqual(run, before);
});

test('a paused ticket retains its overlays without affecting another ticket', () => {
  const run = { ...fixture(), status: 'needs_owner' };
  const { settings } = override(run, { step: 'build', skip: true });
  assert.equal(settings.step?.build?.skip, true);
  assert.equal(override({ ...run, settings }, { step: 'build', skip: false }).settings.step?.build?.skip, undefined);
  assert.equal(fixture().settings.step?.build?.skip, undefined);
});
