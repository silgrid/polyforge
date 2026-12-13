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
    bus: { publish() {} }, pendingwrites: { async enqueue() {} }, async stop() {}, async message() { return undefined; } };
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
  const live = await guard.apply('one', { kind: 'step.started', step: 'work', session: 'live', model: 'claude:opus' });
  const updated = await guard.settings('one', run => override(run, { step: 'work', clear_models: true }));
  assert.equal(updated.step.model_effect_scope, 'next_dispatch');
  assert.deepEqual(updated.step.effective, ['pi:p/default']);
  await assert.rejects(guard.settings('one', run => override(run, { step: 'work', skip: true })), /running/);
  assert.equal(guard.get('one').seq, live.seq + 1);
  assert.equal(guard.get('one').session, 'live');
  await guard.close();
  const replay = new Guard(options);
  await replay.recover();
  assert.deepEqual(overrideView(replay.get('one')).steps, [updated.step]);
  assert.equal(replay.ledger('one').filter(e => e.change.kind === 'run.settings').length, 3);
});
