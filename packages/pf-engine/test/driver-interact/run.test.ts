// The interaction lane's whole-Run Go tests (polyforge#286 dev.29 D2d): a driver built by D2c's newDriver, run by
// its loop over the fake spawner (runkit.ts), checking what the interaction functions make of it. Gated on D2c's
// implementation (still a frozen stub on the integration branch when written; checked locally against its branch).
// Go: wake_test.go (TestWakeOfCompositionFailure, TestWakeOfBlockedStepResumesWithTheMessageAlone,
// TestAskParkMessageResumeSurvivesRestart), autoanswer_review_test.go (TestAutoAnswerReplayRunsAtDriverStart).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { capsule } from '@polyforge/pf-core';
import { marshal } from '@polyforge/pf-core/contract';
import type { driver } from '../../src/seams/index.ts';
import { append } from '../../src/stepcall/index.ts';
import { claimRepos, newDriver, resumeCurrent, run } from '../../src/driver/loop/index.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { StatusBlocked, Workflow, type DriverCore, type StepSpec } from '../../src/driver/state/index.ts';
import {
  EvAutoAnswered,
  EvAwaitingOwner,
  WakeCannotStart,
  autoAnswerReplyText,
  EvDelivered,
  EvOwnerMessage,
  OwnerMessageError,
  confirmedTurn,
  dispositionPrompt,
  dispositionResume,
  newRelayRequest,
  ownerMessage,
  wakeOf,
} from '../../src/driver/interact/index.ts';
import { confirmedUser } from '../../src/driver/prompt/index.ts';
import { DispositionQueued, DispositionStarted } from '../../src/spawn/index.ts';
import { Link } from '../../src/supervise/index.ts';
import { workflow } from '@polyforge/pf-core';
import { EventLog, FixedClock, OwnerWaits, asks, gateSpec, autoReplies, needs, readExec, rfc, seedAutoAnswerCapsule, spec, tempDir, testLane, waitUntil } from './helpers.ts';
import { FakeSpawner, done, gateFAIL, piUserMessage, type FakeEntry } from './runkit.ts';

const execFileP = promisify(execFile);

const gate = needs('D2c');

async function writeExecFixture(dir: string, ex: capsule.Execution): Promise<void> {
  const p = join(dir, capsule.ExecutionJSON);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, marshal(capsule.Execution, ex));
}

async function journal(dir: string, step: string, n: number): Promise<void> {
  const p = join(dir, 'runtime-state', capsule.SpawnJournalFile);
  await mkdir(dirname(p), { recursive: true });
  await appendFile(p, marshal(capsule.SpawnJournalEntry, { step_id: step, spawn_n: n, harness: 'pi', transcript: join(dir, 'session', 's.jsonl') }) + '\n');
}

function blockedExec(reason: string): capsule.Execution {
  return {
    capsule_id: 'cap_wi_run',
    work_item_id: 'wi_run',
    workflow_status: StatusBlocked,
    current_step: 's',
    blocked_reason: reason,
    version: 3,
    steps: { s: { status: capsule.StepInProgress, round: 1, step_started_at: '2026-11-11T10:00:00Z' } },
  };
}

/** Go: reclaimDriver — a driver re-claiming the capsule at dir with one `done` dispatch scripted. */
async function reclaimDriver(dir: string, spawnN: number): Promise<{ d: DriverCore; sp: FakeSpawner }> {
  const sp = new FakeSpawner([done()]);
  const d = await newDriver({
    wi: { id: 'wi_run', capsuleDir: dir, bundleName: 'b' },
    execPath: join(dir, capsule.ExecutionJSON),
    workflow: testLane(4, spec('s')),
    spawner: sp,
    log: new EventLog().logger,
    spawnN,
    sleep: async () => {},
  });
  return { d, sp };
}

