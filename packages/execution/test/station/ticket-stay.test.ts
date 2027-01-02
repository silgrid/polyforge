import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createMailbox } from '@polyforge/messaging';
import { Guard, Slots } from '../../src/guard/index.ts';
import { memberMailboxPort } from '../../src/station/members.ts';
import { ticketMail, type Connected } from '../../src/station/ticket-mail.ts';

const scope = { hub: 'red', project: 'demo' };
const lane = {
  project: 'demo',
  header: {
    lane: 'alpha-lane',
    steps: [
      { id: 'build', run: 'session', brief: 'build.md' },
      { id: 'review', run: 'session', brief: 'review.md' },
    ],
  },
};

type FakeHost = { running: boolean; backgroundRunning: boolean; status(): { running: boolean } };

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ticket-stay-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const guard = new Guard({
    root, hub: 'red', stepTimeoutMs: 60_000,
    slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async () => {},
    pendingwrites: { enqueue: async () => {} },
    bus: { publish() {} },
  });
  t.after(() => guard.close());
  await guard.open('wi1', lane, {});

  const hosts = new Map<string, FakeHost>();
  const sessions = new Map<string, { id: string; startedBy?: string; butler?: { wi: string; project: string } }>();
  const waits = new Map<string, string[]>();
  const runningCommands = new Set<string>();
  const quotas = new Map<string, unknown>();

  const port = memberMailboxPort({
    ofSession: session => guard.placeOfSession(session),
    ofFixed: id => guard.placeOfFixed(id),
    butlerSession: () => undefined,
    logicalButler: project => `butler:red/${project}` as const,
  });

  const box = createMailbox({
    state: join(root, 'mail'),
    bus: { publish() {}, snapshotOf() {} },
    projectOf: () => scope,
    members: port,
    dispatchOf: session => {
      const view = guard.view(session);
      return view ? { step: view.step, round: view.round, session } : undefined;
    },
    admitMail: ({ address, message }) => {
      const target = port.resolve?.(address);
      const id = target?.kind === 'step' ? target.session?.slice('session:'.length) : address.slice('session:'.length);
      if (id) box.sessionRow(id, { type: 'message_end', message: { role: 'user', requestId: message.id } });
      return { outcome: 'accepted' };
    },
    echoed: () => false,
  });

  const cell = {
    guard,
    memberMailbox: port,
    turnLimits: () => ({ silenceWindowMs: 600_000, stepTimeoutMs: 0, stallWindowMs: -1 }),
    projectOf: () => 'demo',
    directory: () => ({ cell: 'red', mappings: [], executions: [], butlers: [] }),
    projects: { rowFor: () => undefined },
    speak: async () => { throw new Error('unused'); },
    tools: {
      wake: async () => ({ state: 'queued' as const, step: 'review' }),
      ended: async () => {},
      undelivered: () => false,
      dispatched: () => false,
      takeBrief: () => undefined,
      runningCommand: (id: string) => runningCommands.has(id),
    },
  } as unknown as Connected;

  const mail = ticketMail({
    hubs: new Map([['red', cell]]),
    runs: () => undefined,
    service: () => ({
      hosts,
      store: { sessions },
      quotaUntil: (id: string) => quotas.get(id),
      reconsider() {},
    }) as never,
    mailbox: () => box,
    waitsFor: id => waits.get(id) ?? [],
    moved() {},
    workspaceState: () => 'active',
    protocolOf: () => 'pi',
    log() {},
  });

  function setHost(id: string, { running = false, backgroundRunning = false } = {}) {
    hosts.set(id, { running, backgroundRunning, status() { return { running: this.running }; } });
  }

  const fixed = (step: string) => guard.members('wi1').agents[step]!;

  async function sendStep(fromStep: string, toStep: string, text: string) {
    return box.local({ kind: 'step', address: `session:${fixed(fromStep)}` }).send({
      to: `agent:${fixed(toStep)}@localhost`, text, workItem: 'wi1', scope,
    });
  }

  async function replyStep(fromStep: string, replyTo: string, text: string) {
    return box.local({ kind: 'step', address: `session:${fixed(fromStep)}` }).reply(replyTo, {
      text, workItem: 'wi1', scope,
    });
  }

  return { guard, box, mail, hosts, waits, runningCommands, setHost, fixed, sendStep, replyStep };
}

test('stays when another live member has background work, waits on a child, or runs a step command', async t => {
  const f = await setup(t);
  const buildId = randomUUID();
  const reviewId = randomUUID();
  await f.guard.apply('wi1', { kind: 'step.started', step: 'build', session: buildId });
  await f.guard.setWoken('wi1', 'review', { session: reviewId, live: true });
  f.setHost(buildId, { running: false });
  f.setHost(reviewId, { running: false, backgroundRunning: true });

  assert.equal(f.mail.stayRound(buildId), true);

  f.setHost(reviewId, { running: false, backgroundRunning: false });
  assert.equal(f.mail.stayRound(buildId), false);

  f.waits.set(reviewId, ['subagent']);
  assert.equal(f.mail.stayRound(buildId), true);
  f.waits.delete(reviewId);

  f.runningCommands.add(reviewId);
  assert.equal(f.mail.stayRound(buildId), true);
  f.runningCommands.delete(reviewId);

  assert.equal(f.mail.stayRound(buildId), false);
});

