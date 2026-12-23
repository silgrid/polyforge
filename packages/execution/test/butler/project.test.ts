import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { Guard, Slots, projectButler, ticketButler, recordOwnerAnswer, ownerAnswers, type ButlerOptions, type ButlerTurn } from '../../src/index.ts';

function row(id: string, heldBy = '', capabilities: string[] = []) {
  return { item: { id, project: 'toy', bundle_name: 'tiny', priority: 'normal', created_at: '' },
    claim: { waitedBy: 0, heldBy, capabilities } };
}

const scope = { hub: 'local', project: 'toy' };
const lane = { project: scope.project, header: { lane: 'tiny', steps: [{ id: 'probe', run: 'session' }] } };
const tick = async (t: TestContext, ms = 20_000) => {
  await setImmediate();
  t.mock.timers.tick(ms);
  await setImmediate();
};

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.UTC(2026, 0, 1) });
  const root = mkdtempSync(join(tmpdir(), 'project-'));
  t.after(() => rmSync(root, { recursive: true }));
  const turns: ButlerTurn[] = [], errors: unknown[] = [];
  let rows: ReturnType<typeof row>[] = [];
  const reads: string[][] = [];
  const bus = {
    subscribe: t.mock.fn<ButlerOptions['bus']['subscribe']>(() => () => {}),
    snapshotOf: t.mock.fn<ButlerOptions['bus']['snapshotOf']>(() => {}),
    publish: t.mock.fn((topic: string, kind: string, data: unknown) => ({ topic, kind, data, at: '', epoch: 'test', seq: 1 })),
  };
  function notify(topic: string, kind: string, data: unknown = {}) {
    const call = bus.subscribe.mock.calls.findLast(c => c.arguments[0].includes(topic));
    assert.ok(call, `not subscribed to ${topic}`);
    call.arguments[2]({ topic, kind, data, at: '', epoch: 'test', seq: 2 });
  }
  const guard = new Guard({ root, hub: scope.hub, bus, slots: new Slots({ job: 2, task: 2, heavy: 1 }),
    stepTimeoutMs: 3600_000, async stop() {}, pendingwrites: { async enqueue() {} } });
  async function open(wi: string) {
    await guard.open(wi, lane, {});
    mkdirSync(join(root, wi, 'lane'));
    writeFileSync(join(root, wi, 'lane', 'LANE.md'), `## 硬底线\n${wi} needs xyz`);
  }
  const options: ButlerOptions = {
    ...scope, root, machine: 'a', bus, guard,
    queue: { async ready(project, machine) { reads.push([project, machine]); return rows; } },
    capabilities: () => ({ declared: new Set(['gpu']), have: new Set() }),
    async turn(input) { turns.push(input); }, onError: error => errors.push(error),
  };
  async function start() {
    const butler = projectButler(options);
    t.after(() => butler.stop());
    await butler.start();
    return butler;
  }
  async function startTicket(wi: string) {
    const butler = ticketButler({ ...options, wi, turn: input => options.turn(input) });
    t.after(() => butler.stop());
    await butler.start();
    return butler;
  }
  return { root, bus, guard, notify, open, options, start, startTicket, turns, errors, reads, set: (...list: typeof rows) => { rows = list; } };
}

