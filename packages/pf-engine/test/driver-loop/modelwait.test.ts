// The model wait through the loop: when a model-class death finds no candidate left, the step does not block — it
// waits a rung of the ladder (5, 10, 20, 40, 60 minutes, the last repeating) and retries the head of the live list
// in a fresh session, writing model_wait (reason, next time) for whoever reminds a person to look at the quota. The
// count and the end of the wait live in execution.json, so a restarted driver serves what is left and keeps climbing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import type { driver } from '../../src/seams/index.ts';
import { Link } from '../../../session/src/supervise/index.ts';
import {
  CauseInfraFailure,
  FailDaemonRestart,
  FailExitModel,
  FailModelError,
  ModelWaitLadderMs,
  retryOwed,
  StatusBlocked,
  StatusCompleted,
  StatusRunning,
} from '../../src/driver/state/index.ts';
import { newDriver, resumeCurrent, run, snapshot } from '../../src/driver/loop/driver.ts';
import { done, EventLog, exitEntry, FakeSpawner, runEnv, spec, testLane, type Env, type FakeEntry } from './helpers.ts';

const T = { timeout: 20_000 };
const MIN = 60_000;
const bg = (): AbortSignal => AbortSignal.timeout(15_000);
const rfc = (ms: number): string => gostd.formatRFC3339NanoUTC(BigInt(ms) * 1_000_000n);
const t0ms = Date.UTC(2026, 11, 8, 4, 0, 0);
const noModel = (): FakeEntry => exitEntry(1, 'model not found');
const throttle429 = (): FakeEntry => exitEntry(1, '429 Too Many Requests');

class WaitRecorder {
  readonly waits: number[] = [];
  readonly onCall: ((n: number) => void) | null;
  constructor(onCall: ((n: number) => void) | null = null) {
    this.onCall = onCall;
  }
  readonly sleep = async (_signal: AbortSignal, ms: number): Promise<void> => {
    const n = this.waits.length;
    this.waits.push(ms);
    this.onCall?.(n);
  };
}

function chainEnv(rec: WaitRecorder, list: string[], mod?: (c: driver.Config) => void): Promise<Env> {
  return runEnv([spec('s')], (c) => {
    c.sleep = rec.sleep;
    if (list.length > 0) c.compose = async () => new Map([['s', list]]);
    mod?.(c);
  });
}

async function execOf(path: string): Promise<capsule.Execution> {
  return JSON.parse(await readFile(path, 'utf8')) as capsule.Execution;
}

const bodies = (log: EventLog, kind: string): Record<string, unknown>[] => log.entries.filter((e) => e.kind === kind).map((e) => e.body);

test('the ladder is 5, 10, 20, 40, 60 minutes', { timeout: 5_000 }, () => {
  assert.deepEqual(ModelWaitLadderMs, [5 * MIN, 10 * MIN, 20 * MIN, 40 * MIN, 60 * MIN]);
});

test('a spent chain waits, then retries the first candidate fresh', T, async () => {
  const rec = new WaitRecorder();
  const env = await chainEnv(rec, ['pi:a', 'pi:b']);
  try {
    env.sp.script = [noModel(), noModel(), done()];
    await run(env.d, bg());
    assert.deepEqual(rec.waits, [5 * MIN], 'one wait of the first rung');
    assert.deepEqual(env.sp.spawns.map((s) => s.model), ['a', 'b', 'a']);
    assert.ok(env.sp.spawns[2]!.fresh, 'the retry starts a fresh session');
    const fails = bodies(env.log, 'step_failed');
    assert.deepEqual([fails[1]!.disposition, fails[1]!.candidate, fails[1]!.backoff_ms], ['model_wait', 'pi:b', 5 * MIN]);
    const mw = bodies(env.log, 'model_wait');
    assert.equal(mw.length, 1);
    assert.equal(mw[0]!.step, 's');
    assert.equal(mw[0]!.cause, FailExitModel);
    assert.equal(mw[0]!.candidate, 'pi:b');
    assert.equal(mw[0]!.retry_candidate, 'pi:a');
    assert.equal(mw[0]!.wait_ms, 5 * MIN);
    assert.equal(mw[0]!.count, 1);
    assert.ok(String(mw[0]!.reason ?? '').includes('model not found'), `reason ${JSON.stringify(mw[0]!.reason)}`);
    assert.ok(gostd.parseRFC3339Nano(String(mw[0]!.until ?? '')) !== null, `until ${JSON.stringify(mw[0]!.until)}`);
    assert.equal(env.log.count('blocked'), 0, 'no block');
    const x = await execOf(env.execPath);
    assert.equal(x.workflow_status, StatusCompleted);
    const st = x.steps!.s!;
    assert.equal(Number(st.supervision?.model_waits ?? 0), 1);
    assert.ok(Number(st.budget_consumed?.wall_ms ?? 0) < 5 * MIN, `the wait is not booked into T: ${st.budget_consumed?.wall_ms}`);
  } finally {
    await env.cleanup();
  }
});

