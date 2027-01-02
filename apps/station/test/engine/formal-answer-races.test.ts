import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Guard, Slots, ownerAnswers, ownerReply, runTools } from '@polyforge/execution';
import type { Adapter } from '@polyforge/session/host';
import { owner, stationServices } from '../../src/services.ts';
import { wiredServices } from './wired.ts';

const scope = { hub: 'demo', project: 'demo' };
const lane = {
  project: 'demo',
  header: { lane: 'fixture', steps: [{ id: 'fix', run: 'session' }, { id: 'review', run: 'session' }] },
};

function quietAdapter(): Adapter {
  return {
    available: async () => true,
    async start() {
      return { async prompt() {}, async deliver() {}, async abort() {}, close() {} };
    },
  };
}

async function stepFixture(t: TestContext, prefix: string) {
  const state = await mkdtemp(join(tmpdir(), prefix));
  const root = join(state, 'cell');
  const adapter = quietAdapter();
  const station = wiredServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const notifies: string[] = [];
  const guard: Guard = new Guard({
    root,
    hub: 'demo',
    bus: station.bus,
    slots: station.slots,
    stepTimeoutMs: 60_000,
    stop: async (_, id, cause) => tools.close(id, cause),
    pendingwrites: { enqueue: async () => {} },
  });
  const tools = runTools({ root, hub: 'demo', guard, sessions: station.sessions, mailbox: station.mailbox });
  const cell = {
    root,
    guard,
    tools,
    projects: { rowFor: () => undefined },
    projectOf: () => 'demo',
    turnLimits: () => ({}),
    ownerAnswerRecorded: (wi: string) => { notifies.push(wi); },
  };
  station.bindExecutionCell('demo', cell);
  station.hubs.set('demo', cell as never);
  t.after(async () => {
    await guard.close();
    await rm(state, { recursive: true, force: true });
  });
  return { state, root, station, guard, tools, notifies };
}

test('ownerReply rejects with CORE-409 without reading or persisting when unbound mid-flight, then succeeds after rebind', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-unbind-reply-'));
  const adapter = quietAdapter();
  const station = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const guard = new Guard({
    root: state,
    hub: 'demo',
    bus: station.bus,
    slots: new Slots({ job: 2, task: 2, heavy: 1 }),
    stepTimeoutMs: 0,
    stop: async () => {},
    pendingwrites: { enqueue: async () => {} },
  });
  t.after(async () => {
    await guard.close();
    await rm(state, { recursive: true, force: true });
  });
  let notifies = 0;
  const resumed: string[] = [];
  const connection = {
    root: state,
    guard,
    projectOf: () => 'demo',
    projects: { rowFor: () => undefined },
    tools: { resume: async (wi: string) => { resumed.push(wi); } },
    activityRows: () => [{ wi: 'wi_1' }],
    ownerAnswerRecorded: () => { notifies++; },
  };
  station.bindExecutionCell('demo', connection);
  station.hubs.set('demo', connection as never);
  await guard.open('wi_1', lane, {});
  await guard.apply('wi_1', { kind: 'decision', action: 'park', why: 'question' }, guard.get('wi_1'));
  const butler = station.mailbox.for({ kind: 'butler' }, scope);
  await butler.send('butler:demo/demo', 'owner', { text: 'which way?', ref: { wi: 'wi_1' } });
  const [question] = await station.mailbox.for({ kind: 'user' }, scope).inbox('owner', { unread: true });
  assert.ok(question);

  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const realFor = station.mailbox.for.bind(station.mailbox);
  const racingServices = {
    ...station,
    mailbox: {
      ...station.mailbox,
      for(principal: Parameters<typeof realFor>[0], project: Parameters<typeof realFor>[1]) {
        const box = realFor(principal, project);
        return {
          ...box,
          async inbox(...args: Parameters<typeof box.inbox>) {
            const rows = await box.inbox(...args);
            reached.resolve();
            await release.promise;
            return rows;
          },
        };
      },
    },
  };

  const pending = ownerReply(racingServices as never, scope, question.id, 'GO_LEFT');
  await reached.promise;
  station.unbindExecutionCell('demo');
  station.hubs.delete('demo');
  release.resolve();

  await assert.rejects(pending, { code: 'CORE-409' });
  assert.deepEqual(ownerAnswers(state, 'wi_1'), []);
  assert.equal(notifies, 0);
  assert.deepEqual(resumed, []);
  assert.equal((await station.mailbox.message(scope, question.id))?.read, false);
  assert.equal(await station.mailbox.message(scope, `reply:${question.id}`), undefined);

  station.bindExecutionCell('demo', connection);
  station.hubs.set('demo', connection as never);
  await ownerReply(station, scope, question.id, 'GO_LEFT');

  const recorded = ownerAnswers(state, 'wi_1');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.id, `reply:${question.id}`);
  assert.equal(recorded[0]?.text, 'GO_LEFT');
  assert.equal(notifies, 1);
  assert.equal((await station.mailbox.message(scope, question.id))?.read, true);
  assert.equal((await station.mailbox.message(scope, `reply:${question.id}`))?.status, 'delivered');
  assert.deepEqual(resumed, ['wi_1']);
});

