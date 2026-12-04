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
import { EvAutoAnswered, WakeCannotStart, autoAnswerReplyText, wakeOf } from '../../src/driver/interact/index.ts';
import { EventLog, asks, autoReplies, needs, readExec, rfc, seedAutoAnswerCapsule, spec, tempDir, testLane, waitUntil } from './helpers.ts';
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