test('TestWakeOfBlockedStepResumesWithTheMessageAlone', { timeout: 30_000, skip: gate }, async (t) => {
  for (const [name, later, wantShort] of [
    ['the blocked hand-off is the newest conversation', false, true],
    ['a later dispatch ran after it', true, false],
  ] as const) {
    await t.test(name, async (t) => {
      const dir = await tempDir(t);
      await writeExecFixture(dir, blockedExec('step s handed off blocked'));
      await journal(dir, 's', 2);
      await append(dir, { kind: 'result', step: 's', round: 1, spawn: 2, verb: 'handoff', outcome: 'ok', handoff: { status: 'blocked' } });
      let n = 2;
      if (later) {
        await journal(dir, 's', 3);
        n = 3;
      }
      await capsule.appendAsk(dir, { at: '2026-11-11T11:00:00Z', step: 's', spawn: n, kind: capsule.AskKindMessage, text: 'the token is in vault, go on', by: 'alice' });
      const { d, sp } = await reclaimDriver(dir, n);
      await resumeCurrent(d);
      await run(d, AbortSignal.timeout(20_000));
      const got = sp.spawnAt(0);
      assert.equal(got.resume, true, 'the woken dispatch resumes');
      assert.equal(got.messageResume ?? false, wantShort, 'the message alone');
      assert.deepEqual(
        (got.ownerMessages ?? []).map((m) => m.text),
        ['the token is in vault, go on'],
      );
    });
  }
});

test('TestAskParkMessageResumeSurvivesRestart', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  const ex = blockedExec('');
  ex.workflow_status = 'running';
  ex.steps!.s!.dispatch = 2;
  await writeExecFixture(dir, ex);
  await journal(dir, 's', 2);
  await capsule.appendAsk(dir, { at: '2026-11-11T10:05:00Z', step: 's', spawn: 2, kind: capsule.AskKindAsk, text: 'which region?' });
  await capsule.appendAsk(dir, { at: '2026-11-11T10:30:00Z', step: 's', spawn: 2, kind: capsule.AskKindReply, ask_at: '2026-11-11T10:05:00Z', text: 'tokyo', by: 'alice' });
  const { d, sp } = await reclaimDriver(dir, 2);
  await run(d, AbortSignal.timeout(20_000));
  const got = sp.spawnAt(0);
  assert.equal(got.resume, true);
  assert.equal(got.messageResume, true, 'a resume with the reply alone');
  assert.deepEqual(
    (got.ownerMessages ?? []).map((m) => m.text),
    ['tokyo'],
  );
});

test('TestWakeOfCompositionFailure', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  const d = await newDriver({
    wi: { id: 'wi_sup', capsuleDir: dir, bundleName: 'b' },
    execPath: join(dir, capsule.ExecutionJSON),
    workflow: testLane(4, spec('s')),
    spawner: new FakeSpawner([]),
    log: new EventLog().logger,
    compose: () => Promise.reject(new Error('DAEMON-414: broken yaml')),
    sleep: async () => {},
  });
  await run(d, AbortSignal.timeout(20_000));
  const x = await readExec(join(dir, capsule.ExecutionJSON));
  assert.equal(x.workflow_status, StatusBlocked, 'blocked by the composition');
  const w = await wakeOf(dir, x);
  assert.equal(w.kind, WakeCannotStart, `wakeOf(${x.blocked_reason}) = ${JSON.stringify(w)}`);
});

test('TestAutoAnswerReplayRunsAtDriverStart', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  const base = '2026-11-23T00:00:00Z';
  const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, base, true);
  await capsule.appendAsk(dir, {
    at: rfc(Date.parse(base) + 31 * 60_000),
    step: 'fix',
    spawn: 1,
    kind: capsule.AskKindReply,
    ask_at: ask.at,
    by: capsule.AutoAnswerBy,
    text: autoAnswerReplyText(['A：JSON'], 31 * 60_000),
  });
  const log = new EventLog();
  const cfg: driver.Config = {
    wi: { id: 'wi_run', capsuleDir: dir, bundleName: 'b' },
    execPath: join(dir, capsule.ExecutionJSON),
    workflow: testLane(4, spec('fix'), spec('review')),
    spawner: new FakeSpawner([{ hold: true }]),
    log: log.logger,
    limits: { askWarmWindowMs: 150 },
    askPollMs: 5,
  };
  const d = await newDriver(cfg);
  const ac = new AbortController();
  const running = run(d, ac.signal).catch(() => undefined);
  await waitUntil('the replayed auto_answered event at Run start', () => log.count(EvAutoAnswered) === 1);
  ac.abort();
  await running;
  assert.equal(autoReplies(await asks(dir), ask.at!).length, 1, 'the replay appended no reply');
});

// ---------------------------------------------------------------------------
// ask_test.go, ask_resources_test.go