test('a formal answer after a non-restart step exit persists immediately and notifies execution without a failure notice', async t => {
  const { state, root, station, guard, tools, notifies } = await stepFixture(t, 'station-exit-formal-');
  const session = station.sessions.store.stage('pi', state, undefined, undefined, 'step').publish();
  t.after(() => { station.sessions.stop(owner, { id: session.id }); });

  await guard.open('wi_exit', lane, {});
  await guard.apply('wi_exit', { kind: 'step.started', step: 'fix', session: session.id });
  await station.sessions.resume(owner, { id: session.id, profile: { kind: 'step', env: {} } });
  const staleRun = guard.get('wi_exit');

  await tools.ended(session.id, 'exit_other');
  const answer = await station.mailbox.answer(scope, staleRun, 'AFTER_EXIT', 'usr_root');

  assert.equal(answer.disposition, 'failed');
  assert.equal(answer.delivered, false);
  assert.equal((await station.mailbox.message(scope, answer.id))?.status, 'failed');
  const recorded = ownerAnswers(root, 'wi_exit');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.id, answer.id);
  assert.equal(recorded[0]?.text, 'AFTER_EXIT');
  assert.equal(recorded[0]?.reason, 'dispatch-ended');
  assert.deepEqual(notifies, ['wi_exit']);
  assert.equal((await station.mailbox.local({ kind: 'user' }).inbox()).some(row => row.notice === true), false);
});

test('station_restart defers a formal answer until the chain ends, and ordinary mail to an inactive step stays pending', async t => {
  const { state, root, station, guard, tools, notifies } = await stepFixture(t, 'station-restart-ordinary-');
  const restartSession = station.sessions.store.stage('pi', state, undefined, undefined, 'step').publish();
  const exitedSession = station.sessions.store.stage('pi', state, undefined, undefined, 'step').publish();
  t.after(() => {
    station.sessions.stop(owner, { id: restartSession.id });
    station.sessions.stop(owner, { id: exitedSession.id });
  });

  await guard.open('wi_rst', lane, {});
  await guard.apply('wi_rst', { kind: 'step.started', step: 'fix', session: restartSession.id });
  await station.sessions.resume(owner, { id: restartSession.id, profile: { kind: 'step', env: {} } });
  const beforeRestart = guard.get('wi_rst');
  await tools.ended(restartSession.id, 'station_restart');

  const deferred = await station.mailbox.answer(scope, beforeRestart, 'WAIT_RESTART', 'usr_root');
  assert.equal(deferred.disposition, 'resume');
  assert.equal(deferred.delivered, false);
  assert.equal((await station.mailbox.message(scope, deferred.id))?.status, 'pending');
  assert.deepEqual(ownerAnswers(root, 'wi_rst'), []);
  assert.deepEqual(notifies, []);

  await guard.apply('wi_rst', { kind: 'decision', action: 'next', target: 'review', why: 'move on' }, guard.get('wi_rst'));
  const recorded = ownerAnswers(root, 'wi_rst');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.id, deferred.id);
  assert.equal(recorded[0]?.text, 'WAIT_RESTART');
  assert.equal(recorded[0]?.reason, 'dispatch-ended');
  assert.equal((await station.mailbox.message(scope, deferred.id))?.status, 'failed');
  assert.deepEqual(notifies, ['wi_rst']);

  await guard.open('wi_ord', lane, {});
  await guard.apply('wi_ord', { kind: 'step.started', step: 'fix', session: exitedSession.id });
  await station.sessions.resume(owner, { id: exitedSession.id, profile: { kind: 'step', env: {} } });
  await tools.ended(exitedSession.id, 'exit_other');

  const fixed = guard.members('wi_ord').agents.fix;
  assert.ok(fixed);
  const ordinary = await station.mailbox.local({ kind: 'user' }).send({
    to: `session:${fixed}`,
    text: 'hello inactive step',
  });
  assert.equal(ordinary.state, 'pending');
  assert.equal((await station.mailbox.local({ kind: 'user' }).status(ordinary.id)).state, 'pending');
  assert.deepEqual(ownerAnswers(root, 'wi_ord'), []);
});