test('the waits climb the ladder and the last rung repeats; no list waits too', T, async (t) => {
  for (const [name, list] of [
    ['one candidate', ['pi:a']],
    ['no list', []],
  ] as const) {
    await t.test(name, async () => {
      const rec = new WaitRecorder();
      const env = await chainEnv(rec, [...list]);
      try {
        env.sp.script = [noModel(), noModel(), noModel(), noModel(), noModel(), noModel(), noModel(), done()];
        await run(env.d, bg());
        assert.deepEqual(rec.waits, [5, 10, 20, 40, 60, 60, 60].map((m) => m * MIN));
        assert.deepEqual(bodies(env.log, 'model_wait').map((b) => b.count), [1, 2, 3, 4, 5, 6, 7]);
        assert.equal((await execOf(env.execPath)).workflow_status, StatusCompleted);
      } finally {
        await env.cleanup();
      }
    });
  }
});

test('a rate limit on the last candidate keeps its own backoff, never the model wait', T, async () => {
  const rec = new WaitRecorder();
  const env = await chainEnv(rec, ['pi:a']);
  try {
    env.sp.script = [throttle429(), throttle429(), throttle429(), throttle429(), done()];
    await run(env.d, bg());
    assert.deepEqual(rec.waits, [1_000, 2_000, 4_000, 8_000]);
    assert.equal(env.log.count('model_wait'), 0);
  } finally {
    await env.cleanup();
  }
});

test('the retry reads the live list: an edit during the wait runs the new head', T, async () => {
  let list = ['pi:a'];
  const rec = new WaitRecorder(() => void (list = ['pi:c', 'pi:a']));
  const env = await runEnv([spec('s')], (c) => {
    c.sleep = rec.sleep;
    c.compose = async () => new Map([['s', list]]);
  });
  try {
    env.sp.script = [noModel(), done()];
    await run(env.d, bg());
    assert.deepEqual(env.sp.spawns.map((s) => s.model), ['a', 'c']);
  } finally {
    await env.cleanup();
  }
});

async function successor(dir: string, spawnN: number, now: Date, rec: WaitRecorder, ...script: FakeEntry[]) {
  const sp = new FakeSpawner(script);
  const log = new EventLog();
  const d = await newDriver({
    wi: { id: 'wi_run', capsuleDir: dir, bundleName: 'b' },
    execPath: join(dir, capsule.ExecutionJSON),
    workflow: testLane(4, spec('s')),
    spawner: sp,
    log,
    link: new Link('wi_run'),
    compose: async () => new Map([['s', ['pi:a', 'pi:b']]]),
    interrupted: { detail: FailDaemonRestart },
    spawnN,
    now: () => now,
    sleep: rec.sleep,
  });
  return { d, sp, log };
}