/** Go: askEnv over newDriver — wi_run, lane [fix, review], a link, the warm window, a 5 ms ask poll. */
async function runAskEnv(dir: string, sp: FakeSpawner, warmMs: number, extra: Partial<driver.Config> = {}) {
  const log = new EventLog();
  const ow = new OwnerWaits();
  const link = new Link('wi_run');
  const d = await newDriver({
    wi: { id: 'wi_run', capsuleDir: dir, bundleName: 'b' },
    execPath: join(dir, capsule.ExecutionJSON),
    workflow: testLane(4, spec('fix'), spec('review')),
    spawner: sp,
    log: log.logger,
    link,
    limits: { askWarmWindowMs: warmMs },
    askPollMs: 5,
    ownerWait: ow.set,
    ...extra,
  });
  return { d, log, ow, link };
}

/** Go: writeAsk — the agent's `pf ask` line, stamped now. */
async function writeAsk(dir: string, step: string, spawn: number, text: string): Promise<capsule.AskLine> {
  const l: capsule.AskLine = { at: rfc(Date.now()), step, spawn, kind: capsule.AskKindAsk, text };
  await capsule.appendAsk(dir, l);
  return l;
}

test('TestAskParksTheDispatchAwaitingOwnerThroughTheWarmWindow', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  const sp = new FakeSpawner([{ hold: true }, done(), done()]);
  const { d, log, ow, link } = await runAskEnv(dir, sp, 150);
  const ac = new AbortController();
  let returned: unknown = 'running';
  const running = run(d, ac.signal).then(
    () => (returned = null),
    (e: unknown) => (returned = e),
  );
  await waitUntil('the dispatch to start', () => sp.spawns.length === 1);
  const execPath = join(dir, capsule.ExecutionJSON);
  const n = Number((await readExec(execPath)).steps?.fix?.dispatch);
  assert.equal(n, 1, 'dispatch ordinal');
  link.facts.drain();
  const ask = await writeAsk(dir, 'fix', n, 'lean or compatible?');
  await waitUntil('the awaiting_owner event', () => log.count(EvAwaitingOwner) === 1);
  assert.deepEqual(log.of(EvAwaitingOwner)[0]!.body, { step: 'fix', spawn_n: n, ask_at: ask.at, question_id: ask.at, question: 'lean or compatible?' });
  assert.equal(ow.last(), true, 'the slot is released');
  let sawWait = false;
  await waitUntil('the step_owner_wait fact', () => (sawWait ||= link.facts.drain().some((f) => f.kind === 'step_owner_wait')));
  await waitUntil('the process to be ended', () => sp.runs[0]!.terminated());
  await new Promise((r) => setTimeout(r, 60));
  const x = await readExec(execPath);
  const st = x.steps?.fix;
  assert.deepEqual([st?.status, Number(st?.dispatch), (st?.attempts ?? []).length, st?.supervision?.failure_count ?? 0], ['in_progress', n, 0, 0], 'the step did not move');
  assert.equal(x.workflow_status, 'running');
  assert.deepEqual([log.count('step_failed'), log.count('step_dead'), log.count('step_started')], [0, 0, 1]);
  assert.equal(sp.spawns.length, 1, 're-dispatched');
  assert.equal(log.count(EvAwaitingOwner), 1, 'announced once in one life');
  assert.equal(returned, 'running', 'Run returned while awaiting the owner');
  ac.abort();
  await running;
  assert.ok(returned !== null, 'a cancelled park returns the cancellation');
  assert.equal(capsule.openAsk(await asks(dir), 'fix', n)?.at, ask.at, 'the ask stays open');
});

