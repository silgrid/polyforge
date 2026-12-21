import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './world.ts';
import type { LaneHeader } from '@polyforge/contract';

const header: LaneHeader = { format: 1, lane: 'jobs', summary: 'jobs', steps: [{ id: 'work', run: 'session', brief: 'work.md' }] };

test('owner pause closes the dispatch, resume wakes the butler, cancel fails only after hub confirmation', async t => {
  const updates: string[] = [];
  let offline = true;
  const w = world(t, header, {
    async inject() { return 'recalled'; },
    progress(run) { updates.push(run.status); },
    async cancel() { if (offline) throw Error('offline'); },
  });
  const { tools, wi, owner, guard } = w;
  await w.start();
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'work' });
  assert.match(w.calls.at(-1)!, /recalled/);
  assert.equal((await tools.pause(wi)).status, 'needs_owner');
  assert.deepEqual(w.calls.slice(-2), ['revoke', 'stop']);
  assert.equal((await tools.resume(wi)).awaiting, 'butler');
  await assert.rejects(tools.cancel(wi), /offline/);
  assert.equal(guard.get(wi).status, 'active');
  offline = false;
  assert.equal((await tools.cancel(wi)).status, 'fail');
  assert.equal(guard.ledger(wi).filter(e => e.change.kind === 'decision').length, 2, 'the pause and the cancel are two decisions');
  assert.ok(updates.includes('needs_owner'));
  assert.equal(updates.at(-1), 'fail');
});

test('ticket settings survive replay and never change an active dispatch', async t => {
  const w = world(t, header);
  const { guard, wi, tools, owner } = w;
  await w.start();
  const results = await Promise.all([
    guard.settings(wi, run => ({ settings: { ...run.settings, models: ['claude:chosen'] }, result: run.seq })),
    guard.settings(wi, run => ({ settings: { ...run.settings, extra: true }, result: run.settings.models })),
  ]);
  assert.deepEqual(results, [1, ['claude:chosen']]);
  assert.equal(guard.ledger(wi).length, 3);
  await guard.recover();
  assert.equal(guard.get(wi).settings.extra, true);
  assert.deepEqual(guard.get(wi).settings.models, ['claude:chosen']);
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'work' });
  await guard.settings(wi, () => ({ settings: {}, result: null }));
  assert.equal(guard.get(wi).session, 's');
});

test('a stale handoff cannot append after another caller closed the step', async t => {
  const w = world(t, header);
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  const send = () => w.tools.call(w.worker, '/step/handoff', { status: 'done', body: 'ok' });
  const both = await Promise.allSettled([send(), send()]);
  assert.equal(both.filter(x => x.status === 'fulfilled').length, 1);
  const { readFileSync } = await import('node:fs');
  assert.equal(readFileSync(`${w.dir}/handoffs.jsonl`, 'utf8').trim().split('\n').length, 1);
});