test('a restart in the middle of a wait serves what is left and keeps the count', T, async () => {
  const t0 = new Date(t0ms);
  const ctl = new AbortController();
  const first = new WaitRecorder(() => ctl.abort());
  const env = await chainEnv(first, ['pi:a', 'pi:b'], (c) => void (c.now = () => t0));
  try {
    env.sp.script = [noModel(), noModel()];
    await assert.rejects(run(env.d, ctl.signal), 'the run ends on the signal aborted inside the wait');
    const before = (await execOf(env.execPath)).steps!.s!;
    assert.equal(Number(before.supervision?.model_waits ?? 0), 1);
    assert.equal(before.supervision?.model_wait_until, rfc(t0ms + 5 * MIN));

    const now = new Date(t0ms + 2 * MIN);
    const rec = new WaitRecorder();
    const { d, sp, log } = await successor(env.dir, 2, now, rec, noModel(), noModel(), done());
    assert.deepEqual(retryOwed(snapshot(d), now), [3 * MIN, FailExitModel], 'the restart owes the rest of the wait');
    await run(d, bg());
    assert.deepEqual(rec.waits, [3 * MIN, 10 * MIN], 'the rest of the first wait, then the second rung');
    const mw = bodies(log, 'model_wait');
    assert.deepEqual(
      mw.map((b) => [b.count, b.resumed === true, b.until]),
      [
        [1, true, rfc(t0ms + 5 * MIN)],
        [2, false, rfc(now.getTime() + 10 * MIN)],
      ],
    );
    assert.deepEqual(sp.spawns.map((s) => s.model), ['a', 'b', 'a']);
    assert.ok(sp.spawns[0]!.fresh, 'the first dispatch after the restart is the fresh retry of the list head');
    assert.equal((await execOf(env.execPath)).workflow_status, StatusCompleted);
  } finally {
    await env.cleanup();
  }
});

test('retryOwed reads the model wait from the ledger', { timeout: 5_000 }, () => {
  const started = rfc(t0ms - 5 * MIN);
  const death: capsule.Attempt = { cause: CauseInfraFailure, failure_cause: FailModelError, started_at: started, interrupted_at: rfc(t0ms), candidate: 'pi:b' };
  const exec = (status: string, sup: capsule.StepSupervision, mut?: (st: capsule.Step) => void): capsule.Execution => {
    const st: capsule.Step = { status: capsule.StepInProgress, step_started_at: started, attempts: [death], candidate: '', supervision: sup };
    mut?.(st);
    return { workflow_status: status, current_step: 's', steps: { s: st } };
  };
  const waiting = { model_waits: 2, model_wait_until: rfc(t0ms + 10 * MIN), next_dispatch: capsule.NextDispatchFresh };
  const at = (ms: number): Date => new Date(t0ms + ms);
  const cases: [string, capsule.Execution, Date, number, string][] = [
    ['inside the wait', exec(StatusRunning, waiting), at(4 * MIN), 6 * MIN, FailModelError],
    ['the wait is over', exec(StatusRunning, waiting), at(11 * MIN), 0, ''],
    ['a clock behind the death never waits longer than the rung', exec(StatusRunning, waiting), at(-60 * MIN), 10 * MIN, FailModelError],
    ['a blocked workflow owes nothing', exec(StatusBlocked, waiting), at(0), 0, ''],
    ['a dispatch started since', exec(StatusRunning, waiting, (st) => void (st.step_started_at = rfc(t0ms + MIN))), at(2 * MIN), 0, ''],
    ['the owner continued after the death', exec(StatusRunning, { ...waiting, resumed_at: rfc(t0ms + 10) }), at(MIN), 0, ''],
    ['no wait recorded', exec(StatusRunning, {}), at(0), 0, ''],
  ];
  for (const [name, x, now, wait, cause] of cases) assert.deepEqual(retryOwed(x, now), [wait, cause], name);
});

test("the owner's continue resets the count", T, async () => {
  const rec = new WaitRecorder();
  const env = await chainEnv(rec, ['pi:a']);
  try {
    env.sp.script = [noModel(), { res: { handoff: { status: 'blocked', reason: 'build dependency unavailable' } } }, noModel(), done()];
    await run(env.d, bg());
    assert.equal((await execOf(env.execPath)).workflow_status, StatusBlocked);
    await resumeCurrent(env.d);
    await run(env.d, bg());
    assert.deepEqual(rec.waits, [5 * MIN, 5 * MIN], 'the wait after the continue starts again at the first rung');
  } finally {
    await env.cleanup();
  }
});