test('TestAskReleasesTheDeclaredResourcesUntilTheReply', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  const sp = new FakeSpawner([{ hold: true }, { hold: true, res: { handoff: { status: 'done' } } }, done()]);
  const atEnter: number[] = [];
  let held = 0;
  const adm: driver.VerifyAdmission = {
    enter: () => {
      atEnter.push(sp.spawns.length);
      held++;
      let once = false;
      return {
        ready: () => Promise.resolve(),
        state: () => [0, ''],
        release: () => {
          if (!once) held--;
          once = true;
        },
      };
    },
  };
  const { d, log } = await runAskEnv(dir, sp, 3_600_000, { admission: adm });
  d.workflow.step('fix')!.resources = new workflow.Resources('heavy');
  const ac = new AbortController();
  const running = run(d, ac.signal).catch(() => undefined);
  await waitUntil('the dispatch to start', () => sp.spawns.length === 1);
  assert.deepEqual([atEnter, held], [[0], 1], 'the heavy slot is taken before the dispatch');
  await writeAsk(dir, 'fix', 1, 'lean or compatible?');
  await waitUntil('SYMPTOM: the idle process of a dispatch holding resources ends at its ask', () => sp.runs[0]!.terminated());
  await waitUntil('the slot to be given back while the owner is asked', () => held === 0);
  assert.equal(sp.spawns.length, 1, 're-dispatched before any reply');
  const ack = await ownerMessage(d, AbortSignal.timeout(10_000), 'lean', 'usr_root');
  assert.deepEqual([ack.kind, ack.disposition], [capsule.AskKindReply, dispositionResume], 'recorded and carried by the resume');
  await waitUntil('the resume dispatch', () => sp.spawns.length === 2);
  assert.deepEqual([atEnter, held], [[0, 1], 1], 'the slot is taken again before the resume that delivers the reply');
  const sp2 = sp.spawnAt(1);
  assert.equal(sp2.resume, true);
  assert.deepEqual(
    (sp2.ownerMessages ?? []).map((m) => m.at),
    [ack.at],
    'the resume carries the reply',
  );
  sp.runs[1]!.release();
  await waitUntil('the step to complete', () => log.of('step_done').some((e) => e.body.step === 'fix'));
  await waitUntil('the slot to be free after the dispatch', () => held === 0);
  ac.abort();
  await running;
});

test('TestAskRestartReconciliationParksWithoutDispatch', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  const sp = new FakeSpawner([{ hold: true }]);
  const first = await runAskEnv(dir, sp, 3_600_000);
  const ac = new AbortController();
  const running = run(first.d, ac.signal).catch(() => undefined);
  await waitUntil('the dispatch to start', () => sp.spawns.length === 1);
  const ask = await writeAsk(dir, 'fix', 1, 'which one?');
  await waitUntil('the awaiting_owner event', () => first.log.count(EvAwaitingOwner) === 1);
  ac.abort(); // the station goes down with the process alive
  await running;

  const sp2 = new FakeSpawner([done(), done()]);
  const second = await runAskEnv(dir, sp2, 3_600_000, { interrupted: { detail: 'daemon_restart' } });
  const ac2 = new AbortController();
  let returned: unknown = 'running';
  const running2 = run(second.d, ac2.signal).then(
    () => (returned = null),
    (e: unknown) => (returned = e),
  );
  await waitUntil('the re-announced awaiting_owner', () => second.log.count(EvAwaitingOwner) === 1);
  const ev = second.log.of(EvAwaitingOwner)[0]!.body;
  assert.deepEqual([ev.resumed, ev.ask_at, ev.question], [true, ask.at, 'which one?']);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(sp2.dispatched(), [], 'the restart re-dispatched');
  const st = (await readExec(join(dir, capsule.ExecutionJSON))).steps?.fix;
  assert.deepEqual(
    [st?.status, Number(st?.dispatch), (st?.attempts ?? []).length, Number(st?.budget_consumed?.wall_ms ?? 0)],
    ['in_progress', 1, 0, 0],
    'the restart archived or moved the step',
  );
  assert.equal(second.ow.last(), true, 'the slot is released after the restart');
  let seen = false;
  await waitUntil('the waiting-human fact', () => (seen ||= second.link.facts.drain().some((f) => f.kind === 'step_waiting_human')));
  assert.equal(returned, 'running', 'Run returned while parked');
  ac2.abort();
  await running2;
});

test('TestStaleAskParksNothing', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  await writeAsk(dir, 'fix', 7, 'stale spawn');
  await writeAsk(dir, 'review', 1, 'stale step');
  const sp = new FakeSpawner([done(), done()]);
  const { d, log, ow } = await runAskEnv(dir, sp, 3_600_000);
  await run(d, AbortSignal.timeout(20_000));
  assert.equal(log.count(EvAwaitingOwner), 0, 'a stale ask parked the step');
  assert.equal(sp.spawns.length, 2);
  assert.ok(!ow.calls.includes(true), `the slot was released for a stale ask: ${ow.calls.join(',')}`);
});

// ---------------------------------------------------------------------------
// relay_test.go

const relayCompleted = (): FakeEntry['res'] => ({ handoff: { status: 'done' } });
const stepDone = (log: EventLog, step: string): boolean => log.of('step_done').some((e) => e.body.step === step);

