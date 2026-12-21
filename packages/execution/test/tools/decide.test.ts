import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LaneHeader } from '@polyforge/contract';
import { world } from './world.ts';

const header: LaneHeader = { format: 1, lane: 'ask', summary: 'example', steps: [
  { id: 'work', run: 'session', brief: 'work.md' }, { id: 'after', run: 'session', brief: 'after.md' },
] };
const butler = { kind: 'butler' } as const;

test('a park hands its question to the owner inbox and cites the step it decides on', async t => {
  const w = world(t, header);
  await w.start();
  await w.tools.call(butler, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  await w.tools.call(w.worker, '/step/handoff', { status: 'fail', body: 'check red' });
  writeFileSync(join(w.dir, 'evidence.jsonl'), [
    { id: 'e-green', step: 'work', label: 'fast', exit: 0 },
    { id: 'e-red', step: 'work', label: 'fast', exit: 1 },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const parked = await w.tools.call(butler, '/run/decide',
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
  await w.tools.call(butler, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  await w.tools.call(w.worker, '/step/handoff', { status: 'done', body: 'ok' });
  writeFileSync(join(w.dir, 'evidence.jsonl'), `${JSON.stringify({ id: 'e-new', step: 'work', label: 'fast', exit: 0 })}\n`);
  await w.tools.call(butler, '/run/decide',
    { wi: w.wi, action: 'next', target: 'after', why: 'green', evidence: ['e-old'], expect: w.guard.get(w.wi) });
  const decision = w.guard.ledger(w.wi).at(-1)!.change;
  assert.ok(decision.kind === 'decision');
  assert.deepEqual(decision.evidence, ['e-old']);
  assert.deepEqual(w.calls.filter(c => c.startsWith('ask ')), []);
});
