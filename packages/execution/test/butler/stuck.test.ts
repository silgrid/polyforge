import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { topics } from '@polyforge/events';
import { Guard, Slots, runTools, ticketButler, type ButlerTurn, type Change } from '../../src/index.ts';

const wi = 'wi_a', scope = { hub: 'local', project: 'toy' };
const lane = { project: 'toy', repos: [], header: { lane: 'tiny', steps: [{ id: 'build', run: 'session' }, { id: 'sync', run: 'tool:sync' },
  { id: 'merge', run: 'tool:merge' }] } };

async function setup(t: TestContext, beforeStart?: (x: { guard: Guard; apply: (...changes: Change[]) => Promise<void> }) => Promise<void>) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = mkdtempSync(join(tmpdir(), 'stuck-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const turns: ButlerTurn[] = [], asked: string[] = [], errors: unknown[] = [];
  const heard = new Set(['host']), listeners = new Map<(message: unknown) => void, readonly string[]>();
  const publish = (topic: string, kind: string, data: unknown) => {
    if (heard.has(topic)) for (const [on, subscribed] of [...listeners]) if (subscribed.includes(topic)) on({ topic, kind, data, at: '', epoch: 'test', seq: 1 });
    return {};
  };
  const bus = {
    publish, subscribe: (subscribed: readonly string[], _since: unknown, on: (message: unknown) => void) => {
      listeners.set(on, subscribed);
      return () => { listeners.delete(on); };
    },
  } as never;
  const landingLock = { taken: true, client: {
    async acquireLease() { return landingLock.taken ? { status: 'queued', key: 'r/main' } : { status: 'granted', key: 'r/main', token: 'fixture' }; },
    async renewLease() {}, async releaseLease() {}, async lookupLease() { return { key: 'r/main' }; } } as never };
  const guard = new Guard({ root, hub: scope.hub, bus, slots: new Slots({ job: 2, task: 1, heavy: 1 }, bus), stepTimeoutMs: 3600_000,
    landing: { client: landingLock.client, branch: () => 'main', pollMs: 1 }, async stop() {}, pendingwrites: { async enqueue() {} }, sessionMessages: () => [1] });
  const tools = runTools({ root, hub: scope.hub, guard, mailbox: { async resume() {}, for: () => ({
    async send(_from, to, content) { asked.push(`${to}: ${content.text}`); return { id: 'q', to, state: 'delivered' }; }, async inbox() { return []; }, async ack() {} }) } });
  await guard.open(wi, lane, {});
  const options = { ...scope, wi, root, bus, guard, turn: async (input: ButlerTurn) => { turns.push(input); }, onError: (error: unknown) => { errors.push(error); },
    park: ({ step, round }: { step: string; round: number }, why: string, question: string) =>
      tools.call({ kind: 'user' }, '/run/decide', { wi, action: 'park', why, question, expect: { step, round } }) };
  let butler = ticketButler(options);
  t.after(() => butler.stop());
  async function flush() { for (let i = 0; i < 3; i++) { await setImmediate(); t.mock.timers.tick(1_000); } await setImmediate(); }
  async function start() { await butler.start(); await flush(); }
  async function restart() { butler.stop(); butler = ticketButler(options); await start(); }
  async function check() { await butler.checkStuck(); await flush(); }
  const kinds = () => turns.flatMap(turn => turn.events.map(event => event.kind));
  const stuck = () => turns.flatMap(turn => turn.events).filter(event => event.kind === 'run.stuck');
  const apply = async (...changes: Change[]) => { for (const change of changes) await guard.apply(wi, change, change.kind === 'decision' ? guard.get(wi) : undefined); };
  await beforeStart?.({ guard, apply });
  await start();
  return { guard, tools, heard, publish, landingLock, options, turns, asked, errors, kinds, stuck, check, restart, flush, apply, butler: () => butler };
}
const started = (session: string): Change => ({ kind: 'step.started', step: 'build', session });
const ended = (session: string): Change => ({ kind: 'step.ended', session, cause: 'exit_other' });
const merge = (done: object): Change[] => [{ kind: 'tool.started', tool: 'merge', step: 'merge' }, { kind: 'tool.done', tool: 'merge', ...done }];

test('a run without progress wakes its butler once with the reason, then parks with one question', async t => {
  const x = await setup(t);
  assert.deepEqual(x.kinds(), ['run.opened']);
  await x.check();
  assert.deepEqual(x.stuck(), [{ kind: 'run.stuck', wi, data: { step: '', round: 0, reason: '你这一轮已经结束，工单没有新进展' } }]);
  assert.equal(x.guard.get(wi).status, 'active');
  for (let i = 0; i < 3; i++) await x.check();
  assert.equal(x.stuck().length, 1);
  assert.deepEqual([x.guard.get(wi).status, x.guard.get(wi).awaiting], ['needs_owner', 'owner']);
  const last = x.guard.ledger(wi).at(-1)!.change;
  assert.ok(last.kind === 'decision' && last.action === 'park' && last.why.startsWith('stuck: '));
  assert.deepEqual(x.asked, ['owner: 叫醒过一次，仍没有进展，已停下等你答复。告诉启动智能体怎么做，它就接着跑。']);
  await x.apply({ kind: 'run.resumed' });
  await x.check();
  assert.equal(x.stuck().length, 2);
  assert.equal(x.guard.get(wi).status, 'active');
  assert.deepEqual(x.errors, []);
});

test('a new step, an opened session, a successful tool and a resume each start the count over', async t => {
  const x = await setup(t);
  const progress: Change[][] = [
    [{ kind: 'decision', action: 'next', target: 'build', why: 'go' }],
    [started('s1'), ended('s1')], [started('s2'), ended('s2')],
    merge({ result: { status: 'merged' } }), merge({ result: { status: 'unchanged' } }),
    [{ kind: 'decision', action: 'park', why: 'question: x' }, { kind: 'run.resumed' }],
  ];
  await x.check();
  for (const [index, changes] of progress.entries()) {
    await x.apply(...changes);
    await x.check();
    assert.equal(x.guard.get(wi).status, 'active', JSON.stringify(changes));
    assert.equal(x.stuck().length, index + 2);
  }
  assert.deepEqual(x.asked, []);
});

for (const [name, done] of [['fails', { cause: 'Pull request closed' }], ['waits', { result: { status: 'waiting' } }],
  ['meets a moved base', { result: { status: 'base-moved' } }], ['conflicts', { result: { status: 'conflict' } }]] as const) {
  test(`a butler that reruns the same merge on every wake still ends parked when it ${name}`, async t => {
    const x = await setup(t);
    await x.apply(...merge(done));
    const turn = x.options.turn;
    x.options.turn = async input => { await turn(input); await x.apply(...merge(done)); };
    await x.restart();
    for (let i = 0; i < 2; i++) await x.check();
    assert.equal(x.guard.get(wi).status, 'needs_owner');
    assert.equal(x.stuck().length, 1);
    assert.equal(x.asked.length, 1);
  });
}

test('a bare decision for the same step is no progress', async t => {
  const x = await setup(t);
  await x.apply({ kind: 'decision', action: 'next', target: 'build', why: 'go' });
  await x.check();
  await x.apply({ kind: 'decision', action: 'next', target: 'build', why: 'still' });
  await x.check();
  assert.equal(x.guard.get(wi).status, 'needs_owner');
});

test('a paused host wakes and parks nobody; the count starts over when it goes on', async t => {
  const x = await setup(t);
  await x.check();
  x.guard.slots.pause();
  for (let i = 0; i < 3; i++) await x.check();
  assert.deepEqual([x.stuck().length, x.guard.get(wi).status], [1, 'active']);
  x.guard.slots.resume();
  await x.flush();
  await x.check();
  assert.deepEqual([x.stuck().length, x.guard.get(wi).status], [2, 'active']);
  await x.check();
  assert.equal(x.guard.get(wi).status, 'needs_owner');
});

test('a run that queues for the landing lock is not stuck and the count starts over with the grant', async t => {
  const x = await setup(t);
  await x.check();
  await x.apply({ kind: 'tool.started', tool: 'sync', step: 'sync' });
  assert.equal(await x.guard.landing.enter(wi, ['r']), false);
  await x.apply({ kind: 'tool.done', tool: 'sync', result: { status: 'waiting', repos: [] } });
  for (let i = 0; i < 3; i++) await x.check();
  assert.deepEqual([x.stuck().length, x.guard.get(wi).status], [1, 'active']);
  x.landingLock.taken = false;
  for (let i = 0; i < 20 && x.guard.landing.queues(wi); i++) await sleep(5);
  assert.equal(x.guard.landing.queues(wi), false);
  await x.check();
  assert.deepEqual([x.stuck().length, x.guard.get(wi).status], [2, 'active']);
  await x.check();
  assert.equal(x.guard.get(wi).status, 'needs_owner');
});

test('a butler that starts on a paused host is woken only when the host goes on', async t => {
  const x = await setup(t, async ({ guard, apply }) => {
    await apply({ kind: 'decision', action: 'next', target: 'build', why: 'go' });
    guard.slots.pause();
  });
  assert.deepEqual(x.kinds(), []);
  for (let i = 0; i < 3; i++) await x.check();
  assert.deepEqual(x.kinds(), []);
  x.guard.slots.resume();
  await x.flush();
  assert.deepEqual(x.kinds(), ['run.recovered']);
  await x.flush();
  assert.deepEqual(x.kinds(), ['run.recovered']);
});

test('a new ticket paused before its first wake is woken when the host goes on', async t => {
  const x = await setup(t);
  x.butler().stop();
  x.turns.length = 0;
  const butler = ticketButler(x.options);
  t.after(() => butler.stop());
  await butler.start();
  x.guard.slots.pause();
  await x.flush();
  assert.deepEqual(x.kinds(), []);
  x.guard.slots.resume();
  await x.flush();
  assert.deepEqual(x.kinds(), ['run.recovered']);
});

const runTopic = topics.run(scope.hub, wi);

test('a hand-off on a paused host wakes the butler once, when the host goes on; a stalled step wakes it at once', async t => {
  const x = await setup(t);
  x.heard.add(runTopic);
  await x.apply(started('s1'));
  await x.flush();
  x.turns.length = 0;
  x.guard.slots.pause();
  x.publish(runTopic, 'step.stalled', { wi, step: 'build' });
  await x.flush();
  assert.deepEqual(x.kinds(), ['step.stalled']);
  await x.apply({ kind: 'step.handed_off', session: 's1' });
  await x.flush();
  assert.equal(x.turns.length, 1);
  x.guard.slots.resume();
  for (let i = 0; i < 3; i++) await x.flush();
  assert.deepEqual(x.kinds(), ['step.stalled', 'run.recovered']);
});

test('a hand-off just before the pause is kept back too', async t => {
  const x = await setup(t);
  x.heard.add(runTopic);
  await x.apply(started('s1'), { kind: 'step.handed_off', session: 's1' });
  x.turns.length = 0;
  x.guard.slots.pause();
  await x.flush();
  assert.deepEqual(x.kinds(), []);
  x.guard.slots.resume();
  await x.flush();
  assert.deepEqual(x.kinds(), ['run.recovered']);
});

test('a turn the pause cut short of its next step is no stuck ticket: the butler is woken once more when the host goes on', async t => {
  const x = await setup(t);
  x.heard.add(runTopic);
  await x.apply(started('s1'));
  await x.flush();
  x.turns.length = 0;
  const { promise: refused, resolve: refuse } = Promise.withResolvers<void>();
  const turn = x.options.turn;
  x.options.turn = async input => { await turn(input); await refused; };
  await x.restart();
  await x.apply({ kind: 'step.handed_off', session: 's1' });
  await x.flush();
  assert.deepEqual([x.kinds(), x.butler().busy], [['step.handed_off'], true]);
  x.guard.slots.pause();
  refuse();
  for (let i = 0; i < 3; i++) await x.check();
  assert.deepEqual([x.turns.length, x.butler().busy, x.guard.get(wi).status], [1, false, 'active']);
  x.guard.slots.resume();
  for (let i = 0; i < 3; i++) await x.flush();
  assert.deepEqual(x.kinds(), ['step.handed_off', 'run.recovered']);
  assert.deepEqual([x.guard.get(wi).status, x.asked, x.errors], ['active', [], []]);
});

test('nothing is stuck while a step runs, a woken step is live or a wake is queued', async t => {
  const x = await setup(t);
  await x.guard.setWoken(wi, 'build', { session: 'w1', live: true });
  await x.check();
  await x.guard.setWoken(wi, 'build', { session: 'w1', live: false });
  await x.apply(started('s1'));
  await x.check();
  await x.apply(ended('s1'));
  x.butler().ownerReady();
  await x.butler().checkStuck();
  assert.deepEqual(x.stuck(), []);
  await x.flush();
  await x.check();
  assert.equal(x.stuck().length, 1);
});

test('a restart forgets the first call, so it costs one more wake and no more', async t => {
  const x = await setup(t);
  await x.check();
  await x.restart();
  await x.check();
  assert.equal(x.guard.get(wi).status, 'active');
  assert.equal(x.stuck().length, 2);
  await x.check();
  assert.equal(x.guard.get(wi).status, 'needs_owner');
  assert.equal(x.asked.length, 1);
});
