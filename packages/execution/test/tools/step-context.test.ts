import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LANE_FORMAT, type LaneHeader } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import { world } from './world.ts';

const header: LaneHeader = { format: LANE_FORMAT, summary: 'Notes', lane: 'notes', steps: [{ id: 'work', run: 'session', brief: 'work.md' }] };
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (f: () => boolean) => { for (const end = Date.now() + 20_000; !f() && Date.now() < end;) await tick(1); return f(); };

async function running(t: Parameters<typeof world>[0]) {
  const w = world(t, header);
  const sessions = w.options.sessions!;
  const sent: { id: string; text: string }[] = [];
  const stops: string[] = [];
  const listeners = new Set<() => void>();
  const answer = { deliver: (): unknown => ({ accepted: true }), attempts: 0 };
  let n = 0;
  sessions.start = async () => ({ id: `s${++n}` });
  sessions.resume = async (_, { id }) => ({ id });
  sessions.stop = (_, { id }) => { stops.push(id); };
  sessions.onAvailable = (_id, _source, listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  sessions.deliver = async (_, { id, text }) => {
    answer.attempts++;
    const result = answer.deliver();
    if ((result as { accepted?: boolean }).accepted !== false) sent.push({ id, text });
    return result;
  };
  await w.start();
  const step = (more: { resume?: boolean; context?: string } = {}) =>
    w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', ...more });
  /** The session became available: whatever still waits for it is sent now. */
  const available = async () => { for (const listener of [...listeners]) listener(); await tick(10); };
  const carrying = (text: string) => sent.filter(m => m.text.includes(text));
  return { ...w, sent, stops, answer, step, available, carrying };
}

test('a note for a running step goes into its session once, in the same round and without a ledger entry', async t => {
  const w = await running(t);
  const first = await w.step();
  assert.equal(w.sent.length, 1);
  const ledger = w.guard.ledger(w.wi);
  assert.deepEqual(await w.step({ resume: true }), first);
  assert.equal(w.sent.length, 1, 'no note, nothing to send');

  assert.deepEqual(await w.step({ resume: true, context: 'keep the old name' }), first);
  assert.deepEqual(w.sent.slice(1), [{ id: first.session, text: '管家附言：keep the old name' }]);
  assert.deepEqual(await w.step({ resume: true, context: 'keep the old name' }), first);
  assert.equal(w.sent.length, 2, 'the same note is sent once');
  assert.deepEqual(await w.step({ context: 'drop the old name' }), first);
  assert.deepEqual(w.sent.slice(2), [{ id: first.session, text: '管家附言：drop the old name' }]);

  assert.deepEqual(w.guard.ledger(w.wi), ledger);
  assert.equal(w.guard.get(w.wi).round, first.round);
  assert.deepEqual(w.stops, []);
});

for (const [name, deliver, reason] of [
  ['a session that asks to wait', () => ({ accepted: false, deferred: true, reason: 'steer-not-ready' }), /steer-not-ready/],
  ['a session that refuses', () => { throw new Error('502 bad gateway'); }, /502 bad gateway/],
  ['a session that is busy', () => { throw new PfError('HTTP-409', 'The session is busy.'); }, /：The session is busy。/],
] as const) {
  test(`${name} fails the note, leaves the step running and gets nothing later`, async t => {
    const w = await running(t);
    const first = await w.step();
    const ledger = w.guard.ledger(w.wi);
    w.answer.deliver = deliver;
    const refused = await w.step({ resume: true, context: 'mind X' }).then(() => assert.fail('the note was accepted'), (error: Error) => error);
    assert.match(refused.message, reason);
    assert.match(refused.message, new RegExp(`pf msg send --to agent:${w.guard.members(w.wi).agents.work}@localhost`));
    assert.equal(w.answer.attempts, 2, 'one attempt after the brief');

    w.answer.deliver = () => ({ accepted: true });
    await w.available();
    assert.equal(w.answer.attempts, 2);
    assert.deepEqual(w.carrying('mind X'), []);
    assert.deepEqual(w.stops, []);
    assert.equal(w.guard.get(w.wi).session, first.session);
    assert.equal(w.guard.get(w.wi).awaiting, 'session');
    assert.deepEqual(w.guard.ledger(w.wi), ledger);

    assert.deepEqual(await w.step({ resume: true, context: 'mind X' }), first);
    assert.equal(w.carrying('mind X').length, 1, 'a note that failed is not taken for a sent one');
  });
}

for (const [name, open] of [
  ['the round brief', async () => {}],
  ['the promotion notice', async (w: Awaited<ReturnType<typeof running>>) => { await w.tools.wake({ wi: w.wi, step: 'work', from: 'butler' }); }],
] as const) {
  test(`while ${name} still waits, another note is refused and the note it carries is not sent again`, async t => {
    const w = await running(t);
    await open(w);
    w.answer.deliver = () => ({ accepted: false, deferred: true, reason: 'session-busy' });
    const first = await w.step({ context: 'mind X' });
    const { attempts } = w.answer;
    await assert.rejects(w.step({ resume: true, context: 'mind Y' }), /pf msg send/);
    assert.deepEqual(await w.step({ resume: true, context: 'mind X' }), first);
    assert.equal(w.answer.attempts, attempts);

    w.answer.deliver = () => ({ accepted: true });
    await w.available();
    assert.equal(await until(() => w.carrying('mind X').length > 0), true);
    assert.equal(w.carrying('mind X').length, 1);
    assert.deepEqual(w.carrying('mind Y'), []);
    assert.deepEqual(w.stops, []);
    assert.deepEqual(await w.step({ resume: true, context: 'mind Y' }), first);
    assert.equal(w.carrying('mind Y').length, 1);
  });
}

for (const [name, dispatches] of [
  ['the step resumes before the answer is read', [undefined, 'go on and mind X', 'go on and mind X']],
  ['the answer is read before the step resumes', ['go on and mind X', undefined, 'go on and mind X']],
] as const) {
  test(`after a pause the step gets the owner's words once when ${name}`, async t => {
    const w = await running(t);
    const first = await w.step();
    await w.tools.pause(w.wi);
    await w.tools.resume(w.wi);
    const rounds = [];
    for (const context of dispatches) rounds.push(await w.step({ resume: true, context }));
    assert.equal(rounds[0]!.session, first.session);
    assert.ok(rounds[0]!.round > first.round);
    assert.deepEqual(rounds.slice(1), [rounds[0], rounds[0]]);
    assert.equal(w.carrying('go on and mind X').length, 1);
  });
}
