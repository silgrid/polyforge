// ask.go's tests (polyforge#286 dev.29 D2d; Go: internal/polyforge/driver/ask_test.go): the awaiting-owner mark
// releases the slot before its event, the plan pass's park re-announces a restart's open ask once, the park's wait
// re-reads the record and ends when the ask closes, the state moves on, the driver fails or the signal aborts, and
// an ask of another dispatch parks nothing. The whole-Run scenarios (TestAskParksTheDispatch…, the restart's
// no-dispatch check, TestStaleAskParksNothing's run) wait for D2c's loop; their interaction halves are here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capsule } from '@polyforge/pf-core';
import type { driver } from '../../src/seams/index.ts';
import { newDriverCore } from '../../src/driver/state/index.ts';
import {
  DefaultAskPoll,
  EvAwaitingOwner,
  AwaitingOwnerEnd,
  announceParkedAsk,
  askPollMs,
  askWarmWindowMs,
  awaitParkedAsk,
  markAwaitingOwner,
  openAsk,
  parkedAsk,
  refreshParkedAsk,
} from '../../src/driver/interact/index.ts';
import { Link } from '../../src/supervise/index.ts';
import { OwnerWaits, askEnv, autoAnswerCardTwoRows, asks, needs, noSpawner, readExec, seedAutoAnswerCapsule, spec, tempDir, testLane } from './helpers.ts';

test('TestAwaitingOwnerReleasesTheSlotBeforeTheEvent', { timeout: 20_000, skip: needs('D2c') }, async (t) => {
  const dir = await tempDir(t);
  const ow = new OwnerWaits();
  const released: boolean[] = [];
  const log: driver.EventLogger = {
    append: async (_wi, kind) => {
      if (kind === EvAwaitingOwner) released.push(ow.last() === true);
    },
  };
  const d = newDriverCore({
    wi: { id: 'wi_run', capsuleDir: dir, bundleName: 'b' },
    workflow: testLane(4, spec('fix'), spec('review')),
    exec: { steps: {} },
    execPath: '',
    cfg: { spawner: noSpawner, log, link: new Link('wi_run'), ownerWait: ow.set },
  });
  await markAwaitingOwner(d, 'fix', 1, { at: '2026-11-11T00:00:00.000000001Z', step: 'fix', spawn: 1, kind: capsule.AskKindAsk, text: 'which way?' });
  await announceParkedAsk(d, { at: '2026-11-11T00:00:01.000000001Z', step: 'fix', spawn: 1, kind: capsule.AskKindAsk, text: 'still which way?' });
  assert.equal(released.length, 2, "the mark's and the re-announcement's awaiting_owner events");
  assert.deepEqual(released, [true, true], `an awaiting_owner event was written while the slot was still held (${ow.calls.join(',')})`);
});

test('markAwaitingOwner: T0 line, the parked ask, StepOwnerWait and the event with the question verbatim', { timeout: 20_000, skip: needs('D2c') }, async (t) => {
  const dir = await tempDir(t);
  const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, '2026-11-23T00:00:00Z', false);
  const { d, log, link, ow } = await askEnv(t, dir, 150);
  await markAwaitingOwner(d, 'fix', 1, ask);
  assert.equal(d.parked?.at, ask.at);
  assert.equal(d.inputEventFor, ask.at);
  assert.deepEqual(ow.calls, [true]);
  const facts = link.facts.drain();
  assert.deepEqual(facts, [{ kind: 'step_owner_wait', step: 'fix', spawnN: 1, waiting: true, askAt: ask.at }]);
  assert.deepEqual(log.of(EvAwaitingOwner)[0]!.body, { step: 'fix', spawn_n: 1, ask_at: ask.at, question_id: ask.at, question: ask.text });
  assert.equal((await asks(dir)).filter((l) => l.kind === capsule.AskKindAwaiting).length, 1, 'the T0 line');
});