test('TestRelayDeliversReplyIntoTheLiveProcess', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  const sp = new FakeSpawner([{ hold: true, res: relayCompleted() }, done()]);
  const { d, log, ow, link } = await runAskEnv(dir, sp, 10_000);
  const ac = new AbortController();
  const running = run(d, ac.signal).catch(() => undefined);
  await waitUntil('the dispatch to start', () => sp.spawns.length === 1);
  const ask = await writeAsk(dir, 'fix', 1, 'lean or compatible?');
  await waitUntil('the awaiting_owner event', () => log.count(EvAwaitingOwner) === 1);
  assert.equal(ow.last(), true, 'the slot is released');
  link.facts.drain();

  const ack = await ownerMessage(d, AbortSignal.timeout(10_000), '/lean, keep the tests', 'usr_root');
  assert.deepEqual(
    [ack.kind, ack.ask_at, ack.step, ack.spawn_n, ack.delivered, ack.disposition],
    [capsule.AskKindReply, ask.at, 'fix', 1, true, DispositionStarted],
  );
  const lines = await asks(dir);
  assert.equal(lines.length, 4);
  assert.deepEqual([lines[1]!.kind, lines[1]!.ask_at], [capsule.AskKindAwaiting, ask.at]);
  assert.deepEqual(
    [lines[2]!.kind, lines[2]!.ask_at, lines[2]!.step, Number(lines[2]!.spawn), lines[2]!.by, lines[2]!.text, lines[2]!.at],
    [capsule.AskKindReply, ask.at, 'fix', 1, 'usr_root', '/lean, keep the tests', ack.at],
  );
  assert.deepEqual([lines[3]!.kind, lines[3]!.msg_at, Number(lines[3]!.spawn), lines[3]!.step, lines[3]!.text], [capsule.AskKindDelivered, ack.at, 1, 'fix', undefined]);
  assert.equal(capsule.openAsk(lines, 'fix', 1), null, 'the ask reads closed');
  const om = log.of(EvOwnerMessage);
  assert.equal(om.length, 1);
  assert.deepEqual(om[0]!.body, { at: ack.at, step: 'fix', spawn_n: 1, kind: 'reply', by: 'usr_root', text: '/lean, keep the tests', ask_at: ask.at });
  const dv = log.of(EvDelivered);
  assert.equal(dv.length, 1);
  assert.deepEqual(
    [dv[0]!.body.msg_at, dv[0]!.body.spawn_n, dv[0]!.body.disposition, dv[0]!.body.confirmed_by, dv[0]!.body.command_id],
    [ack.at, 1, DispositionStarted, confirmedUser, 'pf-msg-1-1'],
  );
  const kinds = log.kinds();
  assert.ok(kinds.indexOf(EvOwnerMessage) < kinds.indexOf(EvDelivered), 'owner_message precedes delivered');
  const r = sp.runs[0]!;
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0]!.key, ack.at);
  assert.ok(r.sent[0]!.text!.includes('(ask ' + ask.at + ')') && r.sent[0]!.text!.endsWith('\n/lean, keep the tests'), r.sent[0]!.text);
  assert.equal(ow.last(), false, 'the slot is taken back');
  let seen = false;
  await waitUntil('the step_owner_wait false fact', () => (seen ||= link.facts.drain().some((f) => f.kind === 'step_owner_wait')));
  assert.equal(r.terminated(), false, 'the live process was not torn down by the delivery');
  r.release();
  await waitUntil('the step to complete', () => stepDone(log, 'fix'));
  const st = (await readExec(join(dir, capsule.ExecutionJSON))).steps?.fix;
  assert.deepEqual([st?.status, (st?.attempts ?? []).length, st?.attempts?.[0]?.cause], ['done', 1, 'accepted']);
  await waitUntil('the review dispatch', () => sp.spawns.length === 2);
  const got = sp.dispatched();
  assert.ok(got[0] === 'fix@1(resume=false)' && got[1]!.startsWith('review@'), `dispatches ${got.join(', ')} (fix must not be re-dispatched)`);
  ac.abort();
  await running;
});

