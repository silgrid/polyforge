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
import { newDriver, resumeCurrent, run } from '../../src/driver/loop/index.ts';
import { StatusBlocked, type DriverCore } from '../../src/driver/state/index.ts';
import {
  EvAutoAnswered,
  EvAwaitingOwner,
  WakeCannotStart,
  autoAnswerReplyText,
  dispositionResume,
  ownerMessage,
  wakeOf,
} from '../../src/driver/interact/index.ts';
import { Link } from '../../src/supervise/index.ts';
import { workflow } from '@polyforge/pf-core';
import { EventLog, OwnerWaits, asks, autoReplies, needs, readExec, rfc, seedAutoAnswerCapsule, spec, tempDir, testLane, waitUntil } from './helpers.ts';
import { FakeSpawner, done } from './runkit.ts';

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
