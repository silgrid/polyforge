// The supervision rules through the loop (polyforge#286 dev.29 D2c): ports of internal/polyforge/driver/
// supervision_rules_test.go by name — a live model_error switches at once, the chain's end blocks, an
// ended-without-hand-off resumes then blocks at three, a throttle retries the same model after the doubling backoff.
//
// D2e adds the other 13 by name: the timeout and other-exit rows, the class separation, the allowance and outage
// texts, the backoff ladder and RetryOwed read from the ledger, the restart that serves (or skips) an owed wait,
// and the owner's continue / list edit after a block.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { capsule, gostd } from '@polyforge/pf-core';
import type { driver } from '../../src/seams/index.ts';
import { CauseModelError, CauseStepTimeoutLongTask, CauseToolHung, Link, type StepRetryWait, type StepStarted } from '../../src/supervise/index.ts';
import { ExitedError } from '../../src/driver/prompt/index.ts';
import {
  CauseInfraFailure,
  decidedBackoff,
  FailDaemonRestart,
  FailDriverRelaunch,
  FailEndedWithoutResult,
  FailExitHost,
  FailExitModel,
  FailExitOther,
  FailModelError,
  FailRateLimited,
  FailToolHung,
  FailUpstreamTransient,
  NoUsableModelBlockPrefix,
  retryOwed,
  StatusBlocked,
  StatusCompleted,
  StatusRunning,
  TransientBackoffBase,
  type DriverCore,
} from '../../src/driver/state/index.ts';
import { newDriver, resumeCurrent, run, snapshot } from '../../src/driver/loop/driver.ts';
import { classifyWaitFailureWith, verdictCauseWith } from '../../src/driver/loop/supervision.ts';
import {
  done,
  EventLog,
  exitEntry,
  failEntryFor,
  FakeSpawner,
  runEnv,
  spec,
  testLane,
  waitUntil,
  type Env,
  type FakeEntry,
} from './helpers.ts';

const bg = (): AbortSignal => AbortSignal.timeout(15_000);
const gateway502 = '502: {"message":"Upstream access forbidden, please contact administrator","type":"upstream_error"}';
const ewrEntry = (): FakeEntry => ({ err: new ExitedError({ step: 's', exitCode: 0, turnOK: true }) });

async function execOf(env: Env): Promise<capsule.Execution> {
  return JSON.parse(await readFile(env.execPath, 'utf8')) as capsule.Execution;
}

/** Go newChainEnv with a recording Sleep. */
async function chainEnv(id: string, waits: number[] | null, ...models: string[]): Promise<Env> {
  const list = models.map((m) => (m.includes(':') ? m : 'pi:' + m));
  return runEnv([spec(id)], (c) => {
    if (list.length > 0) c.compose = async () => new Map([[id, list]]);
    c.sleep = async (_s, ms) => void waits?.push(ms);
  });
}

/** Go feedVerdicts: a live error-turn verdict (model_error) for the i-th dispatch, once it exists. */
function feedVerdicts(env: Env, errs: string[]): Promise<void> {
  return (async () => {
    for (const [i, msg] of errs.entries()) {
      await waitUntil(`dispatch ${i + 1}`, () => env.sp.spawns.length >= i + 1);
      const sp = env.sp.spawns[i]!;
      env.link.verdict({ kind: 'step_dead', step: sp.stepID ?? '', spawnN: sp.spawnN ?? 0, cause: 'model_error', evidence: 'error turn', turnError: msg });
    }
  })();
}

const failed = (env: Env): Record<string, unknown>[] => env.log.entries.filter((e) => e.kind === 'step_failed').map((e) => e.body);
const models = (env: Env): string[] => env.sp.spawns.map((s) => s.model ?? '');

