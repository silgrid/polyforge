// carries: packages/execution/src/station/{connect,progress,starts}.ts, packages/workflow/src/engine/runs.ts, apps/station/src/engine/routes.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventually } from '../../../../test/fixtures/teardown.ts';
import { owner } from '../../src/services.ts';
import { decide, dispatch, T, world, type World } from './run-world.ts';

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

test('a ticket cancelled while it runs tells who submitted it; one cancelled in line tells nobody', T, async t => {
  const w = await world(t), opener = await w.session(), wi = w.ticket(), queued = w.ticket(2);
  await submit(w, opener, wi);
  await w.turn(wi, 'run.opened', async () => {});
  w.services.slots.setMax('job', 0);
  await submit(w, opener, queued);
  await w.hub.cancel(queued);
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
  await w.hub.cancel(wi);
  await told(w, heir);
  assert.deepEqual([letters(w, first), letters(w, next)], [[], []]);
  await w.hub.submit(paged);
  await w.turn(paged, 'run.opened', async () => {});
  await w.hub.cancel(paged);
  await quiet();
  assert.equal(letters(w, heir).length, 1);
});