test('a ticket wake list excludes progress, normal tools, slot churn and heartbeats', async t => {
  const x = setup(t);
  await x.open('a');
  await x.guard.apply('a', { kind: 'step.started', session: 'live', step: 'probe' });
  await x.startTicket('a');
  const run = (kind: string, data = {}) => x.notify('run/local/a', kind, { wi: 'a', ...data });
  for (const kind of ['step.progress', 'step.started', 'slots.changed', 'hub.heartbeat', 'tool.done']) run(kind);
  x.notify('session/live', 'session.row');
  await tick(t);
  assert.equal(x.turns.length, 0);
  x.notify('session/live', 'step.stalled');
  x.notify('session/live', 'step.model_wait');
  for (const kind of ['step.handed_off', 'step.ended', 'step.overtime', 'landing.lost', 'run.recovered']) run(kind);
  run('tool.done', { cause: 'station_restart' });
  await tick(t, 19_999);
  assert.equal(x.turns.length, 0);
  await tick(t, 1);
  assert.deepEqual(x.turns[0].events.map(e => e.kind), [
    'step.stalled', 'step.model_wait', 'step.handed_off', 'step.ended', 'step.overtime', 'landing.lost', 'run.recovered', 'tool.done',
  ]);
  assert.match(x.turns[0].prompt, /# a — .*a\/lane\/LANE\.md/);
  assert.doesNotMatch(x.turns[0].prompt, /a needs xyz|factory handbook/);
  assert.deepEqual(x.errors, []);
});

test('a wake names a lane file only when it exists', async t => {
  const x = setup(t);
  await x.guard.open('bare', lane, {});
  await x.startTicket('bare');
  await tick(t, 0);
  assert.deepEqual(x.turns[0].events.map(e => e.kind), ['run.opened']);
  assert.doesNotMatch(x.turns[0].prompt, /# bare — |bare\/lane\/LANE\.md/);
});

test('busy project work drains as one later event batch and a failed delivery retries without losing events', async t => {
  const x = setup(t);
  const gate = Promise.withResolvers<void>();
  await x.open('a');
  await x.open('b');
  x.options.turn = async input => {
    x.turns.push(input);
    if (x.turns.length === 1) await gate.promise;
    if (x.turns.length === 2) throw new Error('offline');
  };
  await x.start();
  const accept = (wi: string) => x.notify(`run/local/${wi}`, 'run.decided', { wi, status: 'active', awaiting: 'acceptance', step: '', round: 1 });
  accept('a');
  await tick(t);
  assert.equal(x.turns.length, 1);
  accept('b');
  await tick(t, 10_000);
  gate.resolve();
  await setImmediate();
  await tick(t, 10_000);
  assert.equal(x.turns.length, 2);
  await tick(t, 20_000);
  assert.equal(x.turns.length, 3);
  assert.equal(x.turns[2].events.length, 1);
  assert.equal(x.turns[2].events[0].kind, 'ticket.accept_requested');
  assert.equal(x.turns[2].events[0].wi, 'b');
  assert.equal(x.errors.length, 1);
});

test('ownership changes, rediscovery, submission, landing and terminal runs refresh without a model poll', async t => {
  const x = setup(t);
  x.set(row('a', 'claim_for'), row('b', '', ['gpu']), row('c', '', ['unknown']));
  const b = await x.start();
  assert.deepEqual(x.reads, [['toy', 'a']]);
  await tick(t, 60_000);
  assert.equal(x.reads.length, 2);
  assert.equal(x.turns.length, 0);
  x.set(row('a'));
  x.notify('wi/local/toy', 'landings.changed');
  await tick(t);
  assert.equal(x.reads.length, 3);
  assert.equal(x.turns[0].autoStart, false);
  const sub = x.bus.subscribe.mock.calls.find(c => c.arguments[0].includes('run/local/a'))!;
  assert.equal(sub.arguments[1]?.epoch, 'test');
  assert.equal(sub.arguments[1]?.seq, 1);
  assert.deepEqual(x.turns[0].events.map(e => e.wi), ['a']);
  await b.refresh();
  await tick(t);
  assert.equal(x.turns.length, 1);
  x.set();
  await b.refresh();
  x.set(row('a'));
  x.notify('wi/local/toy', 'wi.submitted', { wi: 'a' });
  await tick(t);
  assert.deepEqual(x.turns[1].events.map(e => e.kind), ['wi.submitted']);
  await x.open('a');
  await x.guard.apply('a', { kind: 'decision', action: 'done', why: 'ok' }, x.guard.get('a'));
  x.set(row('d'));
  x.notify('run/local/a', 'run.decided', { wi: 'a', status: 'done' });
  await tick(t);
  assert.deepEqual(x.turns[2].events.map(e => [e.wi, e.kind]), [['a', 'ticket.finished'], ['d', 'wi.ready']]);
  assert.equal(x.bus.publish.mock.calls.filter(c => c.arguments[1] === 'wi.ready').length, 3);
  assert.equal(x.bus.publish.mock.calls.filter(c => c.arguments[0] === 'butler/local/toy').length, 3);
  assert.doesNotMatch(x.turns[0].prompt, /a\/lane\/LANE.md/);
  assert.match(x.turns[2].prompt, /# a — .*a\/lane\/LANE.md/);
  assert.doesNotMatch(x.turns[2].prompt, /d\/lane\/LANE.md/);
  b.stop();
  const end = x.reads.length;
  await tick(t, 120_000);
  assert.equal(x.reads.length, end);
});

test('submission wakes at once without advancing the ready window', async t => {
  const x = setup(t);
  x.set(row('a'));
  await x.start();
  x.notify('wi/local/toy', 'wi.submitted', { wi: 'a' });
  await tick(t, 1);
  assert.equal(x.turns.length, 1);
  assert.deepEqual(x.turns[0].events.map(e => [e.wi, e.kind]), [['a', 'wi.submitted']]);
});

test('submission wakes at once and cancels the ready window, keeping both tickets once', async t => {
  const x = setup(t);
  x.set(row('a'), row('b'));
  await x.start();
  x.notify('wi/local/toy', 'wi.submitted', { wi: 'a' });
  await tick(t, 1);
  assert.equal(x.turns.length, 1);
  assert.deepEqual(x.turns[0].events.map(e => [e.wi, e.kind]).sort(), [['a', 'wi.submitted'], ['b', 'wi.ready']]);
  await tick(t, 20_000);
  assert.equal(x.turns.length, 1);
});

test('submission wakes at once after a busy butler turn without loss or duplicates', async t => {
  const x = setup(t);
  const gate = Promise.withResolvers<void>();
  x.options.turn = async input => {
    x.turns.push(input);
    if (x.turns.length === 1) await gate.promise;
  };
  await x.start();
  x.notify('wi/local/toy', 'ticket.start_failed', { wi: 'busy', error: 'no-model' });
  await tick(t, 1);
  assert.equal(x.turns.length, 1);
  x.set(row('ticket'));
  x.notify('wi/local/toy', 'wi.submitted', { wi: 'ticket' });
  await tick(t, 1);
  assert.equal(x.turns.length, 1);
  gate.resolve();
  await setImmediate();
  await setImmediate();
  assert.equal(x.turns.length, 2);
  assert.deepEqual(x.turns[1].events.map(e => [e.wi, e.kind]), [['ticket', 'wi.submitted']]);
  await tick(t, 20_000);
  assert.equal(x.turns.length, 2);
});

test('replacement rechecks queued submissions while busy and never promotes other ready work', async t => {
  const x = setup(t);
  const gate = Promise.withResolvers<void>();
  x.options.pendingSubmissions = new Set();
  x.options.turn = async input => {
    x.turns.push(input);
    if (x.turns.length === 1) await gate.promise;
  };
  const first = await x.start();
  x.notify('wi/local/toy', 'ticket.start_failed', { wi: 'busy', error: 'no-model' });
  await tick(t, 1);
  assert.equal(x.turns.length, 1);
  x.set(row('a'), row('b'));
  x.notify('wi/local/toy', 'wi.submitted', { wi: 'a' });
  await tick(t, 1);
  assert.equal(x.turns.length, 1);
  first.stop();
  gate.resolve();
  await setImmediate();
  const next = await x.start();
  await tick(t);
  assert.deepEqual(x.turns.flatMap((turn, index) => index === 0 ? [] : turn.events.map(e => [e.wi, e.kind])), [
    ['a', 'wi.submitted'], ['b', 'wi.ready'],
  ]);
  next.stop();
  await x.start();
  await tick(t);
  assert.deepEqual(x.turns[2].events.map(e => e.kind), ['wi.ready', 'wi.ready']);
});

test('ready discovery revisits only tickets explicitly returned for a new plan', async t => {
  const x = setup(t);
  for (const wi of ['draft', 'waiting']) {
    await x.open(wi);
    await x.guard.apply(wi, { kind: 'decision', action: 'park', why: wi === 'draft' ? 'replan: changed' : 'owner',
      ...(wi === 'draft' && { target: 'probe' }) }, x.guard.get(wi));
  }
  const b = await x.start();
  await tick(t);
  assert.equal(x.turns.length, 0);
  x.set(row('draft'), row('waiting'));
  x.notify('wi/local/toy', 'wi.submitted', { wi: 'draft' });
  await tick(t);
  assert.deepEqual(b.snapshot(), { awaiting: [], ready: ['draft'] });
  assert.deepEqual(x.turns.flatMap(turn => turn.events.map(e => [e.kind, e.wi])), [['wi.submitted', 'draft']]);
});

test('project restart wakes acceptance checks and unclaimed work without handbook or lane text', async t => {
  const x = setup(t);
  for (const wi of ['idle', 'running', 'accept']) await x.open(wi);
  await x.guard.apply('running', { kind: 'step.started', step: 'probe', session: 'live' });
  await x.guard.apply('accept', { kind: 'decision', action: 'accept', why: 'ready' }, x.guard.get('accept'));
  x.set(row('idle'), row('running'), row('accept'), row('new'));
  x.options.settings = { auto_run: true };
  const b = await x.start();
  await tick(t);
  assert.equal(x.turns[0].autoStart, true);
  assert.deepEqual(b.snapshot(), { awaiting: ['idle'], ready: ['new'] });
  assert.deepEqual(x.turns[0].events.map(e => e.kind).sort(), ['ticket.accept_requested', 'wi.ready']);
  assert.match(x.turns[0].prompt, /# accept — .*accept\/lane\/LANE\.md/);
  assert.doesNotMatch(x.turns[0].prompt, /# new — |new\/lane\/LANE\.md/);
  assert.doesNotMatch(x.turns[0].prompt, /idle needs xyz|running|lane\/LANE\.md.*idle|local handbook|factory handbook/);
  b.stop();
  await b.start();
  await tick(t);
  assert.deepEqual(x.turns[1].events, x.turns[0].events);
});

test('a parked ticket does not start its ticket butler on restart unless an owner answer waits', async t => {
  const x = setup(t);
  await x.open('parked');
  await x.guard.apply('parked', { kind: 'decision', action: 'park', why: 'owner' }, x.guard.get('parked'));
  const b = await x.startTicket('parked');
  await tick(t);
  assert.equal(x.turns.length, 0);
  recordOwnerAnswer(x.root, 'parked', { id: 'ans-1', wi: 'parked', project: 'toy', text: 'ANSWER', at: new Date().toISOString() });
  b.stop();
  await b.start();
  await tick(t);
  assert.equal(x.turns.length, 1);
  assert.equal(x.turns[0].events[0].kind, 'run.recovered');
  assert.match(x.turns[0].prompt, /ANSWER/);
  assert.equal(ownerAnswers(x.root, 'parked')[0]?.state, 'consumed');
});

test('a new ticket wake is run.opened and a restarted active ticket wakes run.recovered', async t => {
  const x = setup(t);
  await x.open('fresh');
  const first = await x.startTicket('fresh');
  await tick(t, 0);
  assert.deepEqual(x.turns[0].events.map(e => e.kind), ['run.opened']);
  assert.match(x.turns[0].prompt, /# fresh — .*fresh\/lane\/LANE\.md/);
  first.stop();
  await x.guard.apply('fresh', { kind: 'step.started', step: 'probe', session: 's1' });
  await x.guard.apply('fresh', { kind: 'step.ended', session: 's1' });
  const second = await x.startTicket('fresh');
  await tick(t);
  assert.deepEqual(x.turns[1].events.map(e => e.kind), ['run.recovered']);
  second.stop();
});

test('project start failure is a ticket event while CLAIM_HELD surfaces only as a ticket start failure event from the route', async t => {
  const x = setup(t);
  await x.open('a');
  await x.start();
  x.notify('wi/local/toy', 'ticket.start_failed', { wi: 'a', error: 'no-model', code: 'DAEMON-416' });
  await tick(t);
  assert.deepEqual(x.turns[0].events.map(e => [e.kind, e.wi]), [['ticket.start_failed', 'a']]);
});

test('blocked work is reminded once per uninterrupted wait, preserving the wait across disconnection', async t => {
  const x = setup(t);
  x.set(row('blocked', 'other primary'));
  const b = await x.start();
  const read = x.options.queue.ready;
  x.options.queue.ready = async () => { throw new Error('offline'); };
  await tick(t, 60_000);
  assert.equal(x.errors.length, 1);
  x.options.queue.ready = read;
  await tick(t, 28 * 60_000);
  assert.equal(x.turns.length, 0);
  await tick(t, 60_000);
  await tick(t);
  assert.equal(x.turns[0].events[0].kind, 'wi.held');
  await b.refresh();
  await tick(t);
  assert.equal(x.turns.length, 1);
});

test('the half-hour reminder names auto_run is off and keeps capability reasons for claimable tickets', async t => {
  const x = setup(t);
  x.set(row('idle'), row('gpu', '', ['gpu']));
  const b = await x.start();
  await tick(t, 31 * 60_000);
  await tick(t);
  const held = x.turns.flatMap(turn => turn.events).filter(event => event.kind === 'wi.held');
  assert.deepEqual(held.map(event => [event.wi, (event.data as { reason: string }).reason]).sort(),
    [['gpu', 'this host lacks the capabilities gpu'], ['idle', 'auto_run is off']]);
  await b.refresh();
  await tick(t);
  assert.equal(x.turns.flatMap(turn => turn.events).filter(event => event.kind === 'wi.held').length, 2);
});

test('the half-hour reminder says a claimable ticket has not started when auto_run is on', async t => {
  const x = setup(t);
  x.options.settings = { auto_run: true };
  x.set(row('idle'));
  await x.start();
  await tick(t, 31 * 60_000);
  await tick(t);
  const held = x.turns.flatMap(turn => turn.events).filter(event => event.kind === 'wi.held');
  assert.equal(held.length, 1);
  assert.equal((held[0]!.data as { reason: string }).reason, 'the ticket has not started yet');
});

test('only the primary files ready at threshold, respecting lane periods and stable count or UTC keys', async t => {
  const x = setup(t);
  let primary = 'other', count = 2;
  const created: string[] = [], counted: string[] = [];
  const rule = { lane: 'suite', count: ['pf', 'run', 'landings'], min: 3, goal: 'test', every_minutes: 2 };
  x.options.settings = { file: [rule, { ...rule, lane: 'daily', count: ['daily'] }] };
  x.options.filing = {
    primary: async () => primary,
    count: async argv => {
      counted.push(argv[0]);
      return argv[0] === 'daily' ? String(count) : JSON.stringify({ key: 'head', count });
    },
    createReady: async ({ idem }) => { created.push(idem); },
  };
  await x.start();
  assert.deepEqual(counted, []);
  primary = 'a';
  await tick(t, 60_000);
  assert.deepEqual(counted, ['pf', 'daily']);
  count = 3;
  await tick(t, 60_000);
  assert.deepEqual(created, []);
  await tick(t, 60_000);
  assert.deepEqual(created, ['butler:suite:head', 'butler:daily:2026-01-01']);
  assert.equal(x.turns.length, 0);
});

test('pending owner answers wake once through the recovery event with frozen lane and are consumed after success', async t => {
  const x = setup(t);
  await x.open('a');
  await x.guard.apply('a', { kind: 'decision', action: 'park', why: 'question' }, x.guard.get('a'));
  recordOwnerAnswer(x.root, 'a', { id: 'ans-1', wi: 'a', project: 'toy', text: 'FORMAL_ANSWER',
    at: new Date().toISOString(), frozenLane: { marker: 'FROZEN_LANE' } });
  const b = await x.startTicket('a');
  await tick(t);
  assert.equal(x.turns.length, 1);
  assert.deepEqual(x.turns[0].events.map(e => e.kind), ['run.recovered']);
  assert.match(x.turns[0].prompt, /FORMAL_ANSWER/);
  assert.match(x.turns[0].prompt, /FROZEN_LANE/);
  assert.match(x.turns[0].prompt, /# a — .*a\/lane\/LANE\.md/);
  assert.doesNotMatch(x.turns[0].prompt, /a needs xyz/);
  assert.equal(ownerAnswers(x.root, 'a')[0]?.state, 'consumed');
  b.stop();
  await b.start();
  await tick(t);
  assert.equal(x.turns.length, 1);
  recordOwnerAnswer(x.root, 'a', { id: 'ans-2', wi: 'a', project: 'toy', text: 'SECOND_ANSWER',
    at: new Date().toISOString(), frozenLane: { marker: 'FROZEN_LANE' } });
  b.ownerReady('a');
  await tick(t);
  assert.equal(x.turns.length, 2);
  assert.match(x.turns[1].prompt, /SECOND_ANSWER/);
  assert.equal(ownerAnswers(x.root, 'a').every(answer => answer.state === 'consumed'), true);
  recordOwnerAnswer(x.root, 'a', { id: 'ans-3', wi: 'a', project: 'toy', text: 'RETRY_ANSWER',
    at: new Date().toISOString() });
  const turn = x.options.turn;
  x.options.turn = async () => { throw new Error('offline'); };
  b.ownerReady('a');
  await tick(t);
  assert.equal(ownerAnswers(x.root, 'a').find(answer => answer.id === 'ans-3')?.state, 'pending');
  x.options.turn = turn;
  b.ownerReady('a');
  await tick(t);
  assert.equal(ownerAnswers(x.root, 'a').find(answer => answer.id === 'ans-3')?.state, 'consumed');
  assert.match(x.turns.at(-1)!.prompt, /RETRY_ANSWER/);
});

test('a session turn end alone is not a failed step when a handoff arrives', async t => {
  const x = setup(t);
  await x.open('a');
  await x.guard.apply('a', { kind: 'step.started', step: 'probe', session: 'live' });
  await x.startTicket('a');
  x.notify('session/live', 'step.ended');
  await x.guard.apply('a', { kind: 'step.handed_off', session: 'live' });
  x.notify('run/local/a', 'step.handed_off', { wi: 'a' });
  await tick(t);
  assert.deepEqual(x.turns[0].events.map(e => e.kind), ['step.handed_off']);
});

test('member.failed wakes the ticket butler for every step in the same window', async t => {
  const x = setup(t);
  await x.open('a');
  await x.startTicket('a');
  await tick(t, 0);
  const before = x.turns.length;
  const run = (kind: string, data: Record<string, unknown>) => x.notify('run/local/a', kind, { wi: 'a', ...data });
  run('member.failed', { step: 'probe', session: 's1', reason: 'no-model' });
  run('member.failed', { step: 'other', session: 's2', reason: 'exit_other' });
  await tick(t, 20_000);
  const events = x.turns.slice(before)[0]!.events.filter(e => e.kind === 'member.failed');
  assert.deepEqual(events.map(e => (e.data as { step: string }).step).sort(), ['other', 'probe']);
  assert.deepEqual(events.map(e => (e.data as { reason: string }).reason).sort(), ['exit_other', 'no-model']);
});

test('ticket butler reports recovered interrupted members once at startup and a restart does not repeat them', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.UTC(2026, 0, 1) });
  const root = mkdtempSync(join(tmpdir(), 'project-recovered-'));
  t.after(() => rmSync(root, { recursive: true }));
  const turns: ButlerTurn[] = [];
  const bus = {
    subscribe: t.mock.fn<ButlerOptions['bus']['subscribe']>(() => () => {}),
    snapshotOf: t.mock.fn<ButlerOptions['bus']['snapshotOf']>(() => {}),
    publish: t.mock.fn((topic: string, kind: string, data: unknown) => ({ topic, kind, data, at: '', epoch: 'test', seq: 1 })),
  };
  const lane = { project: 'toy', header: { lane: 'tiny', steps: [
    { id: 'probe', run: 'session' }, { id: 'beta', run: 'session' },
  ] } };
  const make = () => new Guard({ root, hub: 'local', bus, slots: new Slots({ job: 2, task: 2, heavy: 1 }),
    stepTimeoutMs: 3600_000, async stop() {}, pendingwrites: { async enqueue() {} }, sessionMessages: () => [1] });
  const first = make();
  await first.open('w', lane, {});
  await first.apply('w', { kind: 'step.started', step: 'probe', session: 's1' });
  await first.setWoken('w', 'beta', { session: 's2', live: true });
  await first.close();
  const guard = make();
  await guard.recover();
  assert.equal(guard.interruptedMembers().length, 1);
  const options: ButlerOptions = { hub: 'local', project: 'toy', root, machine: 'a', bus, guard,
    queue: { async ready() { return []; } }, capabilities: () => ({ declared: new Set(), have: new Set() }),
    async turn(input) { turns.push(input); }, onError: error => { throw error; } };
  const butler = ticketButler({ ...options, wi: 'w' });
  t.after(() => butler.stop());
  await butler.start();
  await tick(t, 20_000);
  const reported = turns.flatMap(turn => turn.events).filter(event => event.kind === 'member.failed');
  assert.equal(reported.length, 1);
  assert.equal((reported[0]!.data as { step: string }).step, 'beta');
  assert.equal((reported[0]!.data as { cause: string }).cause, 'station_restart');
  assert.equal(guard.interruptedMembers().length, 0);
  butler.stop();
  await butler.start();
  await tick(t, 20_000);
  assert.equal(turns.flatMap(turn => turn.events).filter(event => event.kind === 'member.failed').length, 1);
  await guard.close();
});

test('every ticket butler takes only its own interrupted members after recovery', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.UTC(2026, 0, 1) });
  const root = mkdtempSync(join(tmpdir(), 'project-recovered-two-'));
  t.after(() => rmSync(root, { recursive: true }));
  const got: { wi?: string; kind: string }[] = [];
  const bus = {
    subscribe: t.mock.fn<ButlerOptions['bus']['subscribe']>(() => () => {}),
    snapshotOf: t.mock.fn<ButlerOptions['bus']['snapshotOf']>(() => {}),
    publish: t.mock.fn((topic: string, kind: string, data: unknown) => ({ topic, kind, data, at: '', epoch: 't', seq: 1 })),
  };
  const lane = { project: 'toy', header: { lane: 'tiny', steps: [
    { id: 'probe', run: 'session' }, { id: 'beta', run: 'session' },
  ] } };
  const make = () => new Guard({ root, hub: 'local', bus, slots: new Slots({ job: 4, task: 2, heavy: 1 }),
    stepTimeoutMs: 3600_000, async stop() {}, pendingwrites: { async enqueue() {} }, sessionMessages: () => [1] });
  const first = make();
  for (const wi of ['w1', 'w2']) {
    await first.open(wi, lane, {});
    await first.apply(wi, { kind: 'step.started', step: 'probe', session: `p-${wi}` });
    await first.setWoken(wi, 'beta', { session: `s-${wi}`, live: true });
  }
  // A kill leaves live true; recover reports both interrupted members.
  const guard = make();
  await guard.recover();
  for (const wi of ['w1', 'w2']) {
    const butler = ticketButler({ hub: 'local', project: 'toy', root, machine: 'a', bus, guard,
      queue: { async ready() { return []; } }, capabilities: () => ({ declared: new Set(), have: new Set() }),
      async turn(input) { got.push(...input.events.map(event => ({ ...event, wi: event.wi ?? wi }))); },
      onError: (error: unknown) => { throw error; }, wi });
    t.after(() => butler.stop());
    await butler.start();
  }
  for (let i = 0; i < 40; i++) { t.mock.timers.tick(1000); await setImmediate(); }
  assert.deepEqual(got.filter(event => event.kind === 'member.failed').map(event => event.wi).sort(), ['w1', 'w2']);
  await guard.close();
});

test('two stalled members in one wake window both reach the ticket butler', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.UTC(2026, 0, 1) });
  const root = mkdtempSync(join(tmpdir(), 'project-stalled-two-'));
  t.after(() => rmSync(root, { recursive: true }));
  const events: string[] = [];
  const subs: { topic: string; receive: (event: unknown) => void }[] = [];
  const bus: ButlerOptions['bus'] = {
    subscribe: ((topics: readonly string[], _since: unknown, receive: (event: unknown) => void) => {
      subs.push({ topic: topics[0]!, receive });
      return () => {};
    }) as ButlerOptions['bus']['subscribe'],
    snapshotOf: () => {},
    publish: () => ({ topic: '', kind: '', data: undefined, at: '', epoch: 't', seq: 1 }),
  };
  const lane = { project: 'toy', header: { lane: 'tiny', steps: [
    { id: 'probe', run: 'session' }, { id: 'beta', run: 'session' },
  ] } };
  const guard = new Guard({ root, hub: 'local', bus, slots: new Slots({ job: 4, task: 2, heavy: 1 }),
    stepTimeoutMs: 3600_000, async stop() {}, pendingwrites: { async enqueue() {} }, sessionMessages: () => [1] });
  await guard.open('w1', lane, {});
  const butler = ticketButler({ hub: 'local', project: 'toy', root, machine: 'a', bus, guard,
    queue: { async ready() { return []; } }, capabilities: () => ({ declared: new Set(), have: new Set() }),
    async turn(input) { events.push(...input.events.filter(event => event.kind === 'step.model_wait')
      .map(event => (event.data as { step: string }).step)); },
    onError: (error: unknown) => { throw error; }, wi: 'w1' });
  t.after(() => butler.stop());
  await butler.start();
  for (const step of ['probe', 'beta']) {
    for (const { topic, receive } of subs) if (topic === 'run/local/w1') {
      receive({ topic, kind: 'step.model_wait', data: { wi: 'w1', step }, at: '', epoch: 't', seq: 2 });
    }
  }
  for (let i = 0; i < 40; i++) { t.mock.timers.tick(1000); await setImmediate(); }
  assert.deepEqual(events.sort(), ['beta', 'probe']);
  await guard.close();
});

