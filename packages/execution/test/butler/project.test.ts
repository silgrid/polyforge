import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { Guard, Slots, projectButler, type ButlerOptions, type ButlerTurn } from '../../src/index.ts';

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
  const factory = join(root, 'factory');
  mkdirSync(join(factory, '_butler'), { recursive: true });
  writeFileSync(join(factory, '_butler/handbook.md'), 'factory handbook');
  const turns: ButlerTurn[] = [], errors: unknown[] = [];
  let rows: ReturnType<typeof row>[] = [];
  const reads: string[][] = [];
  const bus = {
    subscribe: t.mock.fn<ButlerOptions['bus']['subscribe']>(() => () => {}),
    publish: t.mock.fn((_topic: string, _kind: string, _data: unknown) => {}),
  };
  function notify(topic: string, kind: string, data: unknown = {}) {
    const call = bus.subscribe.mock.calls.findLast(c => c.arguments[0].includes(topic));
    assert.ok(call, `not subscribed to ${topic}`);
    call.arguments[2]({ topic, kind, data });
  }
  const guard = new Guard({ root, hub: scope.hub, bus, slots: new Slots({ job: 2, task: 2, heavy: 1 }),
    stepTimeoutMs: 3600_000, async stop() {}, async message() { return undefined; }, pendingwrites: { async enqueue() {} } });
  async function open(wi: string) {
    await guard.open(wi, lane, {});
    writeFileSync(join(root, wi, 'LANE.md'), `## 硬底线\n${wi} needs xyz`);
  }
  const options: ButlerOptions = {
    ...scope, root, workspace: root, factory, machine: 'a', bus, guard,
    mailbox: { address: 'butler:local/toy', box: { async inbox() { return []; }, async ack() {} } },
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
  return { root, bus, guard, notify, open, options, start, turns, errors, reads, set: (...list: typeof rows) => { rows = list; } };
}

test('the project wake list excludes progress, normal tools, slot churn and heartbeats', async t => {
  const x = setup(t);
  await x.open('a');
  await x.guard.apply('a', { kind: 'step.started', session: 'live', step: 'probe' });
  await x.start();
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
  assert.match(x.turns[0].prompt, /a needs xyz/);
  assert.match(x.turns[0].prompt, /factory handbook/);
  assert.deepEqual(x.errors, []);
});

test('busy rounds drain as one later turn and a failed delivery retries without losing mail', async t => {
  const x = setup(t);
  const gate = Promise.withResolvers<void>();
  const ack: string[] = [];
  x.options.mailbox.box.ack = async (_, id) => { ack.push(id); };
  x.options.turn = async input => {
    x.turns.push(input);
    if (x.turns.length === 1) await gate.promise;
    if (x.turns.length === 2) throw new Error('offline');
  };
  await x.start();
  const mail = (id: string) => x.notify('mailbox/butler:local/toy', 'msg.to.butler', { id, text: 'ask' });
  mail('m1');
  await tick(t);
  mail('m2');
  await tick(t, 30_000);
  mail('m3');
  assert.equal(x.turns.length, 1);
  assert.deepEqual(ack, []);
  gate.resolve();
  await setImmediate();
  assert.equal(x.turns.length, 2);
  assert.deepEqual(ack, ['m1']);
  await tick(t);
  assert.equal(x.turns[2].events.length, 2);
  assert.deepEqual(ack, ['m1', 'm2', 'm3']);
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
  assert.deepEqual(x.turns[2].events.map(e => e.wi), ['d']);
  assert.equal(x.bus.publish.mock.calls.filter(c => c.arguments[1] === 'wi.ready').length, 3);
  b.stop();
  const end = x.reads.length;
  await tick(t, 120_000);
  assert.equal(x.reads.length, end);
});
