import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { AihubTransportError } from '@polyforge/hub';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import { Guard, Slots, projectProgram, ticketButler, ticketStarts, recordOwnerAnswer, ownerAnswers, returnedToDraft,
  type ButlerTurn, type ProgramOptions, type TicketButlerOptions } from '../../src/index.ts';

function row(id: string, heldBy = '', capabilities: string[] = []) {
  return { item: { id, slug: `toy#${id}`, project: 'toy', bundle_name: 'tiny', priority: 'normal', created_at: '' },
    claim: { waitedBy: 0, heldBy, capabilities } };
}

const scope = { hub: 'local', project: 'toy' };
const lane = { project: scope.project, header: { lane: 'tiny', steps: [{ id: 'probe', run: 'session' }] } };
const tick = async (t: TestContext, ms = 1_000) => {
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
    subscribe: t.mock.fn<ProgramOptions['bus']['subscribe']>(() => () => {}),
    snapshotOf: t.mock.fn<ProgramOptions['bus']['snapshotOf']>(() => {}),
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
  // What AIHub and the claim journal answer; `open` decides how one start ends.
  const status = new Map<string, string>(), claims = new Map<string, string>();
  const opened: string[] = [], reminded: string[][] = [], changed: string[] = [];
  // The owner's box: it outlives a restart.
  const box = new Set<string>();
  const world = { paused: false, stopping: false, taking: undefined as string | undefined, open: async (wi: string, _signal?: AbortSignal): Promise<unknown> => open(wi) };
  const starts = () => ticketStarts({ root, log() {}, waitingForSlot: () => false, stopping: () => world.stopping,
    claims: { sessionID: wi => claims.has(wi) ? 'held' : undefined, projectOf: wi => claims.get(wi), pending: () => [...claims.keys()] },
    open: async (wi, signal) => { opened.push(wi); await world.open(wi, signal); },
    admission: () => { if (world.paused) throw new PfError('DAEMON-409', 'Host is paused'); },
    opened: wi => guard.list().some(run => run.wi === wi && !returnedToDraft(run)),
    ticket: async wi => { reads.push([wi]); return { status: status.get(wi) ?? 'ready' }; },
    changed: (ticket, error) => { changed.push(`${ticket.wi}: ${error}`); }, gone() {} });
  const options: ProgramOptions = {
    ...scope, machine: 'a', bus, guard, starts: starts(),
    queue: { async ready(project, machine) { reads.push([project, machine]); return rows; } },
    capabilities: () => ({ declared: new Set(['gpu']), have: new Set() }),
    taking: wi => world.taking === wi,
    remind: (item, reason) => { reminded.push([item.id, reason]); box.add(item.id); },
    reminded: wi => box.has(wi),
    keep: wis => { for (const wi of box) if (!wis.has(wi)) box.delete(wi); }, onError: error => errors.push(error),
  };
  const ticket: Omit<TicketButlerOptions, 'wi'> = { ...scope, root, bus, guard, async park() {},
    async turn(input) { turns.push(input); }, onError: error => errors.push(error) };
  async function start() {
    const program = projectProgram(options);
    t.after(() => program.stop());
    await program.start();
    return program;
  }
  /** A restart of the host: what only memory held is gone. */
  function restart() { options.starts = starts(); return options.starts as ReturnType<typeof starts>; }
  const store = () => options.starts as ReturnType<typeof starts>;
  const submit = (wi: string) => store().submit(wi, { project: 'toy', slug: `toy#${wi}`, at: new Date().toISOString() });
  async function startTicket(wi: string) {
    const butler = ticketButler({ ...ticket, wi, turn: input => ticket.turn(input) });
    t.after(() => butler.stop());
    await butler.start();
    return butler;
  }
  return { root, bus, guard, notify, open, options, ticket, world, status, claims, opened, reminded, box, changed, start, restart, store, submit, startTicket, turns, errors, reads, set: (...list: typeof rows) => { rows = list; } };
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
  await tick(t, 999);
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

test('busy ticket work drains as one later event batch and a failed delivery retries without losing events', async t => {
  const x = setup(t);
  const gate = Promise.withResolvers<void>();
  await x.guard.open('a', lane, {});
  await x.guard.apply('a', { kind: 'step.started', session: 'live', step: 'probe' });
  x.ticket.turn = async input => {
    x.turns.push(input);
    if (x.turns.length === 1) await gate.promise;
    if (x.turns.length === 2) throw new Error('offline');
  };
  await x.startTicket('a');
  const failed = (step: string) => x.notify('run/local/a', 'member.failed', { wi: 'a', step });
  failed('one');
  await tick(t);
  assert.equal(x.turns.length, 1);
  failed('two');
  await tick(t, 1_000);
  gate.resolve();
  await setImmediate();
  await tick(t, 0);
  assert.equal(x.turns.length, 2);
  await tick(t, 10_000);
  assert.equal(x.turns.length, 3);
  assert.deepEqual(x.turns[2].events.map(e => (e.data as { step: string }).step), ['two']);
  assert.equal(x.errors.length, 1);
});

test('a failed turn retries after ten seconds', async t => {
  const x = setup(t);
  await x.open('a');
  await x.guard.apply('a', { kind: 'step.started', session: 'live', step: 'probe' });
  let fails = 1;
  x.ticket.turn = async input => {
    x.turns.push(input);
    if (fails-- > 0) throw new Error('offline');
  };
  await x.startTicket('a');
  x.notify('run/local/a', 'member.failed', { wi: 'a', step: 'probe' });
  await tick(t);
  assert.equal(x.turns.length, 1);
  assert.equal(x.errors.length, 1);
  await tick(t, 9_999);
  assert.equal(x.turns.length, 1);
  await tick(t, 1);
  assert.equal(x.turns.length, 2);
  assert.deepEqual(x.turns[1].events.map(e => (e.data as { step: string }).step), ['probe']);
});

test('an event that arrives during a failed turn waits the ten seconds with it', async t => {
  const x = setup(t);
  await x.open('a');
  await x.guard.apply('a', { kind: 'step.started', session: 'live', step: 'probe' });
  const failed = (step: string) => x.notify('run/local/a', 'member.failed', { wi: 'a', step });
  let fail!: () => void;
  x.ticket.turn = input => {
    x.turns.push(input);
    return x.turns.length === 1 ? new Promise((_, reject) => { fail = () => reject(new Error('offline')); }) : Promise.resolve();
  };
  await x.startTicket('a');
  failed('first');
  await tick(t);
  assert.equal(x.turns.length, 1);
  failed('second');
  // The second event's own window is running when the turn fails.
  await tick(t, 500);
  fail();
  await tick(t, 0);
  await tick(t, 9_999);
  assert.equal(x.turns.length, 1);
  await tick(t, 1);
  assert.equal(x.turns.length, 2);
  assert.deepEqual(x.turns[1].events.map(e => (e.data as { step: string }).step).sort(), ['first', 'second']);
});

test('a ticket held elsewhere waits with the reason and starts once it is free; reads follow landings and the minute, never a model', async t => {
  const x = setup(t);
  x.submit('a'); x.submit('c');
  x.set(row('a', 'claim_for'), row('b', '', ['gpu']), row('c', '', ['unknown']));
  const b = await x.start();
  assert.deepEqual(x.reads, [['toy', 'a']]);
  await tick(t, 60_000);
  assert.equal(x.reads.length, 2);
  assert.deepEqual(x.opened, []);
  assert.deepEqual(x.store().list().map(({ wi, slug, waiting, reason }) => [wi, slug, waiting, reason]), [['a', 'toy#a', false, 'claim_for'],
    ['c', 'toy#c', false, 'it needs the capability "unknown", which no repository of the project declares']]);
  x.set(row('a'));
  x.notify('wi/local/toy', 'landings.changed');
  await tick(t, 0);
  assert.deepEqual(x.opened, ['a']);
  await b.refresh();
  assert.deepEqual(x.opened, ['a'], 'an open run is not started again');
  assert.equal(x.turns.length, 0);
  b.stop();
  const end = x.reads.length;
  await tick(t, 120_000);
  assert.equal(x.reads.length, end);
});

test('a submission starts at once and only that ticket; auto_run starts every claimable one', async t => {
  const x = setup(t);
  x.set(row('a'), row('b'));
  const b = await x.start();
  assert.deepEqual(x.opened, []);
  x.submit('a');
  await b.refresh();
  assert.deepEqual(x.opened, ['a']);
  await tick(t, 60_000);
  assert.deepEqual(x.opened, ['a']);
  b.stop();
  x.options.settings = { auto_run: true };
  await x.start();
  assert.deepEqual(x.opened, ['a', 'b']);
});

test('a start that waits holds back neither another submission nor runs twice', async t => {
  const x = setup(t);
  const gate = Promise.withResolvers<void>();
  x.world.open = wi => wi === 'a' ? gate.promise : x.open(wi);
  x.set(row('a'), row('b'));
  const b = await x.start();
  x.submit('a');
  await b.refresh();
  x.submit('b');
  await b.refresh();
  assert.deepEqual(x.opened, ['a', 'b']);
  gate.resolve();
});

test('a submission outlives a replaced program and a restart before the claim, and is never opened twice', async t => {
  const x = setup(t);
  const first = await x.start();
  x.submit('a');
  first.stop();
  x.restart();
  x.set(row('a'), row('b'));
  const next = await x.start();
  assert.deepEqual(x.opened, ['a']);
  next.stop();
  x.restart();
  await x.start();
  await tick(t, 60_000);
  assert.deepEqual(x.opened, ['a']);
});

test('a ticket returned for a new plan starts again only when submitted', async t => {
  const x = setup(t);
  for (const wi of ['draft', 'waiting']) {
    await x.open(wi);
    await x.guard.apply(wi, { kind: 'decision', action: 'park', why: wi === 'draft' ? 'replan: changed' : 'owner',
      ...(wi === 'draft' && { target: 'probe' }) }, x.guard.get(wi));
  }
  const b = await x.start();
  x.set(row('draft'), row('waiting'));
  x.world.open = async () => {};
  await b.refresh();
  assert.deepEqual(x.opened, []);
  x.submit('draft');
  await b.refresh();
  assert.deepEqual(b.claimable(), ['draft']);
  assert.deepEqual(x.opened, ['draft']);
});

const refused = (reason: string) => new PfError('CORE-409', reason, new GoRawJSON(JSON.stringify({ reason })));

test('a claim held or an unreachable hub is no failure: the place and the reason stay and the next read tries again', async t => {
  const x = setup(t);
  x.set(row('a'));
  x.submit('a');
  for (const [error, reason] of [[refused('CLAIM_HELD'), 'CLAIM_HELD'], [new AihubTransportError('connect refused')],
    [new PfError('DAEMON-414', '项目设置读不到', undefined, { cause: new AihubTransportError('timeout') })]] as const) {
    x.world.open = async () => { throw error; };
    const b = await x.start();
    await setImmediate();
    const [waiting] = x.store().list();
    assert.deepEqual([waiting!.reason, waiting!.failed], [reason ?? error.message, undefined]);
    b.stop();
  }
  // The claim's answer was lost after the hub took it: the queue lists the ticket no more, the journal still does.
  x.set();
  x.claims.set('a', 'toy');
  x.world.open = x.open;
  await x.start();
  assert.deepEqual(x.opened, ['a', 'a', 'a', 'a']);
  assert.deepEqual(x.store().list(), []);
  assert.deepEqual(x.changed, []);
});

test('a start refused before the claim gives up its place, says why and waits for a retry; so does an auto_run one', async t => {
  const x = setup(t);
  x.options.settings = { auto_run: true };
  x.world.open = async () => { throw new Error('lane is not installed'); };
  x.set(row('a'), row('b'));
  x.submit('a');
  const b = await x.start();
  await tick(t, 60_000);
  assert.deepEqual(x.opened, ['a', 'b']);
  assert.deepEqual(x.store().list().map(({ wi, slug, failed }) => [wi, slug, failed]),
    [['a', 'toy#a', 'lane is not installed'], ['b', 'toy#b', 'lane is not installed']]);
  assert.equal(x.store().submission('a'), undefined);
  assert.deepEqual(x.changed, ['a: lane is not installed', 'b: lane is not installed']);
  x.world.open = x.open;
  x.submit('a');
  await b.refresh();
  assert.deepEqual(x.opened, ['a', 'b', 'a']);
  assert.deepEqual(x.store().list().map(row => row.wi), ['b']);
  // Leaving ready and coming back is a new ticket to an auto_run project.
  x.status.set('b', 'needs_owner');
  x.set();
  await b.refresh();
  x.set(row('b'));
  await b.refresh();
  assert.deepEqual(x.opened, ['a', 'b', 'a', 'b']);
});

test('a start that fails after the claim keeps the claim and opens again on a retry, not by itself', async t => {
  const x = setup(t);
  x.set(row('a'));
  x.submit('a');
  x.world.open = async wi => { x.claims.set(wi, 'toy'); x.store().claimed(wi); throw new AihubTransportError('memories unavailable'); };
  const b = await x.start();
  x.set();
  await tick(t, 60_000);
  assert.deepEqual(x.opened, ['a']);
  assert.deepEqual(x.store().list().map(({ slug, failed }) => [slug, failed]), [['toy#a', 'memories unavailable']]);
  x.world.paused = true;
  assert.throws(() => x.store().retry('a'), /Host is paused/);
  assert.equal(x.store().list()[0]!.failed, 'memories unavailable');
  x.world.paused = false;
  x.world.open = x.open;
  assert.equal(x.store().retry('a'), true);
  await setImmediate();
  assert.deepEqual(x.opened, ['a', 'a']);
  assert.equal(x.store().retry('a'), false, 'an open run is not started again');
  b.stop();
});

test('a submission outside the queue goes only when its ticket is no longer ready', async t => {
  const x = setup(t);
  for (const wi of ['blocked', 'gone', 'claimed']) x.submit(wi);
  x.claims.set('claimed', 'toy');
  x.world.open = () => new Promise(() => {});
  x.status.set('gone', 'canceled'); x.status.set('claimed', 'running');
  await x.start();
  assert.deepEqual(x.store().kept('toy').sort(), ['blocked', 'claimed']);
  assert.match(x.store().reason('blocked')!, /前置票还没完成，或它的仓库/);
  assert.deepEqual(x.reads, [['toy', 'a'], ['blocked'], ['gone']]);
});

test('a ticket canceled while its start waits for a slot leaves the line without a failure', async t => {
  const x = setup(t);
  x.options.settings = { auto_run: true };
  const left: string[] = [];
  x.world.open = (wi, signal) => new Promise((_, reject) => {
    signal!.addEventListener('abort', () => { left.push(wi); reject(signal!.reason); }, { once: true });
  });
  x.set(row('a'), row('b'));
  x.submit('a');
  const b = await x.start();
  for (const wi of ['a', 'b']) x.status.set(wi, 'canceled');
  x.set();
  await b.refresh();
  await setImmediate();
  assert.deepEqual(left, ['a', 'b']);
  assert.deepEqual([x.store().list(), x.changed], [[], []]);
});

test('auto_run keeps away from a ticket being claimed for a session; one somebody submitted starts', async t => {
  const x = setup(t);
  x.options.settings = { auto_run: true };
  x.world.taking = 'a';
  x.set(row('a'), row('b'));
  const b = await x.start();
  assert.deepEqual(x.opened, ['b']);
  await tick(t, 31 * 60_000);
  assert.deepEqual(x.reminded, [['a', '正在被会话领取，等结果']]);
  x.submit('a');
  await b.refresh();
  assert.deepEqual(x.opened, ['b', 'a']);
});

test("auto_run leaves the main session's tickets alone", async t => {
  const x = setup(t);
  x.options.settings = { auto_run: true };
  const hand = (id: string) => { const r = row(id); return { ...r, item: { ...r.item, bundle_name: 'session' } }; };
  x.set(hand('hand'), hand('switched'), { ...row('dev'), item: { ...row('dev').item, bundle_name: 'develop' } });
  // Submitted while it had a workflow, then handed to the main session before it started.
  x.submit('switched');
  const b = await x.start();
  await tick(t, 31 * 60_000);
  assert.deepEqual([x.opened, x.reminded], [['dev'], []]);
  assert.deepEqual([b.queue(), b.claimable(), x.store().list()], [{ tickets: [] }, [], []]);
});

test('the last read says of each ready ticket nobody submitted what holds it, and with auto_run why it has not started', async t => {
  const x = setup(t), taken = 'component toy:core is taken by toy#9 (running)';
  x.options.settings = { auto_run: true };
  x.world.paused = true;
  x.world.open = () => Promise.reject(refused('CLAIM_HELD'));
  x.set(row('held', taken), row('next'), row('run'), row('asked', taken));
  await x.open('run');
  x.submit('asked');
  const b = await x.start();
  assert.deepEqual(b.queue(), { tickets: [{ wi: 'held', reason: '等 toy#9 做完：都改 core' }, { wi: 'next', reason: '主机已暂停，到「管理主机」恢复后才能开跑' }] });
  assert.deepEqual(x.store().list().map(entry => entry.wi), ['asked'], 'only what was submitted is in the line');
  x.world.paused = false;
  await b.refresh();
  await setImmediate();
  assert.deepEqual(b.queue().tickets?.at(-1), { wi: 'next', reason: 'CLAIM_HELD' });
  const ready = x.options.queue.ready;
  x.options.queue.ready = async () => { throw new Error('offline'); };
  await b.refresh();
  assert.deepEqual([b.queue().unread, b.queue().tickets?.length], ['offline', 2], 'a read that failed keeps the one before it');
  x.options.queue.ready = async () => undefined;
  await b.refresh();
  assert.deepEqual([b.queue().unread, b.queue().tickets?.length], ['没有权限读这个项目的就绪队列', 2]);
  x.options.queue.ready = ready;
  x.set(row('held'));
  x.world.open = x.open;
  await b.refresh();
  await setImmediate();
  assert.deepEqual([x.opened, b.queue()], [['next', 'held'], { tickets: [] }]);
  b.stop();
  x.options.settings = { auto_run: false };
  x.set(row('later', taken), row('free'));
  assert.deepEqual((await x.start()).queue(), { tickets: [{ wi: 'later', reason: '等 toy#9 做完：都改 core' }, { wi: 'free' }] });
});

test('until the queue is read nothing is said of its tickets; the page is told once it is, and again only when that changes', async t => {
  const x = setup(t), ready = x.options.queue.ready;
  const told = () => x.bus.publish.mock.calls.filter(call => call.arguments[1] === 'queue.changed').map(call => call.arguments[0]);
  x.set(row('held', 'component toy:core is taken by toy#9 (running)'));
  const gate = Promise.withResolvers<void>();
  x.options.queue.ready = async (...read) => { await gate.promise; return ready(...read); };
  const program = projectProgram(x.options);
  t.after(() => program.stop());
  const started = program.start();
  await setImmediate();
  assert.deepEqual([program.queue(), told()], [{}, []]);
  gate.resolve();
  await started;
  assert.deepEqual([program.queue().tickets?.length, told()], [1, ['wi/local/toy']]);
  await program.refresh();
  assert.equal(told().length, 1);
  x.set(row('held'));
  await program.refresh();
  assert.deepEqual([program.queue().tickets, told().length], [[{ wi: 'held' }], 2]);
  x.options.queue.ready = async () => { throw new Error('offline'); };
  await program.refresh();
  assert.deepEqual([program.queue().unread, told().length], ['offline', 3]);
});

test('turning auto_run off takes the unclaimed tickets nobody submitted out of the line', async t => {
  const x = setup(t);
  x.options.settings = { auto_run: true };
  const left: string[] = [];
  x.world.open = (wi, signal) => new Promise((_, reject) => {
    signal!.addEventListener('abort', () => { left.push(wi); reject(signal!.reason); }, { once: true });
  });
  x.set(row('a'), row('b'), row('c'));
  x.submit('a');
  x.claims.set('c', 'toy');
  (await x.start()).stop();
  assert.deepEqual(x.opened, ['a', 'b', 'c']);
  x.options.settings = { auto_run: false };
  await x.start();
  await setImmediate();
  assert.deepEqual([left, x.changed], [['b'], []]);
  assert.deepEqual(x.store().list().map(entry => entry.wi).sort(), ['a', 'c']);
});

test('a queue this connection may not read is not an empty one, and neither is one it cannot reach', async t => {
  const x = setup(t);
  x.submit('a');
  x.status.set('a', 'canceled');
  const ready = x.options.queue.ready;
  x.options.queue.ready = async () => undefined;
  const b = await x.start();
  assert.match(x.store().list()[0]!.reason!, /没有权限/);
  x.options.queue.ready = async () => { throw new Error('offline'); };
  await b.refresh();
  assert.equal(x.store().list()[0]!.reason, 'offline');
  assert.deepEqual(x.reads, []);
  x.options.queue.ready = ready;
  await b.refresh();
  assert.deepEqual(x.store().list(), []);
});

test('a paused host starts nothing and says so; it goes on by itself, and a stopping one forgets nothing', async t => {
  const x = setup(t);
  x.set(row('a'));
  x.submit('a');
  x.world.paused = true;
  const b = await x.start();
  assert.deepEqual(x.opened, []);
  assert.match(x.store().list()[0]!.reason!, /^主机已暂停，/);
  x.world.paused = false;
  x.world.open = async () => { x.world.stopping = true; throw new Error('aborted'); };
  await b.refresh();
  await setImmediate();
  assert.deepEqual(x.opened, ['a']);
  assert.ok(x.store().submission('a'));
  assert.equal(x.store().failure('a'), undefined);
});

test('a restart starts unclaimed work, not tickets that have a run', async t => {
  const x = setup(t);
  for (const wi of ['idle', 'running', 'old']) await x.open(wi);
  // A row from an older ledger: nobody accepts any more, so its own butler goes on.
  await x.guard.apply('old', { kind: 'decision', action: 'accept', why: 'ready' }, x.guard.get('old'));
  await x.guard.apply('running', { kind: 'step.started', step: 'probe', session: 'live' });
  x.set(row('idle'), row('running'), row('old'), row('new'));
  x.options.settings = { auto_run: true };
  const b = await x.start();
  assert.deepEqual(x.opened, ['new']);
  assert.deepEqual(b.claimable(), []);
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

test('blocked work is reminded once per uninterrupted wait, preserving the wait across disconnection', async t => {
  const x = setup(t);
  const primary = 'waits for the primary host m1 of its executor Ann (usr_a)';
  x.set(row('blocked', primary));
  x.submit('blocked');
  const b = await x.start();
  const read = x.options.queue.ready;
  x.options.queue.ready = async () => { throw new Error('offline'); };
  await tick(t, 60_000);
  assert.equal(x.errors.length, 1);
  x.options.queue.ready = read;
  await tick(t, 28 * 60_000);
  assert.deepEqual(x.reminded, []);
  await tick(t, 60_000);
  assert.deepEqual(x.reminded, [['blocked', `这张票只能在执行人的主力主机上跑，到那台主机上开跑（${primary}）`]]);
  await b.refresh();
  await tick(t);
  assert.equal(x.reminded.length, 1);
});

test('the half-hour reminder says a submitted ticket waits for a slot or failed, and leaves one nobody submitted alone', async t => {
  const x = setup(t);
  x.set(row('idle'), row('gpu', '', ['gpu']), row('slot'), row('bad'), row('lacks', '', ['gpu']));
  for (const wi of ['slot', 'bad', 'lacks']) x.submit(wi);
  x.world.open = wi => wi === 'bad' ? Promise.reject(new Error('no lane')) : new Promise(() => {});
  const b = await x.start();
  await tick(t, 31 * 60_000);
  assert.deepEqual(x.reminded.slice().sort(), [['bad', '没跑起来：no lane'], ['lacks', 'this host lacks the capabilities gpu'],
    ['slot', '还在等空位']]);
  await b.refresh();
  assert.equal(x.reminded.length, 3);
});

test('the half hour counts from the submission, not from when the ticket became ready', async t => {
  const x = setup(t);
  x.set(row('late', 'held'));
  const b = await x.start();
  await tick(t, 120 * 60_000);
  x.submit('late');
  await b.refresh();
  await tick(t, 29 * 60_000);
  assert.equal(x.reminded.length, 0);
  await tick(t, 60_000);
  assert.deepEqual(x.reminded.map(([wi]) => wi), ['late']);
});

test('a restart does not remind again of a ticket whose reminder is still in the box, and the reminder goes once the ticket runs', async t => {
  const x = setup(t);
  x.set(row('a', 'held'), row('b', 'held'));
  x.submit('a'); x.submit('b');
  const before = await x.start();
  await tick(t, 31 * 60_000);
  assert.deepEqual([x.reminded.length, [...x.box]], [2, ['a', 'b']]);
  before.stop();
  x.restart();
  const after = await x.start();
  await tick(t, 31 * 60_000);
  assert.deepEqual([x.reminded.length, [...x.box]], [2, ['a', 'b']]);
  const ready = x.options.queue.ready;
  x.options.queue.ready = async () => undefined;
  await after.refresh();
  x.options.queue.ready = async () => { throw new Error('offline'); };
  await after.refresh();
  assert.deepEqual([...x.box], ['a', 'b'], 'a queue nobody could read takes nothing back');
  x.options.queue.ready = ready;
  await x.open('a');
  await after.refresh();
  assert.deepEqual([...x.box], ['b']);
  x.set();
  x.status.set('b', 'canceled');
  await after.refresh();
  assert.deepEqual([...x.box], []);
});

test('turning auto_run off takes back the reminder of a ticket nobody submitted', async t => {
  const x = setup(t);
  x.options.settings = { auto_run: true };
  x.set(row('a', 'held'));
  const on = await x.start();
  await tick(t, 31 * 60_000);
  assert.deepEqual([...x.box], ['a']);
  on.stop();
  x.options.settings = { auto_run: false };
  await x.start();
  assert.deepEqual([...x.box], []);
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
  b.ownerReady();
  await tick(t);
  assert.equal(x.turns.length, 2);
  assert.match(x.turns[1].prompt, /SECOND_ANSWER/);
  assert.equal(ownerAnswers(x.root, 'a').every(answer => answer.state === 'consumed'), true);
  recordOwnerAnswer(x.root, 'a', { id: 'ans-3', wi: 'a', project: 'toy', text: 'RETRY_ANSWER',
    at: new Date().toISOString() });
  const turn = x.ticket.turn;
  x.ticket.turn = async () => { throw new Error('offline'); };
  b.ownerReady();
  await tick(t);
  assert.equal(ownerAnswers(x.root, 'a').find(answer => answer.id === 'ans-3')?.state, 'pending');
  x.ticket.turn = turn;
  b.ownerReady();
  await tick(t, 10_000);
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
  await tick(t, 1_000);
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
    subscribe: t.mock.fn<ProgramOptions['bus']['subscribe']>(() => () => {}),
    snapshotOf: t.mock.fn<ProgramOptions['bus']['snapshotOf']>(() => {}),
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
  const options: Omit<TicketButlerOptions, 'wi'> = { hub: 'local', project: 'toy', root, bus, guard, async park() {},
    async turn(input) { turns.push(input); }, onError: error => { throw error; } };
  const butler = ticketButler({ ...options, wi: 'w' });
  t.after(() => butler.stop());
  await butler.start();
  await tick(t, 1_000);
  const reported = turns.flatMap(turn => turn.events).filter(event => event.kind === 'member.failed');
  assert.equal(reported.length, 1);
  assert.equal((reported[0]!.data as { step: string }).step, 'beta');
  assert.equal((reported[0]!.data as { cause: string }).cause, 'station_restart');
  assert.equal(guard.interruptedMembers().length, 0);
  butler.stop();
  await butler.start();
  await tick(t, 1_000);
  assert.equal(turns.flatMap(turn => turn.events).filter(event => event.kind === 'member.failed').length, 1);
  await guard.close();
});

test('every ticket butler takes only its own interrupted members after recovery', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.UTC(2026, 0, 1) });
  const root = mkdtempSync(join(tmpdir(), 'project-recovered-two-'));
  t.after(() => rmSync(root, { recursive: true }));
  const got: { wi?: string; kind: string }[] = [];
  const bus = {
    subscribe: t.mock.fn<ProgramOptions['bus']['subscribe']>(() => () => {}),
    snapshotOf: t.mock.fn<ProgramOptions['bus']['snapshotOf']>(() => {}),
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
    const butler = ticketButler({ hub: 'local', project: 'toy', root, bus, guard, async park() {},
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
  const bus: ProgramOptions['bus'] = {
    subscribe: ((topics: readonly string[], _since: unknown, receive: (event: unknown) => void) => {
      subs.push({ topic: topics[0]!, receive });
      return () => {};
    }) as ProgramOptions['bus']['subscribe'],
    snapshotOf: () => {},
    publish: () => ({ topic: '', kind: '', data: undefined, at: '', epoch: 't', seq: 1 }),
  };
  const lane = { project: 'toy', header: { lane: 'tiny', steps: [
    { id: 'probe', run: 'session' }, { id: 'beta', run: 'session' },
  ] } };
  const guard = new Guard({ root, hub: 'local', bus, slots: new Slots({ job: 4, task: 2, heavy: 1 }),
    stepTimeoutMs: 3600_000, async stop() {}, pendingwrites: { async enqueue() {} }, sessionMessages: () => [1] });
  await guard.open('w1', lane, {});
  const butler = ticketButler({ hub: 'local', project: 'toy', root, bus, guard, async park() {},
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
  const bus: ProgramOptions['bus'] = {
    subscribe: ((topics: readonly string[], _since: unknown, receive: (event: unknown) => void) => {
      subs.push({ topic: topics[0]!, receive });
      return () => {};
    }) as ProgramOptions['bus']['subscribe'],
    snapshotOf: () => {},
    publish: () => ({ topic: '', kind: '', data: undefined, at: '', epoch: 't', seq: 1 }),
  };
  const lane = { project: 'toy', header: { lane: 'tiny', steps: [{ id: 'probe', run: 'session' }] } };
  const guard = new Guard({ root, hub: 'local', bus, slots: new Slots({ job: 4, task: 2, heavy: 1 }),
    stepTimeoutMs: 3600_000, async stop() {}, pendingwrites: { async enqueue() {} }, sessionMessages: () => [1] });
  await guard.open('w1', lane, {});
  await guard.apply('w1', { kind: 'step.started', step: 'probe', session: 's1' });
  const butler = ticketButler({ hub: 'local', project: 'toy', root, bus, guard, async park() {},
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
