import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { override, overrideView } from '@polyforge/workspace';
import { Guard, Slots } from '../../src/guard/index.ts';

test('concurrent overrides see the preceding turn and replay exactly the applied settings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { hub: 'one', root, slots: new Slots({ job: 1, heavy: 1, task: 1 }), stepTimeoutMs: 60000,
    bus: { publish() {} }, pendingwrites: { async enqueue() {} }, async stop() {} };
  const guard = new Guard(options);
  const header = { lane: 'example', steps: [{ id: 'work', run: 'session' }], params: { count: '1' } };
  await guard.open('one', { project: 'p', header }, { models: ['pi:p/default'] });
  const [first, second] = await Promise.all([
    guard.settings('one', run => override(run, { step: 'work', models: ['claude:opus'], operator: 'a' })),
    guard.settings('one', run => override(run, { step: 'work', param: { name: 'count', value: '3' }, operator: 'b' })),
  ]);
  assert.equal(first.step.params, undefined);
  assert.deepEqual(second.step.effective, ['claude:opus']);
  assert.deepEqual(second.step.params, [{ name: 'count', value: '3', by: 'b' }]);
  assert.equal(guard.ledger('one').length, 3);
  const kept = guard.get('one').settings;
  await guard.apply('one', { kind: 'step.started', step: 'work', session: 'judged' });
  await guard.apply('one', { kind: 'step.handed_off', session: 'judged' });
  await guard.apply('one', { kind: 'decision', action: 'rework', target: 'work', why: 'again' }, guard.get('one'));
  assert.deepEqual([guard.get('one').rework, guard.get('one').settings], [1, kept], 'a rework keeps the overrides');
  const live = await guard.apply('one', { kind: 'step.started', step: 'work', session: 'live', model: 'claude:opus' });
  const updated = await guard.settings('one', run => override(run, { step: 'work', clear_models: true }));
  assert.equal(updated.step.model_effect_scope, 'next_dispatch');
  assert.deepEqual(updated.step.effective, ['pi:p/default']);
  assert.equal(updated.step.source, 'host.default_models');
  await assert.rejects(guard.settings('one', run => override(run, { step: 'work', skip: true })), /running/);
  assert.equal(guard.get('one').seq, live.seq + 1);
  assert.equal(guard.get('one').session, 'live');
  await guard.close();
  const replay = new Guard(options);
  await replay.recover();
  assert.deepEqual(overrideView(replay.get('one')).steps, [updated.step]);
  assert.equal(replay.ledger('one').filter(e => e.change.kind === 'run.settings').length, 3);
});

test('released settings survive restart outside the seal and replay only on the next claim', async t => {
  const root = await mkdtemp(join(tmpdir(), 'park-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { hub: 'one', root, slots: new Slots({ job: 1, heavy: 1, task: 1 }), stepTimeoutMs: 0,
    bus: { publish() {} }, pendingwrites: { async enqueue() {} }, async stop() {} };
  const guard = new Guard(options);
  const lane = { project: 'p', header: { lane: 'example', steps: [{ id: 'work', run: 'session' }, { id: 'tail', run: 'session' }] } };
  const opened = await guard.open('one', lane, { models: ['pi:p/default'] });
  const sealed = await guard.apply('one', { kind: 'decision', action: 'park', why: 'env: repair' }, opened);
  await Promise.all([
    guard.settings('one', run => ({ ...override(run, { step: 'work', models: ['claude:opus'] }), defer: 'work' })),
    guard.settings('one', run => ({ ...override(run, { step: 'tail', skip: true }), defer: 'tail' })),
  ]);
  assert.deepEqual(guard.get('one'), sealed);
  await guard.close();
  const restart = new Guard(options);
  await restart.recover();
  assert.deepEqual(restart.get('one'), sealed);
  assert.deepEqual(restart.pendingSettings(sealed)?.steps, ['work', 'tail']);
  await restart.close();
  const takeover = new Guard({ ...options, crashpoint(point, _, kind) {
    if (kind === 'run.resumed' && point === 'afterAppend') throw new Error('crash');
  } });
  await assert.rejects(takeover.open('one', lane, {}), /crash/);
  await takeover.close();
  const replay = new Guard(options);
  await replay.recover();
  const run = replay.get('one');
  assert.equal(run.status, 'active');
  assert.deepEqual(run.settings.models, ['pi:p/default']);
  assert.deepEqual(run.settings.step, { work: { models: ['claude:opus'] }, tail: { skip: true } });
  assert.equal(replay.pendingSettings(sealed), undefined);
  await replay.close();
});
