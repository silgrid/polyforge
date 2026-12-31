// carries: packages/execution/src/station/{connect,progress,starts}.ts, packages/workflow/src/engine/runs.ts, apps/station/src/engine/routes.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { eventually } from '../../../../test/fixtures/teardown.ts';
import { owner } from '../../src/services.ts';
import { letGo } from './let-go.ts';
import { decide, dispatch, T, verdict, world, type World } from './run-world.ts';

const letters = (w: World, id: string) => w.services.mailbox.lettersIn(`session:${id}`).filter(({ source }) => source === 'system').map(({ id, text }) => ({ id, text }));
const submit = (w: World, from: string, wi: string) => w.ok(from, 'submit', wi, '--allow-no-acceptance');
const told = async (w: World, id: string, count = 1) => {
  await eventually(() => assert.equal(letters(w, id).length, count));
  return letters(w, id).at(-1)!;
};
const quiet = () => new Promise(resolve => setTimeout(resolve, 600));

async function failedStep(w: World, wi: string) {
  await w.turn(wi, 'run.opened', dispatch(w, wi, 'write'));
  const write = await w.step(wi, 'write');
  const said = await w.handoff(write, 'fail', '资料不够，写不了。');
  assert.equal(said.code, 0, said.stderr);
}

test('the session that submitted a ticket hears its end once: after AIHub has closed it, with the last handoff', T, async t => {
  const w = await world(t), opener = await w.session(), wi = w.ticket();
  await submit(w, opener, wi);
  await failedStep(w, wi);
  await w.turn(wi, 'step.handed_off', decide(w, wi, '--park', '--question', '给谁看', '--why', '不清楚'));
  await quiet();
  assert.deepEqual(letters(w, opener), []);
  w.refuse.end = 500;
  await w.hub.tools.resume(wi);
  await w.turn(wi, 'run.resumed', decide(w, wi, '--fail', '--why', '写不成'));
  await quiet();
  assert.deepEqual(letters(w, opener), []);
  w.refuse.end = undefined;
  await w.restart();
  const { id, text } = await told(w, opener);
  assert.match(id, /^result:wi_t1:\d+$/);
  assert.match(text, /note#1（wi_t1）没做成：写不成[^]*最后一次交接（write）：\n资料不够，写不了。/);
  assert.equal(w.tickets.get(wi)!.status, 'failed');
  await w.restart();
  await quiet();
  assert.equal(letters(w, opener).length, 1);
});

test('a cancel AIHub refuses leaves the running step alone; once paused the ticket is cancelled and tells who submitted it; one cancelled in line tells nobody', T, async t => {
  const w = await world(t), opener = await w.session(), wi = w.ticket(), queued = w.ticket(2);
  await submit(w, opener, wi);
  await w.turn(wi, 'run.opened', dispatch(w, wi, 'write'));
  const write = await w.step(wi, 'write');
  await assert.rejects(w.hub.cancel(wi), /ILLEGAL_TRANSITION/);
  assert.equal(w.services.sessions.hosts.has(write.id), true);
  w.services.slots.setMax('job', 0);
  await submit(w, opener, queued);
  await w.hub.cancel(queued);
  await w.hub.pause(wi);
  await w.hub.cancel(wi);
  assert.match((await told(w, opener)).text, /note#1（wi_t1）没做成：owner 取消/);
  await quiet();
  assert.equal(letters(w, opener).length, 1);
});

test('a ticket that could not start tells who submitted it, once a submission', T, async t => {
  const w = await world(t), opener = await w.session(), wi = w.ticket();
  w.refuse.claim = 409;
  await submit(w, opener, wi);
  const { id, text } = await told(w, opener);
  assert.match(id, /^start:wi_t1:/);
  assert.match(text, /note#1（wi_t1）没能开跑：/);
  w.refuse.claim = undefined;
  await submit(w, opener, wi);
  await w.turn(wi, 'run.opened', async () => {});
  await quiet();
  assert.equal(letters(w, opener).length, 1);
});

test('the letter goes to the last session that submitted the ticket, through a new plan and a handover, and to none when the page did', T, async t => {
  const w = await world(t), first = await w.session('先交的'), next = await w.session('后交的'), wi = w.ticket(), paged = w.ticket(2);
  await submit(w, first, wi);
  await w.turn(wi, 'run.opened', decide(w, wi, '--park', '--question', '重新规划？', '--why', 'replan: 换个写法'));
  await eventually(() => assert.equal(w.tickets.get(wi)!.status, 'draft'));
  w.tickets.get(wi)!.status = 'ready';
  await submit(w, next, wi);
  await w.turn(wi, 'run\\.\\w+', async () => {});
  const { sessions } = w.services;
  const { sessionId: heir } = await sessions.command(owner, { session: sessions.store.sessions.get(next)!, input: { type: 'handover', text: '接着做' }, images: [], verify() {}, admitWrite() {} }) as { sessionId: string };
  await w.hub.pause(wi);
  await w.hub.cancel(wi);
  await told(w, heir);
  assert.deepEqual([letters(w, first), letters(w, next)], [[], []]);
  await w.hub.submit(paged);
  await w.turn(paged, 'run.opened', async () => {});
  await w.hub.pause(paged);
  await w.hub.cancel(paged);
  await quiet();
  assert.equal(letters(w, heir).length, 1);
});

test('a finished ticket tells who submitted it, with what was found', T, async t => {
  const w = await world(t), opener = await w.session(), wi = w.ticket(), dir = join(w.hub.root, wi, 'artifacts');
  await submit(w, opener, wi);
  await w.turn(wi, 'run.opened', dispatch(w, wi, 'write'));
  const write = await w.step(wi, 'write');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'note.md'), '写好的一页');
  assert.equal((await w.handoff(write, 'done', '写好了。')).code, 0);
  await w.turn(wi, 'step.handed_off', async it => {
    await decide(w, wi, '--next', 'check', '--why', '写好了')(it);
    await dispatch(w, wi, 'check')(it);
  });
  assert.equal((await w.handoff(await w.step(wi, 'check'), 'done', verdict('merge'))).code, 0);
  await w.turn(wi, 'step.handed_off', async it => {
    await w.ok(it, 'run', 'wrap', wi);
    await decide(w, wi, '--done', '--why', '写好也审过了')(it);
  });
  assert.match((await told(w, opener)).text, /note#1（wi_t1）做完了：写好也审过了[^]*最后一次交接（check）：\n[^]*看过了。/);
  await quiet();
  assert.equal(letters(w, opener).length, 1);
});

for (const by of ['pf answer', 'the question card']) test(`a stopped ticket is claimed again by ${by}, hears the words once, and its end is told once`, T, async t => {
  const w = await world(t, undefined, undefined, undefined, { pages: true }), opener = await w.session(), wi = w.ticket(), page = await w.page();
  await submit(w, opener, wi);
  await w.turn(wi, 'run.opened', decide(w, wi, '--park', '--question', '写给谁看', '--why', '不清楚'));
  await letGo(w.hub, wi);
  w.tickets.get(wi)!.status = 'parked';
  const claims = () => w.asked.filter(uri => uri.endsWith('/claim')).length, before = claims();
  if (by === 'pf answer') await w.ok(undefined, 'answer', wi, '--text', '写给新人看');
  else {
    const letter = w.services.mailbox.ownerInbox({ unread: true }).find(({ ref }) => ref?.wi === wi)!;
    assert.equal((await page.call('/api/inbox/ack', { id: letter.id, reply: '写给新人看' })).status, 200);
  }
  assert.match(await w.turn(wi, 'run\\.\\w+', decide(w, wi, '--fail', '--why', '写不成')), /正式答复 [^]*写给新人看/);
  assert.deepEqual([claims(), w.tickets.get(wi)!.status], [before * 2, 'failed']);
  assert.match((await told(w, opener)).text, /没做成：写不成/);
  await quiet();
  assert.equal(letters(w, opener).length, 1);
  assert.equal(w.live.flatMap(({ prompts }) => prompts).filter(text => text.includes('写给新人看')).length, 1);
});

test('a ticket that goes on from the exported capsule of another tells the session that submitted it, not the one before', T, async t => {
  const w = await world(t), first = await w.session('先交的'), next = await w.session('后交的'), old = w.ticket(), wi = w.ticket(2), bundle = join(w.root, 'chain.bundle');
  await submit(w, first, old);
  await failedStep(w, old);
  await w.turn(old, 'step.handed_off', decide(w, old, '--park', '--question', '给谁看', '--why', '不清楚'));
  await eventually(() => assert.equal(w.tickets.get(old)!.status, 'paused'));
  execFileSync('git', ['--git-dir', join(w.root, 'remote', `${old}.git`), 'bundle', 'create', '-q', bundle, '--all']);
  await w.ok(next, 'submit', wi, '--adopt-capsule', bundle);
  await w.turn(wi, 'run\\.\\w+', decide(w, wi, '--fail', '--why', '写不成'));
  assert.match((await told(w, next)).text, /note#2（wi_t2）没做成：写不成/);
  await quiet();
  assert.deepEqual([letters(w, first), letters(w, next).length], [[], 1]);
});
