// The interaction lane's whole-Run Go tests (polyforge#286 dev.29 D2d): a driver built by D2c's newDriver, run by
// its loop over the fake spawner (runkit.ts), checking what the interaction functions make of it. Gated on D2c's
// implementation (still a frozen stub on the integration branch when written; checked locally against its branch).
// Go: wake_test.go (TestWakeOfBlockedStepResumesWithTheMessageAlone,
// TestWakeOfCompositionFailure).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { marshal } from '../../../contract/index.ts';
import type { driver } from '../../src/seams/index.ts';
import { append } from '../../src/stepcall/index.ts';
import { claimRepos, newDriver, resumeCurrent, run } from '../../src/driver/loop/index.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { StatusBlocked, Workflow, type DriverCore, type StepSpec } from '../../src/driver/state/index.ts';
import {
  WakeCannotStart,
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
import { DispositionQueued, DispositionStarted } from '../../../session/src/index.ts';
import { Link } from '../../../session/src/supervise/index.ts';
import * as workflow from '@polyforge/pf-core/workflow';
import { EventLog, FixedClock, asks, gateSpec, needs, readExec, rfc, spec, tempDir, testLane, waitUntil } from './helpers.ts';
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

/** wi_run over newDriver, lane [fix, review], a link and a 5 ms relay poll. */
async function runRelayEnv(dir: string, sp: FakeSpawner, extra: Partial<driver.Config> = {}) {
  const log = new EventLog();
  const link = new Link('wi_run');
  const d = await newDriver({
    wi: { id: 'wi_run', capsuleDir: dir, bundleName: 'b' },
    execPath: join(dir, capsule.ExecutionJSON),
    workflow: testLane(4, spec('fix'), spec('review')),
    spawner: sp,
    log: log.logger,
    link,
    relayPollMs: 5,
    ...extra,
  });
  return { d, log, link };
}

// ---------------------------------------------------------------------------
// relay_test.go

const relayCompleted = (): FakeEntry['res'] => ({ handoff: { status: 'done' } });
const stepDone = (log: EventLog, step: string): boolean => log.of('step_done').some((e) => e.body.step === step);

test('TestRelayInterjectionIsQueuedThenDelivered', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  const sp = new FakeSpawner([{ hold: true, res: relayCompleted(), disposition: DispositionQueued }, done()]);
  const { d, log } = await runRelayEnv(dir, sp);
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
  assert.deepEqual([ack.kind, ack.disposition, ack.delivered], [capsule.AskKindMessage, DispositionQueued, true]);
  const dv = log.of(EvDelivered);
  assert.equal(dv.length, 1);
  assert.deepEqual([dv[0]!.body.disposition, dv[0]!.body.confirmed_by, dv[0]!.body.kind], [DispositionQueued, confirmedUser, capsule.AskKindMessage]);
  assert.ok(r.sent.length === 1 && r.sent[0]!.text!.startsWith('Owner message from usr_root:\nalso run the e2e'), r.sent[0]?.text);
  r.release();
  await waitUntil('the step to complete', () => stepDone(log, 'fix'));
  ac.abort();
  await running;
});

test('TestRelayConfirmsAProofThatRacedTheResult', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  const sp = new FakeSpawner([{ hold: true, res: relayCompleted(), disposition: DispositionQueued }, done()]);
  const { d, log } = await runRelayEnv(dir, sp, { relayPollMs: 3_600_000 }); // no relay tick confirms anything here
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

// ---------------------------------------------------------------------------
// handoff_test.go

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