test('the plan pass parks on a restart\'s open ask: re-announced once with resumed, the slot released, StepWaitingHuman once', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, '2026-11-23T00:00:00Z', true);
  const { d, log, link, ow, execPath } = await askEnv(t, dir, 3_600_000);
  const before = await readExec(execPath);
  await refreshParkedAsk(d);
  assert.equal(d.parked?.at, ask.at, 'the refresh read the open ask');
  const cur = await parkedAsk(d);
  assert.ok(cur !== null);
  await announceParkedAsk(d, cur);
  await announceParkedAsk(d, cur);
  const ev = log.of(EvAwaitingOwner);
  assert.equal(ev.length, 1, 'once per life');
  assert.deepEqual(ev[0]!.body, { step: 'fix', spawn_n: 1, ask_at: ask.at, question_id: ask.at, question: ask.text, resumed: true });
  assert.equal(ow.last(), true, 'the slot is released after the restart');
  assert.deepEqual(
    link.facts.drain().map((f) => f.kind),
    ['step_waiting_human'],
  );
  assert.deepEqual(await readExec(execPath), before, 'the park archived or moved nothing');
});

test('awaitParkedAsk ends when the reply closes the ask, the driver fails, or the signal aborts', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, '2026-11-23T00:00:00Z', false);
  const { d } = await askEnv(t, dir, 150);
  // the signal
  const ac = new AbortController();
  const aborted = awaitParkedAsk(d, ac.signal, ask);
  setTimeout(() => ac.abort(new Error('ctx done')), 20);
  await assert.rejects(aborted, /ctx done/);
  // the driver failed
  d.failed = new Error('x');
  await awaitParkedAsk(d, AbortSignal.timeout(5000), ask);
  d.failed = null;
  // the reply (another process appends it; no wake announces it — the poll re-reads)
  const waiting = awaitParkedAsk(d, AbortSignal.timeout(5000), ask);
  await new Promise((r) => setTimeout(r, 20));
  await capsule.appendAsk(dir, { at: '2026-11-23T00:01:00Z', step: 'fix', spawn: 1, kind: capsule.AskKindReply, ask_at: ask.at, text: 'A', by: 'alice' });
  await waiting;
  assert.equal(d.parked, null, 'the plan re-reads: nothing parked');
});

test('awaitParkedAsk ends when the state moved on (a wake re-plans at once)', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, '2026-11-23T00:00:00Z', false);
  const { d } = await askEnv(t, dir, 150, { askPollMs: 60_000 });
  const waiting = awaitParkedAsk(d, AbortSignal.timeout(5000), ask);
  await new Promise((r) => setTimeout(r, 20));
  d.exec.steps = { ...d.exec.steps, fix: { status: 'done' } }; // a transition moved the step on
  d.wake.notify();
  await waiting;
});

test('an ask of another dispatch or another step is no open ask of the current one (TestStaleAskParksNothing)', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  await seedAutoAnswerCapsule(dir, 'fix', 2, '2026-11-23T00:00:00Z', false); // execution: fix under dispatch 2
  await capsule.appendAsk(dir, { at: '2026-11-23T00:00:05Z', step: 'fix', spawn: 7, kind: capsule.AskKindAsk, text: 'stale spawn' });
  await capsule.appendAsk(dir, { at: '2026-11-23T00:00:06Z', step: 'review', spawn: 2, kind: capsule.AskKindAsk, text: 'stale step' });
  const { d } = await askEnv(t, dir, 150);
  assert.equal((await openAsk(d, 'fix', 7))?.text, 'stale spawn');
  assert.equal((await openAsk(d, 'fix', 2))?.text, autoAnswerCardTwoRows, "the current dispatch's own ask");
  d.exec.steps = { fix: { status: capsule.StepInProgress, dispatch: 3 } };
  assert.equal(await parkedAsk(d), null, 'an ask of another dispatch parks nothing');
  d.exec.workflow_status = 'blocked';
  d.exec.steps = { fix: { status: capsule.StepInProgress, dispatch: 7 } };
  assert.equal(await parkedAsk(d), null, 'a blocked workflow has no current dispatch');
});

test('the ask poll and the warm window', { timeout: 10_000 }, async (t) => {
  const dir = await tempDir(t);
  const { d } = await askEnv(t, dir, 150);
  assert.equal(askPollMs(d), 5);
  d.cfg.askPollMs = 0;
  assert.equal(askPollMs(d), DefaultAskPoll);
  assert.equal(DefaultAskPoll, 1000);
  assert.equal(askWarmWindowMs(d), 150);
  d.cfg.limits = {};
  assert.equal(askWarmWindowMs(d), 15 * 60_000, 'supervise.DefaultAskWarmWindow');
  const end = new AwaitingOwnerEnd({ at: 'A', step: 'fix', spawn: 3 }, new Date(0));
  assert.equal(end.message, 'driver: step fix spawn 3 awaits the owner (ask A)');
  assert.ok(end instanceof Error);
});