test('TestModelErrorSwitchesAtOnce', { timeout: 20_000 }, async () => {
  const waits: number[] = [];
  const env = await chainEnv('s', waits, 'a', 'b');
  try {
    env.sp.script = [{ hold: true }, done()];
    const feeding = feedVerdicts(env, [gateway502]);
    await run(env.d, bg());
    await feeding;
    assert.deepEqual(models(env), ['a', 'b'], 'a model_error switches at once');
    const sp1 = env.sp.spawns[1]!;
    assert.ok(sp1.fresh && !sp1.resume, 'the switched-to candidate starts fresh');
    const fails = failed(env);
    assert.equal(fails.length, 1);
    assert.deepEqual(
      [fails[0]!.cause, fails[0]!.disposition, fails[0]!.from_model, fails[0]!.to_model, fails[0]!.failure_count],
      [FailModelError, 'switch_model', 'pi:a', 'pi:b', 0],
    );
    assert.ok(!('backoff_ms' in fails[0]!), 'a switch books no backoff');
    const sw = env.log.entries.filter((e) => e.kind === 'candidate_switched');
    assert.deepEqual(
      sw.map((e) => [e.body.from, e.body.to]),
      [['pi:a', 'pi:b']],
    );
    assert.deepEqual(waits, []);
  } finally {
    await env.cleanup();
  }
});

test('TestModelClassWithNoCandidateLeftBlocks', { timeout: 30_000 }, async (t) => {
  for (const [name, list, noChain] of [
    ["the list's end", ['a'], false],
    ['no list', [], true],
  ] as const) {
    await t.test(name, async () => {
      const waits: number[] = [];
      const env = await chainEnv('s', waits, ...list);
      try {
        env.sp.script = [{ hold: true }, done()];
        const feeding = feedVerdicts(env, [gateway502]);
        await run(env.d, bg());
        await feeding;
        const x = await execOf(env);
        assert.equal(x.workflow_status, StatusBlocked);
        assert.ok((x.blocked_reason ?? '').startsWith(NoUsableModelBlockPrefix) && (x.blocked_reason ?? '').includes('pf resume'), x.blocked_reason);
        assert.equal(env.sp.dispatched().length, 1, 'no same-model retry at the chain end');
        const fails = failed(env);
        assert.equal(fails.length, 1);
        assert.equal(fails[0]!.disposition, 'blocked');
        assert.equal('no_candidate_chain' in fails[0]!, noChain);
        assert.deepEqual(waits, []);
      } finally {
        await env.cleanup();
      }
    });
  }
});

test('TestEndedWithoutHandoffResumesThenBlocksAtThree', { timeout: 20_000 }, async () => {
  const waits: number[] = [];
  const env = await chainEnv('s', waits, 'a', 'b');
  try {
    env.sp.script = [ewrEntry(), ewrEntry(), ewrEntry(), done()];
    await run(env.d, bg());
    assert.deepEqual(models(env), ['a', 'a', 'a'], 'an EWR never switches');
    assert.ok(!env.sp.spawns[0]!.priorEndedWithoutResult, 'only a retry carries the reminder');
    for (let i = 1; i < 3; i++) {
      const sp = env.sp.spawns[i]!;
      assert.ok(sp.resume && !sp.fresh && sp.priorEndedWithoutResult, `retry ${i} resumes with the reminder`);
    }
    const x = await execOf(env);
    const reason = x.blocked_reason ?? '';
    assert.equal(x.workflow_status, StatusBlocked);
    assert.ok(reason.includes('3 times in a row') && reason.includes('"pi:a"') && reason.includes('pf step handoff'), reason);
    assert.deepEqual(waits, []);
    assert.equal(env.log.count('candidate_switched'), 0);
  } finally {
    await env.cleanup();
  }
});

