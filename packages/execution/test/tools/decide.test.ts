import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LaneHeader } from '@polyforge/contract';
import { project, type Run } from '@polyforge/execution';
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

test("a park's question carries its options, and the decision record does not", async t => {
  const w = world(t, header);
  await w.start();
  const options = [{ id: '1', label: '放行（推荐）' }, { id: '2', label: '退回' }];
  await w.tools.call(butler(w.wi), '/run/decide',
    { wi: w.wi, action: 'park', question: '红灯可以放行吗？', options, why: 'check red', expect: w.guard.get(w.wi) });
  assert.deepEqual(w.calls.filter(c => c.startsWith('ask ')), [`ask owner 红灯可以放行吗？ {"wi":"${w.wi}"} ${JSON.stringify(options)}`]);
  const decision = w.guard.ledger(w.wi).at(-1)!.change;
  assert.ok(decision.kind === 'decision' && decision.action === 'park');
  assert.equal('options' in decision, false);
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

test("the owner's permission sends a run past the rework limit once", async t => {
  const w = world(t, { ...header, max_rework: 1 });
  await w.start();
  await w.tools.call(butler(w.wi), '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  await w.tools.call(w.worker, '/step/handoff', { status: 'done', body: 'ok' });
  const first = (await w.tools.call(butler(w.wi), '/run/decide',
    { wi: w.wi, action: 'rework', target: 'work', why: 'missing evidence', expect: w.guard.get(w.wi) })).run;
  assert.deepEqual([first.status, first.awaiting, first.step, first.rework], ['active', 'butler', 'work', 1]);
  const parked = (await w.tools.call(butler(w.wi), '/run/decide',
    { wi: w.wi, action: 'rework', target: 'work', why: 'still red', expect: w.guard.get(w.wi) })).run;
  assert.deepEqual([parked.status, parked.awaiting, parked.rework], ['needs_owner', 'owner', 1]);
  const resumed = await w.tools.resume(w.wi);
  assert.deepEqual([resumed.status, resumed.awaiting], ['active', 'butler']);
  const mail: Record<string, { ref: { wi: string } }> = { mine: { ref: { wi: w.wi } }, other: { ref: { wi: 'W2' } } };
  w.options.mailbox!.ownerMessage = async (_, id) => mail[id];
  const permit = (perOwner: string) => w.tools.call(butler(w.wi), '/run/decide',
    { wi: w.wi, action: 'rework', target: 'after', why: 'owner allowed', perOwner, expect: w.guard.get(w.wi) });
  const before = w.guard.ledger(w.wi);
  for (const perOwner of ['nobody', 'other']) {
    await assert.rejects(permit(perOwner), { code: 'DAEMON-400', detail: `不能放行：${perOwner} 不是所有者对这张票的正式答复` });
  }
  assert.deepEqual(w.guard.ledger(w.wi), before);
  const permitted = (await permit('mine')).run;
  assert.deepEqual([permitted.status, permitted.awaiting, permitted.step, permitted.rework],
    ['active', 'butler', 'after', 2]);
  const last = w.guard.ledger(w.wi).at(-1)!.change;
  assert.ok(last.kind === 'decision');
  assert.equal(last.released, true);
  let run: Run | undefined;
  let parks = 0;
  let parkedBefore = false;
  for (const entry of w.guard.ledger(w.wi)) {
    run = project(w.wi, run, entry);
    const parkedNow = run.status === 'needs_owner';
    if (parkedNow && !parkedBefore) parks++;
    parkedBefore = parkedNow;
  }
  assert.equal(parks, 1);
});

test('a rework past the limit parks even when the caller sends released without a message', async t => {
  const w = world(t, { ...header, max_rework: 0 });
  await w.start();
  await w.tools.call(butler(w.wi), '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  await w.tools.call(w.worker, '/step/handoff', { status: 'done', body: 'ok' });
  const forged = { wi: w.wi, action: 'rework', target: 'work', why: 'no owner message',
    expect: w.guard.get(w.wi), released: true };
  const sent = (await w.tools.call(butler(w.wi), '/run/decide', forged as never)).run;
  const last = w.guard.ledger(w.wi).at(-1)!.change;
  assert.ok(last.kind === 'decision');
  assert.deepEqual([sent.status, sent.awaiting, sent.rework, last.perOwner, last.released],
    ['needs_owner', 'owner', 0, undefined, undefined]);
});

test('a park without its question is refused and changes nothing; the owner\'s pause needs none', async t => {
  const w = world(t, header);
  await w.start();
  const before = w.guard.get(w.wi);
  for (const question of [undefined, '', ' \n']) {
    await assert.rejects(w.tools.call(butler(w.wi), '/run/decide', { wi: w.wi, action: 'park', why: 'engine: disk full', question, expect: before }),
      { httpStatus: 400, detail: '停票要带上问题（question）：写明要所有者答什么' });
  }
  assert.deepEqual(w.guard.get(w.wi), before);
  assert.equal((await w.tools.pause(w.wi)).status, 'needs_owner');
});