test('TestRelayInterjectionIsQueuedThenDelivered', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  const sp = new FakeSpawner([{ hold: true, res: relayCompleted(), disposition: DispositionQueued }, done()]);
  const { d, log, ow } = await runAskEnv(dir, sp, 10_000);
  const ac = new AbortController();
  const running = run(d, ac.signal).catch(() => undefined);
  await waitUntil('the dispatch to start', () => sp.spawns.length === 1);
  const r = sp.runs[0]!;
  void (async () => {
    await waitUntil('the message to be sent', () => r.sent.length === 1);
    await new Promise((res) => setTimeout(res, 50));
    r.watch.feed(piUserMessage(r.sent[0]!));
  })();
  const ack = await ownerMessage(d, AbortSignal.timeout(10_000), 'also run the e2e', 'usr_root');
  assert.deepEqual([ack.kind, ack.ask_at ?? '', ack.disposition, ack.delivered], [capsule.AskKindMessage, '', DispositionQueued, true]);
  const dv = log.of(EvDelivered);
  assert.equal(dv.length, 1);
  assert.deepEqual([dv[0]!.body.disposition, dv[0]!.body.confirmed_by, dv[0]!.body.kind], [DispositionQueued, confirmedUser, capsule.AskKindMessage]);
  assert.equal(log.count(EvAwaitingOwner), 0, 'an interjection parks nothing');
  assert.ok(!ow.calls.includes(true), `the slot was released on an interjection: ${ow.calls.join(',')}`);
  assert.ok(r.sent.length === 1 && r.sent[0]!.text!.startsWith('Owner message from usr_root:\nalso run the e2e'), r.sent[0]?.text);
  r.release();
  await waitUntil('the step to complete', () => stepDone(log, 'fix'));
  ac.abort();
  await running;
});

test('TestRelayResumesTheSessionAfterTheWarmWindow', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  const sp = new FakeSpawner([{ hold: true }, { hold: true, res: relayCompleted() }, done()]);
  const { d, log, ow } = await runAskEnv(dir, sp, 100);
  const ac = new AbortController();
  const running = run(d, ac.signal).catch(() => undefined);
  await waitUntil('the dispatch to start', () => sp.spawns.length === 1);
  const ask = await writeAsk(dir, 'fix', 1, 'lean or compatible?');
  await waitUntil('the warm window to end the process', () => sp.runs[0]!.terminated());
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sp.spawns.length, 1, 're-dispatched before any reply');
  const ack = await ownerMessage(d, AbortSignal.timeout(10_000), 'lean', 'usr_root');
  assert.deepEqual([ack.kind, ack.ask_at, ack.delivered, ack.disposition], [capsule.AskKindReply, ask.at, false, dispositionResume]);
  await waitUntil('the resume dispatch', () => sp.spawns.length === 2);
  const sp2 = sp.spawnAt(1);
  assert.deepEqual(
    [sp2.stepID, sp2.spawnN, sp2.resume, sp2.messageResume, (sp2.ownerMessages ?? []).map((m) => m.at)],
    ['fix', 2, true, true, [ack.at]],
  );
  assert.equal(ow.last(), false, 'the slot is taken back for the resume');
  assert.equal(log.count(EvDelivered), 0, "delivered before the resumed session's first turn");
  const r = sp.runs[1]!;
  r.watch.feed('{"type":"agent_start"}');
  await waitUntil('the delivered event', () => log.count(EvDelivered) === 1);
  const dv = log.of(EvDelivered)[0]!.body;
  assert.deepEqual([dv.msg_at, dv.spawn_n, dv.disposition, dv.confirmed_by], [ack.at, 2, dispositionPrompt, confirmedTurn]);
  const lines = await asks(dir);
  const last = lines[lines.length - 1]!;
  assert.deepEqual([last.kind, last.msg_at, Number(last.spawn)], [capsule.AskKindDelivered, ack.at, 2]);
  assert.deepEqual(capsule.undelivered(lines, 'fix'), []);
  r.release();
  await waitUntil('the step to complete', () => stepDone(log, 'fix'));
  const st = (await readExec(join(dir, capsule.ExecutionJSON))).steps?.fix;
  assert.deepEqual([st?.status, (st?.attempts ?? []).length, st?.attempts?.[0]?.cause], ['done', 1, 'accepted'], 'no death, no interruption archived');
  assert.equal(log.of('step_done')[0]!.body.spawn_n, 2, "the accepted result's dispatch");
  ac.abort();
  await running;
});