// G9FIX (owner ruling 2026-12-05) changes Go's TestTransientRetriesSameModelAfterBackoffUncounted ("a throttle never
// switches"): the third transient death in a row on one model switches to the next candidate in a fresh session, and
// the backoff ladder restarts on the new model; transient deaths stay uncounted.
test('TestTransientRetriesSameModelThenSwitchesOnTheThird', { timeout: 20_000 }, async () => {
  const waits: number[] = [];
  const env = await chainEnv('s', waits, 'a', 'b', 'c');
  try {
    const throttle = (): FakeEntry => ({
      err: new ExitedError({ step: 's', spawnN: 1, exitCode: 1, lastError: 'provider request failed: HTTP 429 Too Many Requests (rate limit)' }),
    });
    env.sp.script = [throttle(), throttle(), throttle(), throttle(), throttle(), done()];
    await run(env.d, bg());
    const x = await execOf(env);
    assert.equal(x.workflow_status, StatusCompleted, x.blocked_reason);
    assert.deepEqual(models(env), ['a', 'a', 'a', 'b', 'b', 'b'], 'the third throttle in a row on a switches to b');
    assert.ok(env.sp.spawns[1]!.resume && !env.sp.spawns[1]!.fresh, 'retry 1 resumes');
    assert.ok(env.sp.spawns[2]!.resume && !env.sp.spawns[2]!.fresh, 'retry 2 resumes');
    assert.ok(env.sp.spawns[3]!.fresh && !env.sp.spawns[3]!.resume, 'the switch starts a fresh session');
    assert.equal(env.sp.spawns[3]!.transientSwitchFrom, 'pi:a', 'the switched dispatch names the model it left');
    for (const i of [4, 5]) assert.ok(env.sp.spawns[i]!.resume && !env.sp.spawns[i]!.fresh, `retry ${i} resumes on b`);
    const st = x.steps!.s!;
    const infra = (st.attempts ?? []).filter((a) => a.cause === CauseInfraFailure);
    assert.deepEqual(infra.map((a) => a.failure_cause), Array(5).fill(FailRateLimited));
    assert.deepEqual(infra.map((a) => a.candidate), ['pi:a', 'pi:a', 'pi:a', 'pi:b', 'pi:b']);
    assert.equal(Number(st.supervision?.failure_count ?? 0), 0);
    assert.equal(Number(st.supervision?.relaxed_wall_ms ?? 0), 0);
    assert.deepEqual(waits, [1_000, 2_000, 1_000, 2_000], 'no wait before the switch; b climbs its own ladder');
    assert.ok(Number(st.budget_consumed?.wall_ms ?? 0) >= 6_000, 'the backoff waits are booked into T');
    const fails = failed(env);
    assert.equal(fails.length, 5);
    assert.deepEqual([fails[0]!.cause, fails[0]!.disposition, fails[0]!.backoff_ms], [FailRateLimited, 'retry_same_model', TransientBackoffBase]);
    assert.ok(!('to_model' in fails[0]!), 'a retried throttle names no switch');
    assert.deepEqual([fails[2]!.disposition, fails[2]!.from_model, fails[2]!.to_model, fails[2]!.next_dispatch], ['switch_model', 'pi:a', 'pi:b', 'fresh']);
    assert.ok(!('backoff_ms' in fails[2]!), 'the switch owes no wait');
  } finally {
    await env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// D2e: the remaining rows of supervision_rules_test.go, by name.

const T = { timeout: 20_000 };
const MIN = 60_000;
const HOUR = 60 * MIN;

/** Go waitRecorder: a Config.Sleep that records every wait; onCall, when set, runs inside the n-th (0-based) wait. */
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
  got(): number[] {
    return [...this.waits];
  }
}

/** Go newChainEnv(t, mod, id, models...): mod edits the config first, then the step's candidate chain is set. */
function chainEnvWith(mod: ((c: driver.Config) => void) | null, id: string, ...ms: string[]): Promise<Env> {
  const list = ms.map((m) => (m.startsWith('pi:') || m.startsWith('claude:') ? m : 'pi:' + m));
  return runEnv([spec(id)], (c) => {
    mod?.(c);
    c.compose = async () => new Map([[id, list]]);
  });
}

/** An RFC3339Nano stamp of a ms instant (Go t.Format(time.RFC3339Nano), UTC). */
const rfc = (ms: number): string => gostd.formatRFC3339NanoUTC(BigInt(ms) * 1_000_000n);
const t0ms = Date.UTC(2026, 9, 26, 4, 0, 0);
const throttle429 = (): FakeEntry => exitEntry(1, '429 Too Many Requests');

test('TestTimeoutDoublesResumesOnceThenBlocks', T, async () => {
  const env = await runEnv([spec('s')], (c) => void (c.limits = { toolMs: 10 * MIN, stepTimeoutMs: HOUR }));
  try {
    env.sp.script = [{ hold: true }, { hold: true }, done()];
    const feeding = (async () => {
      await waitUntil('dispatch 1', () => env.sp.spawns.length >= 1);
      env.link.verdict({ kind: 'step_dead', step: 's', spawnN: 1, cause: CauseToolHung, evidence: 'bash 11m' });
      await waitUntil('dispatch 2', () => env.sp.spawns.length >= 2);
      env.link.verdict({ kind: 'step_dead', step: 's', spawnN: 2, cause: CauseStepTimeoutLongTask, evidence: 'T' });
    })();
    await run(env.d, bg());
    await feeding;
    const sp1 = env.sp.spawns[1]!;
    assert.ok(sp1.resume && !sp1.fresh, `the first timeout must resume the session: ${JSON.stringify(sp1)}`);
    const x = await execOf(env);
    assert.equal(x.workflow_status, StatusBlocked, x.blocked_reason);
    assert.ok((x.blocked_reason ?? '').includes('timed out again'), x.blocked_reason);
    const sup = x.steps!.s!.supervision!;
    assert.deepEqual(
      [Number(sup.relaxed_tool_ms), Number(sup.relaxed_wall_ms), Number(sup.long_task_timeouts)],
      [20 * MIN, 2 * HOUR, 2],
      'Y and T doubled and two timeouts on the ledger',
    );
    assert.equal(env.sp.dispatched().length, 2);
    // the resumed dispatch runs under the doubled Y
    const started = env.link.facts.drain().filter((f): f is StepStarted => f.kind === 'step_started');
    assert.deepEqual(
      started.map((s) => s.thresholds.toolMs),
      [10 * MIN, 20 * MIN],
      'thresholds on step_started: Y 10m then the doubled 20m',
    );
  } finally {
    await env.cleanup();
  }
});

test('TestOtherExitResumesOnceThenBlocks', T, async () => {
  const env = await chainEnvWith(null, 's', 'a', 'b');
  try {
    env.sp.script = [failEntryFor(FailExitHost), failEntryFor(FailExitOther), done()];
    await run(env.d, bg());
    assert.deepEqual(models(env), ['a', 'a']);
    const sp1 = env.sp.spawns[1]!;
    assert.ok(sp1.resume && !sp1.fresh, `the first other exit must resume the session: ${JSON.stringify(sp1)}`);
    const x = await execOf(env);
    assert.equal(x.workflow_status, StatusBlocked);
    assert.ok((x.blocked_reason ?? '').includes('after one resume'), x.blocked_reason);
    const bl = env.log.entries.filter((e) => e.kind === 'blocked');
    assert.equal(bl.length, 1);
    assert.equal(bl[0]!.body.report, true, 'the blocked event must report the owner');
    assert.deepEqual(
      (x.steps!.s!.attempts ?? []).map((a) => a.failure_cause ?? ''),
      [FailExitHost, FailExitOther],
      'the cause names modelhealth reads stay',
    );
  } finally {
    await env.cleanup();
  }
});

test('TestDecisionClassesDoNotMix', T, async () => {
  const env = await chainEnvWith(null, 's', 'a');
  try {
    env.sp.script = [failEntryFor(FailExitOther), ewrEntry(), failEntryFor(FailExitOther), done()];
    await run(env.d, bg());
    const x = await execOf(env);
    assert.equal(x.workflow_status, StatusCompleted, x.blocked_reason);
  } finally {
    await env.cleanup();
  }
});

const modelErrorVerdict = (turnError: string) => ({ kind: 'step_dead' as const, step: 's', spawnN: 1, cause: CauseModelError, evidence: '', turnError });

test('TestAllowanceErrorTurnStillSwitchesAtOnce', { timeout: 10_000 }, () => {
  for (const text of [
    '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
    '402 {"error":{"message":"Insufficient balance"}}',
    'model "xyz" not found',
    '404 {"error":{"message":"unknown model: prov/xyz"}}',
  ]) {
    assert.equal(verdictCauseWith(modelErrorVerdict(text), null)[0], FailExitModel, `verdictCause(${text})`);
    const [exit] = classifyWaitFailureWith(new ExitedError({ exitCode: 1, lastError: text, turnError: true }), null);
    assert.equal(exit, FailExitModel, `the exit path classified ${text} as ${exit}: the live path must match it`);
  }
  assert.equal(verdictCauseWith(modelErrorVerdict(gateway502), null)[0], FailModelError);
});

test('TestOutageShapedModelTextsStayModelError', { timeout: 10_000 }, () => {
  for (const text of [
    '400: {"message":"The model request failed due to an upstream error.","type":"invalid_request_error"}',
    '400: The model request failed due to an upstream error.',
    '503 {"error":{"message":"The model is temporarily unavailable, please try again"}}',
    '500 {"error":{"message":"model inference failed: invalid response from backend"}}',
    gateway502,
    // a resolution word that does not sit next to the model's name
    'The model encountered an unknown error, please try again later',
    '500: model server returned unknown status',
    'model endpoint not found, retrying',
    'the model you requested was not found in the cache, retrying',
  ]) {
    assert.equal(verdictCauseWith(modelErrorVerdict(text), null)[0], FailModelError, `verdictCause(${text}) (an outage)`);
  }
  // the adjacent name-resolution forms switch at once
  for (const text of [
    'model "xyz" not found',
    'model xyz not found',
    'model x: not found',
    'unknown model xyz',
    '404 {"error":{"message":"unknown model: prov/xyz"}}',
    'The model `gpt-x` does not exist or you do not have access to it.',
    '{"error":{"code":"model_not_found"}}',
    'no such model: prov/xyz',
    'unsupported model prov/xyz',
  ]) {
    assert.equal(verdictCauseWith(modelErrorVerdict(text), null)[0], FailExitModel, `verdictCause(${text}) (an unresolvable model name)`);
  }
});

test('TestDecidedBackoffSchedule', { timeout: 10_000 }, () => {
  const a = (c: string): capsule.Attempt => ({ cause: CauseInfraFailure, failure_cause: c });
  const cases: [name: string, prior: capsule.Attempt[] | null, cause: string, wantMs: number][] = [
    ['first throttle', null, FailRateLimited, 1_000],
    ['first transient', null, FailUpstreamTransient, 1_000],
    ['a mixed transient streak', [a(FailRateLimited), a(FailUpstreamTransient)], FailRateLimited, 4_000],
    ['audit-only entries are skipped', [a(FailRateLimited), a(FailDaemonRestart), a(FailDriverRelaunch)], FailUpstreamTransient, 2_000],
    ['another cause ends the streak', [a(FailRateLimited), a(FailExitOther)], FailRateLimited, 1_000],
    ['model_error owes nothing', null, FailModelError, 0],
    ['an EWR owes nothing', [a(FailEndedWithoutResult)], FailEndedWithoutResult, 0],
    ['a timeout owes nothing', null, FailToolHung, 0],
    ['daemon_restart owes nothing', null, FailDaemonRestart, 0],
    ['a model-class exit owes nothing', null, FailExitModel, 0],
    ['exit_other owes nothing', null, FailExitOther, 0],
  ];
  for (const [name, prior, cause, want] of cases) assert.equal(decidedBackoff(prior, cause, ''), want, name);
  // G9FIX: the ladder is the dying candidate's own streak
  const on = (c: string, candidate: string): capsule.Attempt => ({ cause: CauseInfraFailure, failure_cause: c, candidate });
  assert.equal(decidedBackoff([on(FailRateLimited, 'pi:a'), on(FailRateLimited, 'pi:a')], FailRateLimited, 'pi:b'), 1_000);
  assert.equal(decidedBackoff([on(FailRateLimited, 'pi:a'), on(FailRateLimited, 'pi:b')], FailRateLimited, 'pi:b'), 2_000);
});

test('TestRetryOwedFromLedger', { timeout: 10_000 }, () => {
  const started = rfc(t0ms - 5 * MIN);
  const fail = (c: string): capsule.Attempt => ({ cause: CauseInfraFailure, failure_cause: c, started_at: started, interrupted_at: rfc(t0ms) });
  const audit = (c: string): capsule.Attempt => ({ cause: CauseInfraFailure, failure_cause: c, started_at: started, interrupted_at: rfc(t0ms + 5_000) });
  const onModel = (at: capsule.Attempt, cand: string): capsule.Attempt => ({ ...at, candidate: cand });
  const exec = (status: string, mut: ((st: capsule.Step) => void) | null, ...attempts: capsule.Attempt[]): capsule.Execution => {
    const st: capsule.Step = { status: capsule.StepInProgress, step_started_at: started, attempts };
    mut?.(st);
    return { workflow_status: status, current_step: 's', steps: { s: st } };
  };
  const at = (ms: number): Date => new Date(t0ms + ms);
  const tenRL = Array.from({ length: 10 }, () => fail(FailRateLimited));
  const cases: [name: string, x: capsule.Execution, now: Date, wantWait: number, wantCause: string][] = [
    ['first transient, 200ms in', exec(StatusRunning, null, fail(FailUpstreamTransient)), at(200), 800, FailUpstreamTransient],
    [
      'the third of a mixed streak: the 4s wait',
      exec(StatusRunning, null, fail(FailRateLimited), fail(FailUpstreamTransient), fail(FailRateLimited)),
      at(1_000),
      3_000,
      FailRateLimited,
    ],
    ['the cap', exec(StatusRunning, null, ...tenRL), at(0), 3 * MIN, FailRateLimited],
    ['a restart during the wait archived nothing new', exec(StatusRunning, null, fail(FailRateLimited), audit(FailDaemonRestart)), at(300), 700, FailRateLimited],
    ['the wait is over', exec(StatusRunning, null, fail(FailRateLimited)), at(2_000), 0, ''],
    ['a dispatch started since', exec(StatusRunning, (st) => void (st.step_started_at = rfc(t0ms + MIN)), fail(FailRateLimited)), at(10), 0, ''],
    ['a blocked workflow owes nothing', exec(StatusBlocked, null, fail(FailRateLimited)), at(0), 0, ''],
    ['a cause without a backoff', exec(StatusRunning, null, fail(FailModelError)), at(0), 0, ''],
    ['an EWR owes nothing', exec(StatusRunning, null, fail(FailEndedWithoutResult)), at(0), 0, ''],
    ['an accepted attempt is newest', exec(StatusRunning, null, fail(FailRateLimited), { cause: 'accepted', started_at: started }), at(0), 0, ''],
    ['no attempts', exec(StatusRunning, null), at(0), 0, ''],
    ['a clock behind the failure never waits longer than the backoff', exec(StatusRunning, null, fail(FailRateLimited)), at(-HOUR), 1_000, FailRateLimited],
    [
      'same candidate: owed',
      exec(StatusRunning, (st) => void (st.candidate = 'pi:a'), onModel(fail(FailRateLimited), 'pi:a')),
      at(200),
      800,
      FailRateLimited,
    ],
    [
      'the anchor moved (an owner list edit): nothing owed',
      exec(StatusRunning, (st) => void (st.candidate = 'pi:b'), onModel(fail(FailRateLimited), 'pi:a')),
      at(0),
      0,
      '',
    ],
    [
      'the owner continued after the death: a new era owes nothing',
      exec(StatusRunning, (st) => void (st.supervision = { resumed_at: rfc(t0ms + 10) }), fail(FailRateLimited)),
      at(20),
      0,
      '',
    ],
    [
      'a continue before the death leaves its wait owed',
      exec(StatusRunning, (st) => void (st.supervision = { resumed_at: rfc(t0ms - 10 * MIN) }), fail(FailRateLimited), fail(FailRateLimited)),
      at(200),
      1_800,
      FailRateLimited,
    ],
  ];
  for (const [name, x, now, wantWait, wantCause] of cases) {
    assert.deepEqual(retryOwed(x, now), [wantWait, wantCause], name);
  }
});

interface Successor {
  d: DriverCore;
  sp: FakeSpawner;
  log: EventLog;
  link: Link;
}

/**
 * Go restartEnv: a successor driver over an existing capsule (its execution.json and the predecessor's spawnN
 * dispatches): the daemon restarted, the clock reads now.
 */
async function restartEnv(dir: string, spawnN: number, now: Date, rec: WaitRecorder, ...script: FakeEntry[]): Promise<Successor> {
  const sp = new FakeSpawner(script);
  const log = new EventLog();
  const link = new Link('wi_run');
  const d = await newDriver({
    wi: { id: 'wi_run', capsuleDir: dir, bundleName: 'b' },
    execPath: join(dir, capsule.ExecutionJSON),
    workflow: testLane(4, spec('s')),
    spawner: sp,
    log,
    link,
    compose: async () => new Map([['s', ['pi:a', 'pi:b']]]),
    interrupted: { detail: FailDaemonRestart },
    spawnN,
    now: () => now,
    sleep: rec.sleep,
  });
  return { d, sp, log, link };
}

/**
 * Go diesDuringWait: a driver whose dispatches all die by a throttle until the signal aborts inside the last
 * death's backoff (the daemon died mid-wait): no step_start may land after the failure write. Answers the env (the
 * caller cleans it up) and the dispatch count.
 */
async function diesDuringWait(t0: Date, deaths: number): Promise<[env: Env, n: number]> {
  const ctl = new AbortController();
  const rec = new WaitRecorder((n) => {
    if (n === deaths - 1) ctl.abort();
  });
  const env = await chainEnvWith(
    (c) => {
      c.sleep = rec.sleep;
      c.now = () => t0;
    },
    's',
    'a',
    'b',
  );
  try {
    for (let i = 0; i < deaths; i++) env.sp.script.push(throttle429());
    await assert.rejects(run(env.d, ctl.signal), 'run must end on the signal aborted during the backoff');
    const st = (await execOf(env)).steps!.s!;
    const last = (st.attempts ?? []).at(-1)!;
    assert.ok(
      Number(st.dispatch ?? 0) === 0 && last.failure_cause === FailRateLimited && last.started_at === st.step_started_at,
      `a step_start landed after the interrupted backoff: dispatch=${st.dispatch} last=${JSON.stringify(last)} started=${st.step_started_at}`,
    );
    return [env, deaths];
  } catch (err) {
    await env.cleanup();
    throw err;
  }
}

test('TestRestartHonoursOwedRetryAndResumes', T, async () => {
  const t0 = new Date(t0ms);
  const [env, n] = await diesDuringWait(t0, 1);
  try {
    const rec = new WaitRecorder();
    const now = new Date(t0ms + 300);
    const left = 700;
    const { d, sp, log, link } = await restartEnv(env.dir, n, now, rec, done());
    assert.deepEqual(retryOwed(snapshot(d), now), [left, FailRateLimited], 'RetryOwed after the restart');
    await run(d, bg());
    assert.deepEqual(rec.got(), [left], 'the successor waits the remaining 700ms');
    const ev = log.entries.filter((e) => e.kind === 'retry_wait');
    assert.equal(ev.length, 1);
    assert.deepEqual([ev[0]!.body.cause, ev[0]!.body.wait_ms], [FailRateLimited, 700]);
    let decl: StepRetryWait | null = null;
    for (const f of link.facts.drain()) if (f.kind === 'step_retry_wait') decl = f;
    assert.ok(decl !== null && decl.until?.getTime() === now.getTime() + left, `step_retry_wait fact ${JSON.stringify(decl)}`);
    assert.equal(sp.dispatched().length, 1, 'dispatches after the restart');
    const s = sp.spawns[0]!;
    assert.ok(s.model === 'a' && s.resume && !s.fresh, `the successor dispatched ${JSON.stringify(s)}, want a resume of a`);
  } finally {
    await env.cleanup();
  }
});

test('TestRestartAfterModelErrorSwitchesAtOnce', T, async () => {
  const env = await runEnv([spec('s')]); // only for its temp dir
  try {
    const started = (ms: number): string => rfc(t0ms + ms);
    const x: capsule.Execution = {
      capsule_id: 'cap_wi_run',
      work_item_id: 'wi_run',
      workflow_status: StatusRunning,
      current_step: 's',
      version: 7,
      steps: {
        s: {
          status: capsule.StepInProgress,
          candidate: 'pi:b',
          step_started_at: started(-2 * MIN),
          attempts: [
            {
              cause: CauseInfraFailure,
              failure_cause: FailModelError,
              attempt_seq: 1,
              started_at: started(-2 * MIN),
              interrupted_at: started(0),
              candidate: 'pi:a',
            },
          ],
          supervision: { next_dispatch: capsule.NextDispatchFresh },
        },
      },
    };
    const path = join(env.dir, capsule.ExecutionJSON);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(x, null, 2));
    const now = new Date(t0ms + 20_000);
    assert.equal(retryOwed(x, now)[0], 0, 'RetryOwed after a decided switch');
    const rec = new WaitRecorder();
    const { d, sp, log } = await restartEnv(env.dir, 1, now, rec, done());
    await run(d, bg());
    assert.deepEqual(rec.got(), [], 'the successor waits nothing: the next dispatch is a switch');
    assert.equal(log.count('retry_wait'), 0);
    const s = sp.spawns[0]!;
    assert.ok(s.model === 'b' && s.fresh, `the successor dispatched ${JSON.stringify(s)}, want a fresh dispatch of b`);
  } finally {
    await env.cleanup();
  }
});

test('TestRestartLongAfterTheWaitDoesNotWait', T, async () => {
  const [env, n] = await diesDuringWait(new Date(t0ms), 1);
  try {
    const rec = new WaitRecorder();
    const { d, sp } = await restartEnv(env.dir, n, new Date(t0ms + 5 * MIN), rec, done());
    await run(d, bg());
    assert.deepEqual(rec.got(), [], 'the wait already ran out');
    const s = sp.spawns[0]!;
    assert.ok(s.model === 'a' && s.resume, `dispatched ${JSON.stringify(s)}, want a resume of a`);
  } finally {
    await env.cleanup();
  }
});

test('TestOwnerResumeWaivesTheOwedRetry', T, async () => {
  const rec = new WaitRecorder();
  const env = await chainEnvWith((c) => void (c.sleep = rec.sleep), 's', 'a');
  try {
    env.sp.script = [throttle429(), { hold: true }, done()];
    const feeding = (async () => {
      await waitUntil('dispatch 2', () => env.sp.spawns.length >= 2);
      const sp = env.sp.spawns[1]!;
      env.link.verdict({ kind: 'step_dead', step: sp.stepID ?? '', spawnN: sp.spawnN ?? 0, cause: 'model_error', evidence: 'error turn', turnError: gateway502 });
    })();
    await run(env.d, bg());
    await feeding;
    const x = await execOf(env);
    assert.equal(x.workflow_status, StatusBlocked, 'blocked (no candidate left)');
    assert.equal(retryOwed(x, new Date())[0], 0, 'a blocked step shows no pending retry');
    await resumeCurrent(env.d);
    const after = await execOf(env);
    assert.ok((after.steps!.s!.supervision?.resumed_at ?? '') !== '', "the owner's continue must persist its stamp");
    assert.equal(retryOwed(after, new Date())[0], 0, "the ledger owes nothing after the owner's continue");
    const rrec = new WaitRecorder();
    const s2 = await restartEnv(env.d.wi.capsuleDir, 2, new Date(), rrec, done());
    await run(s2.d, bg());
    assert.deepEqual(rrec.got(), [], "the successor after the owner's continue waits nothing");
    assert.equal(s2.sp.dispatched().length, 1, 'successor dispatches');
  } finally {
    await env.cleanup();
  }
});

test('TestOwnerContinueStartsFreshStreaks', T, async () => {
  const env = await runEnv([spec('s')]);
  try {
    env.sp.script = [ewrEntry(), ewrEntry(), ewrEntry(), ewrEntry(), done()];
    await run(env.d, bg());
    assert.equal((await execOf(env)).workflow_status, StatusBlocked, 'blocked by the third EWR');
    await resumeCurrent(env.d);
    await run(env.d, bg());
    const fails = failed(env);
    assert.equal(fails.length, 4, JSON.stringify(fails));
    assert.deepEqual(
      [fails[3]!.disposition, fails[3]!.next_dispatch, fails[3]!.failure_count],
      ['retry_same_model', 'resume', 1],
      'the post-continue step_failed is a resumed, once-counted retry',
    );
    assert.equal((await execOf(env)).workflow_status, StatusCompleted);
  } finally {
    await env.cleanup();
  }
});

test('TestListEditThenResumeSwitchesAfterABlock', T, async () => {
  const rec = new WaitRecorder();
  let list = ['pi:a'];
  // Go listEditEnv: the dispatch-time candidate list is read from list (an owner edit between dispatches changes it)
  const env = await runEnv([spec('s')], (c) => {
    c.sleep = rec.sleep;
    c.compose = async () => new Map([['s', list]]);
  });
  try {
    env.sp.script = [{ hold: true }, done()];
    const feeding = feedVerdicts(env, [gateway502]);
    await run(env.d, bg());
    await feeding;
    const x = await execOf(env);
    assert.equal(x.workflow_status, StatusBlocked);
    assert.ok((x.blocked_reason ?? '').startsWith(NoUsableModelBlockPrefix), x.blocked_reason);
    list = ['pi:a', 'pi:b']; // the owner edits the list ...
    await resumeCurrent(env.d); // ... and continues
    await run(env.d, bg());
    assert.deepEqual(models(env), ['a', 'b'], "the edited list's next candidate runs at once");
    assert.equal((await execOf(env)).workflow_status, StatusCompleted, 'completed on b');
  } finally {
    await env.cleanup();
  }
});
