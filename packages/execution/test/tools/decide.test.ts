import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LaneHeader } from '@polyforge/contract';
import { world } from './world.ts';

const header: LaneHeader = { format: 1, lane: 'ask', summary: 'example', steps: [
  { id: 'work', run: 'session', brief: 'work.md' }, { id: 'after', run: 'session', brief: 'after.md' },
] };
const butler = (wi: string) => ({ kind: 'butler', wi } as const);

test('a park hands its question to the owner inbox and cites the step it decides on', async t => {
  const w = world(t, header);
  await w.start();
  await w.tools.call(butler(w.wi), '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  await w.tools.call(w.worker, '/step/handoff', { status: 'fail', body: 'check red' });
  writeFileSync(join(w.dir, 'evidence.jsonl'), [
    { id: 'e-green', step: 'work', label: 'fast', exit: 0 },
    { id: 'e-red', step: 'work', label: 'fast', exit: 1 },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const parked = await w.tools.call(butler(w.wi), '/run/decide',
    { wi: w.wi, action: 'park', question: '红灯可以放行吗？', why: 'check red, awaiting the owner', expect: w.guard.get(w.wi) });
  assert.equal(parked.run.status, 'needs_owner');
  assert.deepEqual(w.calls.filter(c => c.startsWith('ask ')), [`ask owner 红灯可以放行吗？ {"wi":"${w.wi}"}`]);
  const decision = w.guard.ledger(w.wi).at(-1)!.change;
  assert.ok(decision.kind === 'decision');
  assert.deepEqual(decision.evidence, ['e-red']);
});

test('an explicit citation replaces the automatic one', async t => {
  const w = world(t, header);
  await w.start();
  await w.tools.call(butler(w.wi), '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  await w.tools.call(w.worker, '/step/handoff', { status: 'done', body: 'ok' });
  writeFileSync(join(w.dir, 'evidence.jsonl'), `${JSON.stringify({ id: 'e-new', step: 'work', label: 'fast', exit: 0 })}\n`);
  await w.tools.call(butler(w.wi), '/run/decide',
    { wi: w.wi, action: 'next', target: 'after', why: 'green', evidence: ['e-old'], expect: w.guard.get(w.wi) });
  const decision = w.guard.ledger(w.wi).at(-1)!.change;
  assert.ok(decision.kind === 'decision');
  assert.deepEqual(decision.evidence, ['e-old']);
  assert.deepEqual(w.calls.filter(c => c.startsWith('ask ')), []);
});

test('accept is no longer a decision, and a rework writes no letter', async t => {
  const w = world(t, { ...header, max_rework: 1 });
  await w.start();
  await w.tools.call(butler(w.wi), '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  await w.tools.call(w.worker, '/step/handoff', { status: 'done', body: 'ok' });
  const before = w.guard.get(w.wi);
  await assert.rejects(w.tools.call(butler(w.wi), '/run/decide', { wi: w.wi, action: 'accept', why: 'delivered', expect: before }), /Unknown decision/);
  assert.deepEqual(w.guard.get(w.wi), before);
  const rework = () => w.tools.call(butler(w.wi), '/run/decide',
    { wi: w.wi, action: 'rework', target: 'work', why: 'missing evidence', expect: w.guard.get(w.wi) });
  const { run } = await rework();
  assert.deepEqual([run.status, run.awaiting, run.rework, run.step], ['active', 'butler', 1, 'work']);
  const stopped = (await rework()).run;
  assert.deepEqual([stopped.status, stopped.awaiting], ['needs_owner', 'owner']);
  assert.deepEqual(w.calls.filter(c => c.startsWith('ask ')), []);
});