test('TestRelayConfirmsAProofThatRacedTheResult', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  const sp = new FakeSpawner([{ hold: true, res: relayCompleted(), disposition: DispositionQueued }, done()]);
  const { d, log } = await runAskEnv(dir, sp, 10_000, { askPollMs: 3_600_000 }); // no ask tick confirms anything here
  const ac = new AbortController();
  const running = run(d, ac.signal).catch(() => undefined);
  await waitUntil('the dispatch to start', () => sp.spawns.length === 1);
  const r = sp.runs[0]!;
  const acked = ownerMessage(d, AbortSignal.timeout(10_000), 'also run the e2e', 'usr_root');
  await waitUntil('the message to be sent', () => r.sent.length === 1);
  d.relay.push(newRelayRequest({ step: 'other' }));
  const key = r.sent[0]!.key!;
  r.silent.add(key); // the proof lands with no notify, in the same window as the result
  r.release();
  await waitUntil('the step to complete', () => stepDone(log, 'fix'));
  assert.deepEqual(capsule.undelivered(await asks(dir), 'fix'), [], 'the message whose proof raced the result is delivered (a replay would duplicate it)');
  const dv = log.of(EvDelivered);
  assert.equal(dv.length, 1);
  assert.deepEqual([dv[0]!.body.msg_at, dv[0]!.body.spawn_n, dv[0]!.body.confirmed_by], [key, 1, confirmedUser]);
  assert.equal((await acked).delivered, true, 'the caller was answered delivered');
  ac.abort();
  await running;
});

test('TestRelaySendFailureWhileAwaitingResumesAtOnce', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  const sp = new FakeSpawner([{ hold: true, refuse: new Error('harness wedged') }, { hold: true, res: relayCompleted() }, done()]);
  const { d, log } = await runAskEnv(dir, sp, 3_600_000);
  const ac = new AbortController();
  const running = run(d, ac.signal).catch(() => undefined);
  await waitUntil('the dispatch to start', () => sp.spawns.length === 1);
  const ask = await writeAsk(dir, 'fix', 1, 'lean or compatible?');
  await waitUntil('the awaiting_owner event', () => log.count(EvAwaitingOwner) === 1);
  const err = await ownerMessage(d, AbortSignal.timeout(10_000), 'lean', 'usr_root').then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err instanceof OwnerMessageError && err.message.includes('harness wedged'), `the refusal is not surfaced: ${String(err)}`);
  const ack = err.ack;
  assert.deepEqual([ack.kind, ack.ask_at, ack.delivered, ack.disposition], [capsule.AskKindReply, ask.at, false, dispositionResume]);
  await waitUntil('the resume dispatch (not after the warm window)', () => sp.spawns.length === 2);
  assert.equal(sp.runs[0]!.terminated(), true, 'the idle process that refused the reply was torn down');
  const sp2 = sp.spawnAt(1);
  assert.deepEqual(
    [sp2.stepID, sp2.spawnN, sp2.resume, sp2.messageResume, (sp2.ownerMessages ?? []).map((m) => m.at)],
    ['fix', 2, true, true, [ack.at]],
  );
  const r = sp.runs[1]!;
  r.watch.feed('{"type":"agent_start"}');
  await waitUntil('the delivered event', () => log.count(EvDelivered) === 1);
  const dv = log.of(EvDelivered)[0]!.body;
  assert.deepEqual([dv.msg_at, dv.spawn_n, dv.confirmed_by], [ack.at, 2, confirmedTurn]);
  r.release();
  await waitUntil('the step to complete', () => stepDone(log, 'fix'));
  ac.abort();
  await running;
});

// ---------------------------------------------------------------------------
// autoanswer_protected_driver_test.go, handoff_test.go

test('TestAutoAnswerProtectedStopDrivesBehavior', { timeout: 60_000, skip: gate }, async (t) => {
  const step = 'collect';
  const base = '2026-11-23T00:00:00Z';
  const cases: [name: string, s: StepSpec, verifiable: boolean, answered: boolean][] = [
    ['protected_stop non-gate step', { id: step, protectedStop: true }, true, false],
    ['an undeclared non-gate step is answered', { id: step }, true, true],
    ['an unverifiable lane keeps every stop', { id: step }, false, false],
  ];
  for (const [name, s, verifiable, answered] of cases) {
    await t.test(name, async (t) => {
      const dir = await tempDir(t);
      const ask = await seedAutoAnswerCapsule(dir, step, 1, base, true);
      const clock = new FixedClock(base);
      let checks = 0;
      const d = await newDriver({
        wi: { id: 'wi_run', capsuleDir: dir, bundleName: 'b' },
        execPath: join(dir, capsule.ExecutionJSON),
        workflow: new Workflow({ name: 'develop', maxRewinds: 4, steps: [s] }),
        spawner: new FakeSpawner([{ hold: true }, { hold: true }]),
        log: new EventLog().logger,
        link: new Link('wi_run'),
        limits: { askWarmWindowMs: 150 },
        askPollMs: 5,
        ownerWait: new OwnerWaits().set,
        now: clock.now,
        laneVerifiable: () => verifiable,
        autoAnswerChecked: () => void checks++,
      });
      const ac = new AbortController();
      const running = run(d, ac.signal).catch(() => undefined);
      clock.advance(60 * 60_000);
      if (answered) {
        await waitUntil('the automatic reply', async () => autoReplies(await asks(dir), ask.at!).length === 1);
      } else {
        const n0 = checks;
        await waitUntil('the due checks', () => checks >= n0 + 5);
      }
      ac.abort();
      await running;
      assert.equal(autoReplies(await asks(dir), ask.at!).length, answered ? 1 : 0);
    });
  }
});