test('one stalled current step reaches the ticket butler once from session and run topics', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.UTC(2026, 0, 1) });
  const root = mkdtempSync(join(tmpdir(), 'project-stalled-one-'));
  t.after(() => rmSync(root, { recursive: true }));
  let count = 0;
  const subs: { topic: string; receive: (event: unknown) => void }[] = [];
  const bus: ButlerOptions['bus'] = {
    subscribe: ((topics: readonly string[], _since: unknown, receive: (event: unknown) => void) => {
      subs.push({ topic: topics[0]!, receive });
      return () => {};
    }) as ButlerOptions['bus']['subscribe'],
    snapshotOf: () => {},
    publish: () => ({ topic: '', kind: '', data: undefined, at: '', epoch: 't', seq: 1 }),
  };
  const lane = { project: 'toy', header: { lane: 'tiny', steps: [{ id: 'probe', run: 'session' }] } };
  const guard = new Guard({ root, hub: 'local', bus, slots: new Slots({ job: 4, task: 2, heavy: 1 }),
    stepTimeoutMs: 3600_000, async stop() {}, pendingwrites: { async enqueue() {} }, sessionMessages: () => [1] });
  await guard.open('w1', lane, {});
  await guard.apply('w1', { kind: 'step.started', step: 'probe', session: 's1' });
  const butler = ticketButler({ hub: 'local', project: 'toy', root, machine: 'a', bus, guard,
    queue: { async ready() { return []; } }, capabilities: () => ({ declared: new Set(), have: new Set() }),
    async turn(input) { count += input.events.filter(event => event.kind === 'step.stalled').length; },
    onError: (error: unknown) => { throw error; }, wi: 'w1' });
  t.after(() => butler.stop());
  await butler.start();
  for (const { topic, receive } of subs) if (topic === 'session/s1') {
    receive({ topic, kind: 'step.stalled', data: { id: 's1' }, at: '', epoch: 't', seq: 2 });
  }
  for (const { topic, receive } of subs) if (topic === 'run/local/w1') {
    receive({ topic, kind: 'step.stalled', data: { id: 's1', wi: 'w1', step: 'probe' }, at: '', epoch: 't', seq: 3 });
  }
  for (let i = 0; i < 40; i++) { t.mock.timers.tick(1000); await setImmediate(); }
  assert.equal(count, 1);
  await guard.close();
});
