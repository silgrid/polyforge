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

test('a rework note is one operation with the decision and shares the rework budget', async t => {
  const w = world(t, header);
  await w.start();
  await w.tools.call(butler(w.wi), '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  await w.tools.call(w.worker, '/step/handoff', { status: 'done', body: 'ok' });
  const accepted = await w.tools.call(butler(w.wi), '/run/decide',
    { wi: w.wi, action: 'accept', why: 'deliverables present', expect: w.guard.get(w.wi) });
  assert.equal(accepted.run.awaiting, 'acceptance');
  await assert.rejects(w.tools.call(butler(w.wi), '/run/decide',
    { wi: w.wi, action: 'next', target: 'after', why: 'ok', note: 'wrong action', expect: w.guard.get(w.wi) }), /--note requires --rework/);
  const reworked = await w.tools.call(butler(w.wi), '/run/decide',
    { wi: w.wi, action: 'rework', target: 'work', why: 'acceptance: missing evidence', note: '缺测试证据', expect: w.guard.get(w.wi) });
  assert.equal(reworked.run.status, 'active');
  assert.equal(reworked.run.awaiting, 'butler');
  assert.equal(reworked.run.rework, 1);
  assert.equal(reworked.run.step, 'work');
  assert.deepEqual(w.calls.filter(c => c.startsWith('ask ')), [`ask butler:test/p 缺测试证据 {"wi":"${w.wi}"}`]);
  const decision = w.guard.ledger(w.wi).at(-1)!.change;
  assert.ok(decision.kind === 'decision');
  assert.equal('note' in decision, false);
});

test('a rework note over the limit becomes an owner question card instead of a note letter', async t => {
  const w = world(t, { ...header, max_rework: 0 });
  await w.start();
  await w.tools.call(butler(w.wi), '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  await w.tools.call(w.worker, '/step/handoff', { status: 'done', body: 'ok' });
  await w.tools.call(butler(w.wi), '/run/decide', { wi: w.wi, action: 'accept', why: 'delivered', expect: w.guard.get(w.wi) });
  const stopped = await w.tools.call(butler(w.wi), '/run/decide',
    { wi: w.wi, action: 'rework', target: 'work', why: 'acceptance: missing evidence', note: '缺验收证据', expect: w.guard.get(w.wi) });
  assert.equal(stopped.run.status, 'needs_owner');
  assert.equal(stopped.run.awaiting, 'owner');
  assert.deepEqual(w.calls.filter(c => c.startsWith('ask ')), [`ask owner 验收退回超出返工上限：缺验收证据 {"wi":"${w.wi}"}`]);
});