/** Go: handoffEnv over newDriver — wi_ho, the zh-CN agent language, the work item's document. */
async function runHandoffEnv(t: Parameters<typeof tempDir>[0], max: number, sp: FakeSpawner, ...steps: StepSpec[]) {
  const dir = await tempDir(t);
  const p = join(dir, capsule.WorkItemJSON);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, '{"id":"wi_ho","slug":"demo-7","project":"proj","goal":"make the demo green","content":"## Acceptance\\n- AC1\\n"}');
  const log = new EventLog();
  const d = await newDriver({
    wi: { id: 'wi_ho', capsuleDir: dir, bundleName: 'b' },
    execPath: join(dir, capsule.ExecutionJSON),
    workflow: testLane(max, ...steps),
    spawner: sp,
    log: log.logger,
    language: () => 'zh-CN',
    sleep: async () => {},
  });
  return { d, dir, log };
}

test('TestHandoffWaiveOnTheLastStepRerunsIt', { timeout: 30_000, skip: gate }, async (t) => {
  const at = '2026-11-11T09:30:00.000000001Z';
  const sp = new FakeSpawner([done(), { res: { handoff: { status: 'waive', per_owner: at } } }, done()]);
  const { d, dir } = await runHandoffEnv(t, 0, sp, spec('build'), { ...gateSpec('check', 'build'), waivable: true });
  await capsule.appendAsk(dir, { at, step: 'check', spawn: 1, kind: capsule.AskKindMessage, text: 'merge anyway', by: 'owner' });
  await run(d, AbortSignal.timeout(20_000));
  const s2 = sp.spawnAt(2);
  assert.equal(sp.spawns.length, 3);
  assert.deepEqual([s2.stepID, s2.resume ?? false, s2.fresh ?? false], ['check', false, true], 'the waived last step runs again in place, in a new conversation');
  const x = await readExec(join(dir, capsule.ExecutionJSON));
  assert.deepEqual([x.workflow_status, (x.rewind_stats?.rewinds ?? []).length, Number(x.steps?.check?.round)], ['completed', 0, 2], 'its re-run completes the lane, nothing rewound, its round closed');
});

test('TestHandoffRoundStartCommitsAreRecorded', { timeout: 30_000, skip: gate }, async (t) => {
  const sp = new FakeSpawner([]);
  const { d, dir } = await runHandoffEnv(t, 4, sp, spec('build'), gateSpec('check', 'build'));
  const repo = join(dir, capsule.DirRepos, 'app');
  await mkdir(repo, { recursive: true });
  const gitc = async (...args: string[]): Promise<string> =>
    (await execFileP('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args])).stdout.trim();
  await gitc('init', '-q');
  await gitc('commit', '-q', '--allow-empty', '-m', 'c1');
  const c1 = await gitc('rev-parse', 'HEAD');
  await writeFile(join(dir, capsule.CapsuleJSON), marshal(capsule.Identity, { work_item_id: 'wi_ho', bundle_name: 'b', repos: { app: c1 } }));
  d.claimRepos = await claimRepos(dir);
  let c2 = '';
  sp.script = [
    {
      res: { handoff: { status: 'done' } },
      act: async () => {
        await gitc('commit', '-q', '--allow-empty', '-m', 'c2');
        c2 = await gitc('rev-parse', 'HEAD');
      },
    },
    gateFAIL(),
    done(),
    done(),
  ];
  await run(d, AbortSignal.timeout(20_000));
  const x = await readExec(join(dir, capsule.ExecutionJSON));
  assert.deepEqual([Number(x.steps?.build?.start_heads?.round), x.steps?.build?.start_heads?.heads?.app], [2, c2], "build's second round starts at c2");
  assert.deepEqual([Number(x.steps?.check?.start_heads?.round), x.steps?.check?.start_heads?.heads?.app], [2, c2], "check's round 2 start");
});