test('stays when current round sent a letter to a live member that has not replied yet', async t => {
  const f = await setup(t);
  const buildId = randomUUID();
  const reviewId = randomUUID();
  await f.guard.apply('wi1', { kind: 'step.started', step: 'build', session: buildId });
  await f.guard.setWoken('wi1', 'review', { session: reviewId, live: true });
  f.setHost(buildId, { running: false });
  f.setHost(reviewId, { running: false, backgroundRunning: false });

  const first = await f.sendStep('build', 'review', 'review unit A');
  const second = await f.sendStep('build', 'review', 'review unit B');
  assert.equal(first.state, 'delivered');
  assert.equal(second.state, 'delivered');
  assert.equal(f.mail.stayRound(buildId), true);

  const firstReply = await f.replyStep('review', first.id, 'unit A ok');
  assert.equal(firstReply.state, 'delivered');
  assert.equal(f.mail.stayRound(buildId), true);

  const secondReply = await f.replyStep('review', second.id, 'unit B ok');
  assert.equal(secondReply.state, 'delivered');
  assert.equal(f.mail.stayRound(buildId), false);
});

test('does not wait for unreplied mail once the recipient has exited or lost its host', async t => {
  const f = await setup(t);
  const buildId = randomUUID();
  const reviewId = randomUUID();
  await f.guard.apply('wi1', { kind: 'step.started', step: 'build', session: buildId });
  await f.guard.setWoken('wi1', 'review', { session: reviewId, live: true });
  f.setHost(buildId, { running: false });
  f.setHost(reviewId, { running: false, backgroundRunning: false });

  await f.sendStep('build', 'review', 'review unit A');
  assert.equal(f.mail.stayRound(buildId), true);

  await f.guard.setWoken('wi1', 'review', { session: reviewId, live: false });
  assert.equal(f.mail.stayRound(buildId), false);

  await f.guard.setWoken('wi1', 'review', { session: reviewId, live: true });
  f.hosts.delete(reviewId);
  assert.equal(f.mail.stayRound(buildId), false);

  f.waits.set(reviewId, ['subagent']);
  assert.equal(f.mail.stayRound(buildId), false);
  f.waits.delete(reviewId);

  f.runningCommands.add(reviewId);
  assert.equal(f.mail.stayRound(buildId), false);
  f.runningCommands.delete(reviewId);
});

test('ignores unreplied letters sent in an earlier round', async t => {
  const f = await setup(t);
  const round1 = randomUUID();
  const reviewId = randomUUID();
  await f.guard.apply('wi1', { kind: 'step.started', step: 'build', session: round1 });
  await f.guard.setWoken('wi1', 'review', { session: reviewId, live: true });
  f.setHost(round1, { running: false });
  f.setHost(reviewId, { running: false, backgroundRunning: false });

  await f.sendStep('build', 'review', 'stale review request');
  assert.equal(f.mail.stayRound(round1), true);

  await f.guard.apply('wi1', { kind: 'step.ended', session: round1, cause: 'stopped' });
  await f.guard.apply('wi1', { kind: 'step.started', step: 'build', session: round1 });
  assert.equal(f.guard.get('wi1').round, 2);
  assert.equal(f.mail.stayRound(round1), false);
});

test('stays when a formal step or woken member itself runs a step command or waits on a child', async t => {
  const f = await setup(t);
  const buildId = randomUUID();
  const reviewId = randomUUID();
  await f.guard.apply('wi1', { kind: 'step.started', step: 'build', session: buildId });
  await f.guard.setWoken('wi1', 'review', { session: reviewId, live: true });
  f.setHost(buildId, { running: false });
  f.setHost(reviewId, { running: false });

  assert.equal(f.mail.stayRound(buildId), false);
  f.runningCommands.add(buildId);
  assert.equal(f.mail.stayRound(buildId), true);
  f.runningCommands.delete(buildId);
  assert.equal(f.mail.stayRound(buildId), false);

  assert.equal(f.mail.stayRound(reviewId), false);
  f.runningCommands.add(reviewId);
  assert.equal(f.mail.stayRound(reviewId), true);
  f.runningCommands.delete(reviewId);

  f.waits.set(reviewId, ['helper']);
  assert.equal(f.mail.stayRound(reviewId), true);
  f.waits.delete(reviewId);
  assert.equal(f.mail.stayRound(reviewId), false);
});
