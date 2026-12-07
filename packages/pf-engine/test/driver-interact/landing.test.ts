// landing.go's tests (polyforge#286 dev.29 D2d; Go: internal/polyforge/driver/landing_lock_test.go,
// landing_lock_events_test.go): the interval's lease is taken before a dispatch inside it and released outside it;
// an ask of a non-gate step releases it and re-enters at the enter step, a gate's ask resumes in place, an ask on the
// enter step holds again without a rewind; the events carry the cycle, the keys and a controlled reason, never the
// raw error. The station's manager is a fake (K0 driver.IntervalLeases; E4 implements it). The whole-Run landing
// tests (interval and release, loss, exit, gate fail, cancel, skipped exit, renew loss, enter before the first
// dispatch …) and TestLandingLockEventContract's Run wait for D2c's loop; their per-call halves are here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capsule } from '@polyforge/pf-core';
import { marshal, go } from '@polyforge/pf-core/contract';
import type { driver } from '../../src/seams/index.ts';
import { agentRewindCount, transition, type DriverCore, type StepSpec, type Workflow } from '../../src/driver/state/index.ts';
import { newDriver, resumeCurrent, run } from '../../src/driver/loop/index.ts';
import { Link } from '../../src/supervise/index.ts';
import { join } from 'node:path';
import {
  EvLeaseGranted,
  EvLeaseLost,
  EvLeaseQueued,
  EvLeaseReleased,
  EvLeaseRenewFailed,
  emitLeaseLoss,
  ensureLease,
  inLeaseInterval,
  leaseEventKeys,
  leaseInfo,
  releaseLease,
  releaseLeaseForAsk,
  watchLease,
} from '../../src/driver/interact/index.ts';
import { EventLog, needs, readExec, rfc, spec, tempDir, testEnv, testLane, waitUntil, type TestEnv } from './helpers.ts';
import { FakeSpawner, done, gateFAIL, type FakeEntry } from './runkit.ts';

const gate = needs('D2c');
import type { TestContext } from 'node:test';

/** Go: fakeLander — the station's manager and its one lease group. */
class FakeLander implements driver.IntervalLeases, driver.IntervalLease, driver.LeaseCycleInfo {
  holds = 0;
  releases = 0;
  lost: Error | null = null;
  sticky = false;
  losings = 0;
  queued = false;
  held = false;
  keyList: driver.LeaseKey[] = [];
  cycleN = 0;
  cycleID = '';
  async hold(_s: AbortSignal, _wi: string, _dir: string, _repos: string[], queued: (q: driver.LeaseQueue) => void): Promise<driver.IntervalLease> {
    this.holds++;
    this.cycleN++;
    this.cycleID = 'lc_test_' + String(this.cycleN);
    this.held = true;
    if (this.queued) {
      // Go's fake announces one queue observation: the first key's, or position 3 with no key
      const q: driver.LeaseQueue = { repo: '', branch: '', position: 3, since: new Date(), cycle: this.cycleID };
      const k = this.keyList[0];
      if (k) Object.assign(q, { repo: k.repo, branch: k.branch, position: k.position });
      queued(q);
    }
    return this;
  }
  cycle(): string {
    return this.cycleID;
  }
  keys(): driver.LeaseKey[] {
    return [...this.keyList];
  }
  err(): Error | null {
    const e = this.lost;
    this.losings++;
    if (!this.sticky || this.losings > 2) this.lost = null;
    return e;
  }
  async check(): Promise<void> {
    const e = this.err();
    if (e) throw e;
  }
  release(): void {
    if (this.held) this.releases++;
    this.held = false;
  }
  /** Go: lose / loseSticky / clear. */
  lose(err: Error): void {
    this.lost = err;
  }
  loseSticky(err: Error): void {
    this.lost = err;
    this.sticky = true;
  }
  clear(): void {
    this.lost = null;
    this.sticky = false;
  }
}

/** Go: landingEnv — wi_land over a temp capsule, the lane's interval [enter, exit], the fake manager. */
async function landingEnv(t: TestContext, enter: string, exit: string, ...steps: StepSpec[]): Promise<TestEnv & { fl: FakeLander }> {
  const fl = new FakeLander();
  const wf = testLane(4, ...steps);
  wf.lockInterval = { enter, exit };
  const e = await testEnv(t, [], { intervalLeases: fl }, { workflow: wf, wiID: 'wi_land' });
  return { ...e, fl };
}

test('TestLandingAskReleasesAndReenters', { timeout: 20_000, skip: needs('D2c') }, async (t) => {
  const { d, fl } = await landingEnv(t, 'sync', 'publish', spec('build'), spec('sync'), spec('merge'), spec('publish'));
  await transition(d, { kind: 'init', spawnN: d.spawnN });
  d.leaseHold = fl;
  fl.held = true;
  await releaseLeaseForAsk(d, 'merge');
  assert.equal(fl.releases, 1, 'the ask released once');
  assert.equal(await ensureLease(d, AbortSignal.timeout(5000), 'merge'), true, 'the re-entry is a rewind');
  const ex = await readExec(d.execPath);
  assert.equal(ex.current_step, 'sync', 'after the ask the position is the enter step');
  assert.deepEqual(
    (ex.rewind_stats?.rewinds ?? []).map((r) => r.class),
    [capsule.RewindLockCycle],
    'one landing record',
  );
});

test('TestLandingGateAskResumesInPlace', { timeout: 20_000, skip: needs('D2c') }, async (t) => {
  const { d, fl } = await landingEnv(t, 'sync', 'merge', spec('sync'), { id: 'merge', gate: true });
  await transition(d, { kind: 'init', spawnN: d.spawnN });
  d.leaseHold = fl;
  fl.held = true;
  await releaseLeaseForAsk(d, 'merge');
  assert.equal((await readExec(d.execPath)).lease_reentry ?? '', '', 'a gate ask writes no re-entry marker');
  assert.equal(fl.releases, 1);
  assert.equal(d.leaseReentry, false);
});

test('TestLandingAskOnEnterHoldsAgain', { timeout: 20_000, skip: needs('D2c') }, async (t) => {
  const { d, fl } = await landingEnv(t, 'sync', 'verification', spec('sync'), spec('verification'));
  await transition(d, { kind: 'init', spawnN: d.spawnN });
  d.leaseHold = fl;
  fl.held = true;
  await releaseLeaseForAsk(d, 'sync');
  assert.equal(fl.releases, 1);
  assert.equal(await ensureLease(d, AbortSignal.timeout(5000), 'sync'), false, 'the enter re-entry holds, not rewinds');
  assert.equal(fl.held, true, 'the re-entered enter step holds the lease');
  assert.equal(fl.holds, 1);
});

test('the lease events: queued once per key and cycle, granted with the keys, the loss pair with a controlled reason', { timeout: 20_000, skip: needs('D2c') }, async (t) => {
  const { d, log, fl } = await landingEnv(t, 'sync', 'publish', spec('build'), spec('sync'), spec('merge'), spec('publish'), spec('after'));
  await transition(d, { kind: 'init', spawnN: d.spawnN });
  fl.queued = true;
  fl.keyList = [
    { repo: 'github.com/o/app', branch: 'epic/245', position: 3, since: null, queuedMs: 1200 },
    { repo: 'github.com/o/lib', branch: 'epic/245', position: 1, since: null, queuedMs: 0 },
  ];
  const signal = AbortSignal.timeout(10_000);
  assert.equal(await ensureLease(d, signal, 'sync'), false);
  assert.equal(await ensureLease(d, signal, 'merge'), false, 'held: nothing to do');
  fl.lost = new Error('renewing github.com/o/app: HTTP 503 token=TOKEN_SENTINEL');
  // the loss re-enters at sync: a rewind to the enter step, then the second cycle's hold
  assert.equal(await ensureLease(d, signal, 'merge'), true);
  assert.equal(await ensureLease(d, signal, 'sync'), false);

  const granted = log.of(EvLeaseGranted).map((e) => e.body);
  assert.equal(granted.length, 2, 'one granted per cycle');
  granted.forEach((b, i) => {
    assert.ok(b.cycle_id, `granted ${i} names its cycle`);
    assert.equal(b.reason, 'granted');
    assert.equal(b.requeue_count, i);
    assert.deepEqual(b.keys, [
      { repo: 'github.com/o/app', branch: 'epic/245', position: 3, queued_ms: 1200 },
      { repo: 'github.com/o/lib', branch: 'epic/245', position: 1, queued_ms: 0 },
    ]);
    assert.deepEqual([b.position, b.queued_ms], [3, 1200]);
  });
  const byCycle = new Map<string, Set<string>>();
  for (const { body } of log.of(EvLeaseQueued)) {
    assert.deepEqual([body.reason, body.step], ['waiting', 'sync']);
    const keys = body.keys as { repo: string }[];
    assert.equal(keys.length, 1);
    const set = byCycle.get(body.cycle_id as string) ?? new Set();
    assert.ok(!set.has(keys[0]!.repo), 'queued once per key and cycle');
    set.add(keys[0]!.repo);
    byCycle.set(body.cycle_id as string, set);
  }
  assert.equal(byCycle.size, 2);
  for (const keys of byCycle.values()) assert.deepEqual([...keys].sort(), ['github.com/o/app', 'github.com/o/lib']);
  const renew = log.of(EvLeaseRenewFailed);
  assert.equal(renew.length, 1);
  assert.equal(renew[0]!.body.reason, 'renew_failed');
  assert.ok(renew[0]!.body.cycle_id);
  assert.deepEqual(
    log.of(EvLeaseLost).map((e) => e.body.reason),
    ['lost'],
  );
  const raw = marshal(go.any, log.events);
  assert.ok(!raw.includes('TOKEN_SENTINEL') && !raw.includes('error') && !raw.includes('token'), `an event leaked the raw error or a token: ${raw}`);
});

test('a step outside the interval holds nothing and releases what is held; a lane without one never holds', { timeout: 20_000 }, async (t) => {
  const { d, log, fl } = await landingEnv(t, 'sync', 'merge', spec('build'), spec('sync'), spec('merge'), spec('after'));
  const signal = AbortSignal.timeout(5000);
  assert.equal(inLeaseInterval(d, 'build'), false);
  assert.equal(inLeaseInterval(d, 'sync'), true);
  assert.equal(inLeaseInterval(d, 'merge'), true);
  assert.equal(await ensureLease(d, signal, 'build'), false);
  assert.equal(fl.holds, 0, 'outside the interval takes none');
  d.leaseHold = fl;
  fl.held = true;
  d.leaseHolds = 1;
  assert.equal(await ensureLease(d, signal, 'after'), false);
  assert.equal(fl.releases, 1);
  assert.equal(d.leaseHold, null);
  assert.deepEqual(log.of(EvLeaseReleased)[0]!.body, { reason: 'left the landing-lock interval', requeue_count: 0 });
  // a lane without an interval
  const plain = await testEnv(t, [spec('a')], { intervalLeases: fl });
  assert.equal(await ensureLease(plain.d, signal, 'a'), false);
  assert.equal(plain.log.count(EvLeaseReleased), 0, 'nothing held, nothing released');
});

test('releaseLease and emitLeaseLoss name the cycle and the keys; leaseInfo falls back for a manager without them', { timeout: 10_000 }, async (t) => {
  const { d, log, fl } = await landingEnv(t, 'a', 'b', spec('a'), spec('b'));
  fl.cycleID = 'lc_9';
  fl.keyList = [{ repo: 'r', branch: 'main', position: 1, since: new Date(Date.UTC(2026, 10, 1)), queuedMs: 5 }];
  d.leaseHold = fl;
  fl.held = true;
  d.leaseHolds = 3;
  await emitLeaseLoss(d, 'a');
  await releaseLease(d, 'lost');
  await releaseLease(d, 'again'); // idempotent: nothing held
  const keys = [{ repo: 'r', branch: 'main', position: 1, queued_ms: 5, since: '2026-11-01T00:00:00Z' }];
  assert.deepEqual(log.events, [
    { kind: EvLeaseRenewFailed, body: { step: 'a', requeue_count: 2, cycle_id: 'lc_9', keys, reason: 'renew_failed' } },
    { kind: EvLeaseLost, body: { step: 'a', requeue_count: 2, cycle_id: 'lc_9', keys, reason: 'lost' } },
    { kind: EvLeaseReleased, body: { reason: 'lost', requeue_count: 2, cycle_id: 'lc_9', keys } },
  ]);
  const bare: driver.IntervalLease = { err: () => null, check: async () => {}, release: () => {} };
  assert.deepEqual(leaseInfo(bare, 'wi#1'), ['wi#1', null]);
  assert.deepEqual(leaseEventKeys(null), []);
});

test('watchLease terminates the dispatch once the lease is lost, and stops with the dispatch', { timeout: 10_000 }, async (t) => {
  const { d } = await testEnv(t, [spec('a')]);
  let terminated = 0;
  const run: driver.StepRun = { wait: () => new Promise(() => {}), terminate: async () => void terminated++ };
  const lease = { lost: false, err: () => (lease.lost ? new Error('x') : null), check: async () => {}, release: () => {} };
  const stop = new AbortController();
  const watching = watchLease(d, run, lease, stop.signal);
  setTimeout(() => (lease.lost = true), 50);
  await watching;
  assert.equal(terminated, 1);
  const stop2 = new AbortController();
  const w2 = watchLease(d, run, null, stop2.signal);
  stop2.abort();
  await w2;
  assert.equal(terminated, 1, 'a stopped watch terminates nothing');
});

// ---------------------------------------------------------------------------
// The whole-Run landing tests: D2c's newDriver and run over the fake spawner (runkit.ts) and the fake manager.

interface RunLanding {
  d: DriverCore;
  sp: FakeSpawner;
  log: EventLog;
  fl: FakeLander;
  dir: string;
}

/** Go: landingEnv / landingEnvAt over newDriver (the interval set on the lane unless enter is ''). */
async function runLanding(
  t: TestContext,
  enter: string,
  exit: string,
  steps: StepSpec[],
  opts: { dir?: string; wf?: Workflow; wiID?: string; link?: Link } = {},
): Promise<RunLanding> {
  const dir = opts.dir ?? (await tempDir(t));
  const sp = new FakeSpawner([]);
  const log = new EventLog();
  const fl = new FakeLander();
  const wf = opts.wf ?? testLane(4, ...steps);
  if (enter !== '') wf.lockInterval = { enter, exit };
  const d = await newDriver({
    wi: { id: opts.wiID ?? 'wi_land', capsuleDir: dir, bundleName: 'b' },
    execPath: join(dir, capsule.ExecutionJSON),
    workflow: wf,
    spawner: sp,
    log: log.logger,
    intervalLeases: fl,
    link: opts.link ?? null,
    sleep: async () => {},
  });
  return { d, sp, log, fl, dir };
}

const sig = (): AbortSignal => AbortSignal.timeout(20_000);
const landingRewinds = (x: capsule.Execution): capsule.RewindRecord[] =>
  (x.rewind_stats?.rewinds ?? []).filter((r) => r.class === capsule.RewindLockCycle);
const incomplete = (): FakeEntry => ({ res: { handoff: { status: 'blocked', reason: 'build dependency unavailable' } } });
const failing = (reason: string): FakeEntry => ({ res: { handoff: { status: 'fail', reason } } });
const gateTo = (id: string, target: string): StepSpec => ({ id, gate: true, onFail: { target } });

test('TestLandingLockIntervalAndRelease', { timeout: 30_000, skip: gate }, async (t) => {
  const { d, sp, fl } = await runLanding(t, 'sync', 'merge', [spec('build'), spec('sync'), spec('merge'), spec('after')]);
  sp.script = [done(), done(), done(), done()];
  await run(d, sig());
  assert.ok(fl.holds === 1 && fl.releases >= 1, `holds ${fl.holds} releases ${fl.releases}`);
  assert.equal(sp.spawns.length, 4);
});

test('TestLandingLockQueueWaitAnnounced', { timeout: 30_000, skip: gate }, async (t) => {
  const { d, sp, fl, log } = await runLanding(t, 'sync', 'merge', [spec('build'), spec('sync'), spec('merge')]);
  fl.queued = true;
  sp.script = [done(), done(), done()];
  await run(d, sig());
  assert.ok(log.of(EvLeaseQueued).some((e) => e.body.step === 'sync'), 'queued for the enter step');
  assert.ok(log.of(EvLeaseGranted).some((e) => e.body.step === 'sync'), 'granted for the enter step');
  assert.equal(Number((await readExec(d.execPath)).rewind_stats?.count ?? 0), 0, 'waiting charges no rewind');
});

test('TestLandingLossReentersAtEnter', { timeout: 30_000, skip: gate }, async (t) => {
  const { d, sp, fl } = await runLanding(t, 'sync', 'publish', [spec('build'), spec('sync'), spec('merge'), spec('publish'), spec('after')]);
  sp.script = [done(), done(), { ...done(), act: () => fl.lose(new Error('the landing lease was lost')) }, done(), done(), done(), done()];
  await run(d, sig());
  const x = await readExec(d.execPath);
  assert.deepEqual(
    landingRewinds(x).map((r) => r.to_step),
    ['sync'],
  );
  assert.equal(agentRewindCount(x.rewind_stats?.rewinds ?? null), 0, 'the landing re-entry is charged to nothing');
  assert.ok(fl.holds >= 2, 'the group re-taken after the loss');
  assert.equal(x.workflow_status, 'completed');
});

test('TestLandingOutsideIntervalTakesNone', { timeout: 30_000, skip: gate }, async (t) => {
  const a = await runLanding(t, '', '', [spec('a'), spec('b')], { wiID: 'wi_nolease' });
  a.sp.script = [done(), done()];
  await run(a.d, sig());
  assert.equal(a.fl.holds, 0, 'a lane without an interval takes no lease');
  const b = await runLanding(t, 'sync', 'merge', [spec('build'), spec('sync'), spec('merge')]);
  b.sp.script = [done(), done(), done()];
  await run(b.d, sig());
  assert.equal(b.fl.holds, 1, 'one taken at sync only');
});

test('TestLandingExitReleasesBeforeNextStep', { timeout: 30_000, skip: gate }, async (t) => {
  const { d, sp, fl } = await runLanding(t, 'sync', 'merge', [spec('build'), spec('sync'), spec('merge'), spec('after')]);
  const errs: string[] = [];
  sp.script = [done(), done(), done(), { ...done(), act: () => void (fl.held && errs.push('the after step dispatched under the interval lease')) }];
  await run(d, sig());
  assert.deepEqual(errs, []);
  assert.equal(fl.releases, 1);
});

test('TestLandingGateFailReleases', { timeout: 30_000, skip: gate }, async (t) => {
  const { d, sp, fl } = await runLanding(t, 'sync', 'merge', [spec('build'), spec('sync'), gateTo('merge', 'build')]);
  const errs: string[] = [];
  sp.script = [done(), done(), gateFAIL(), { ...done(), act: () => void (fl.held && errs.push('the on_fail target dispatched under the lease')) }, done(), done()];
  await run(d, sig());
  assert.deepEqual(errs, []);
  assert.equal(agentRewindCount((await readExec(d.execPath)).rewind_stats?.rewinds ?? null), 1, 'the FAIL charged once');
});

test('TestLandingLaterGateFailChargedAfterLoss', { timeout: 30_000, skip: gate }, async (t) => {
  const { d, sp, fl } = await runLanding(t, 'sync', 'verification', [spec('build'), spec('sync'), gateTo('verification', 'build')]);
  sp.script = [
    { ...done(), act: () => fl.loseSticky(new Error('the landing lock was lost (renewing app)')) },
    { ...done(), hold: true },
    { ...done(), act: () => fl.clear() },
    failing('the landing lock test case failed'),
    done(),
    done(),
    done(),
  ];
  await run(d, sig());
  const r = (await readExec(d.execPath)).rewind_stats?.rewinds ?? [];
  assert.equal(r.length, 1, 'only the verification FAIL');
  assert.deepEqual([r[0]!.to_step, r[0]!.class, r[0]!.gate], ['build', capsule.RewindCharged, 'verification']);
  assert.equal(agentRewindCount(r), 1);
});

test("a gate's own blocked hand-off inside the interval resumes that gate in place, with no re-entry", { timeout: 30_000, skip: gate }, async (t) => {
  const steps = [spec('build'), spec('sync'), gateTo('merge', 'sync')];
  const first = await runLanding(t, 'sync', 'merge', steps);
  first.sp.script = [done(), done(), incomplete()];
  await run(first.d, sig());
  let x = await readExec(first.d.execPath);
  assert.deepEqual([x.workflow_status, x.lease_reentry ?? ''], ['blocked', ''], 'blocked at the merge gate, no marker');
  const second = await runLanding(t, 'sync', 'merge', steps, { dir: first.dir });
  second.sp.script = [done()];
  await resumeCurrent(second.d);
  await run(second.d, sig());
  x = await readExec(first.d.execPath);
  assert.deepEqual(landingRewinds(x), [], 'the gate resumed in place: no re-entry at sync');
  assert.equal(second.sp.spawns[0]?.stepID, 'merge');
  assert.equal(x.workflow_status, 'completed');
});

test('TestLandingBlockedResumeReentersEnter', { timeout: 30_000, skip: gate }, async (t) => {
  const steps = [spec('build'), spec('sync'), spec('merge')];
  const first = await runLanding(t, 'sync', 'merge', steps);
  first.sp.script = [done(), done(), incomplete()];
  await run(first.d, sig());
  let x = await readExec(first.d.execPath);
  assert.deepEqual([x.workflow_status, x.lease_reentry], ['blocked', 'sync'], 'blocked at merge with the marker');
  const second = await runLanding(t, 'sync', 'merge', steps, { dir: first.dir });
  second.sp.script = [done(), done()];
  await resumeCurrent(second.d);
  await run(second.d, sig());
  x = await readExec(first.d.execPath);
  assert.deepEqual(
    landingRewinds(x).map((r) => r.to_step),
    ['sync'],
  );
  assert.equal(x.workflow_status, 'completed');
});

test('TestLandingGateFailOutsideIntervalStaysCharged', { timeout: 30_000, skip: gate }, async (t) => {
  const { d, sp } = await runLanding(t, 'sync', 'merge', [spec('build'), gateTo('review', 'build'), spec('sync'), spec('merge')]);
  sp.script = [done(), failing('the landing lock was lost (renewing app)'), done(), done(), done()];
  await run(d, sig());
  const r = (await readExec(d.execPath)).rewind_stats?.rewinds ?? [];
  assert.deepEqual(
    r.map((x) => [x.to_step, x.class]),
    [['build', capsule.RewindCharged]],
  );
});

test('TestLandingVerificationFailReturnsToBuild', { timeout: 30_000, skip: gate }, async (t) => {
  const { d, sp } = await runLanding(t, 'sync', 'merge', [spec('build'), spec('sync'), gateTo('verification', 'build'), spec('merge')]);
  sp.script = [done(), done(), failing('the landing lock test case failed'), done(), done(), done(), done()];
  await run(d, sig());
  const r = (await readExec(d.execPath)).rewind_stats?.rewinds ?? [];
  assert.deepEqual(
    r.map((x) => [x.to_step, x.class]),
    [['build', capsule.RewindCharged]],
  );
});

test('TestLandingCancelReleases', { timeout: 30_000, skip: gate }, async (t) => {
  const { d, sp, fl } = await runLanding(t, 'sync', 'merge', [spec('build'), spec('sync'), spec('merge')]);
  sp.script = [done(), { hold: true }];
  const ac = new AbortController();
  const running = run(d, ac.signal).catch(() => undefined);
  await waitUntil('the interval lease held', () => fl.held);
  ac.abort();
  await running;
  assert.equal(fl.held, false, 'the lease stayed held after the cancel');
  assert.equal(fl.releases, 1);
});

test('TestLandingSkippedExitReleases', { timeout: 30_000, skip: gate }, async (t) => {
  const wf = testLane(4, spec('build'), spec('sync'), { id: 'merge', skippable: true }, spec('after')).withSkipped(['merge']);
  const { d, sp, fl } = await runLanding(t, 'sync', 'merge', [], { wf, wiID: 'wi_skip' });
  const errs: string[] = [];
  sp.script = [done(), done(), { ...done(), act: () => void (fl.held && errs.push('the after step dispatched under the skipped interval\'s lease')) }];
  await run(d, sig());
  assert.deepEqual(errs, []);
  assert.equal(fl.releases, 1);
});

test('TestLandingQueueFactReachesSupervisor', { timeout: 30_000, skip: gate }, async (t) => {
  const link = new Link('wi_q');
  const { d, sp, fl } = await runLanding(t, 'sync', 'merge', [spec('sync'), spec('merge')], { wiID: 'wi_q', link });
  fl.queued = true;
  sp.script = [done(), done()];
  await run(d, sig());
  assert.ok(
    link.facts.drain().some((f) => f.kind === 'step_queued' && f.step === 'sync'),
    'a StepQueued fact reached the supervisor for the waiting enter step',
  );
});

test('TestLandingRenewLossStopsDispatch', { timeout: 30_000, skip: gate }, async (t) => {
  const { d, sp, fl } = await runLanding(t, 'sync', 'merge', [spec('build'), spec('sync'), spec('merge')]);
  sp.script = [
    { ...done(), act: () => fl.loseSticky(new Error('the landing lock was lost (renewing app)')) },
    { ...done(), hold: true },
    { ...done(), act: () => fl.clear() },
    done(),
  ];
  await run(d, sig());
  assert.equal(agentRewindCount((await readExec(d.execPath)).rewind_stats?.rewinds ?? null), 0, 'the lost lease charged to nothing');
  assert.equal(fl.holds, 2, 'the original and the re-entry hold');
});

test('TestLandingEnterBeforeFirstDispatch', { timeout: 30_000, skip: gate }, async (t) => {
  const { d, sp, fl } = await runLanding(t, 'sync', 'merge', [spec('build'), spec('sync'), spec('merge')]);
  const at: Record<string, number> = { build: 0, sync: 0, merge: 0 };
  const mark = (step: string) => () => void (fl.held && at[step]!++);
  sp.script = [
    { ...done(), act: mark('build') },
    { ...done(), act: mark('sync') },
    { ...done(), act: mark('merge') },
  ];
  await run(d, sig());
  assert.deepEqual(at, { build: 0, sync: 1, merge: 1 }, 'held at dispatch');
});

test('TestLandingLossDuringEnterHoldsAgain', { timeout: 30_000, skip: gate }, async (t) => {
  const { d, sp, fl } = await runLanding(t, 'sync', 'verification', [spec('build'), spec('sync'), spec('verification')]);
  const errs: string[] = [];
  sp.script = [
    { ...done(), act: () => fl.loseSticky(new Error('the landing lock was lost in sync')) },
    { ...done(), hold: true },
    {
      ...done(),
      act: () => {
        if (!fl.held) errs.push('the re-entered enter step dispatched without holding the lease');
        fl.clear();
      },
    },
    done(),
  ];
  await run(d, sig());
  assert.deepEqual(errs, []);
  assert.equal(fl.holds, 2, 'the initial and the re-entry hold');
});

test('TestLandingLockEventContract', { timeout: 30_000, skip: gate }, async (t) => {
  const { d, sp, fl, log } = await runLanding(t, 'sync', 'publish', [spec('build'), spec('sync'), spec('merge'), spec('publish'), spec('after')]);
  fl.queued = true;
  fl.keyList = [
    { repo: 'github.com/o/app', branch: 'epic/245', position: 3, since: null, queuedMs: 1200 },
    { repo: 'github.com/o/lib', branch: 'epic/245', position: 1, since: null, queuedMs: 0 },
  ];
  sp.script = [
    done(),
    done(),
    { ...done(), act: () => fl.lose(new Error('renewing github.com/o/app: HTTP 503 token=TOKEN_SENTINEL')) },
    done(),
    done(),
    done(),
    done(),
  ];
  await run(d, sig());
  const granted = log.of(EvLeaseGranted).map((e) => e.body);
  assert.equal(granted.length, 2, 'one granted per cycle');
  granted.forEach((b, i) => {
    assert.ok(b.cycle_id, `granted ${i} names its non-secret cycle`);
    assert.deepEqual([b.reason, b.requeue_count], ['granted', i]);
    const keys = b.keys as Record<string, unknown>[];
    assert.equal(keys.length, 2);
    assert.deepEqual([keys[0]!.repo, keys[0]!.branch, keys[0]!.position, keys[0]!.queued_ms], ['github.com/o/app', 'epic/245', 3, 1200]);
    assert.deepEqual([keys[1]!.repo, keys[1]!.queued_ms], ['github.com/o/lib', 0]);
  });
  const byCycle = new Map<string, Set<string>>();
  for (const { body } of log.of(EvLeaseQueued)) {
    assert.ok(body.cycle_id && body.reason === 'waiting' && body.step === 'sync', JSON.stringify(body));
    const keys = body.keys as { repo: string }[];
    assert.equal(keys.length, 1);
    const set = byCycle.get(body.cycle_id as string) ?? new Set<string>();
    assert.ok(!set.has(keys[0]!.repo), `cycle ${String(body.cycle_id)} emitted queued twice for ${keys[0]!.repo}`);
    set.add(keys[0]!.repo);
    byCycle.set(body.cycle_id as string, set);
  }
  assert.equal(byCycle.size, 2, 'the two holds');
  for (const keys of byCycle.values()) assert.deepEqual([...keys].sort(), ['github.com/o/app', 'github.com/o/lib']);
  const renew = log.of(EvLeaseRenewFailed);
  assert.ok(renew.length === 1 && renew[0]!.body.reason === 'renew_failed' && renew[0]!.body.cycle_id, JSON.stringify(renew));
  assert.deepEqual(
    log.of(EvLeaseLost).map((e) => e.body.reason),
    ['lost'],
  );
  const raw = marshal(go.any, log.events);
  assert.ok(!raw.includes('TOKEN_SENTINEL') && !raw.includes('error') && !raw.includes('token'), `an event leaked the raw error or a token: ${raw}`);
});

// polyforge#286 dev.31 TESTGAP (the simulate parity's finding): a gate inside the interval that asks the owner gives
// the lease back once the driver parks on the question — not after the ask warm window, during which a resident
// process would keep every other work item of the repositories off the landing lock. The answered gate is dispatched
// again only once the lease is held again (it resumes in place: a gate's ask writes no re-entry).
test('TestLandingGateAskKeepsNoWarmWindow', { timeout: 30_000, skip: gate }, async (t) => {
  const dir = await tempDir(t);
  const sp = new FakeSpawner([]);
  const log = new EventLog();
  const fl = new FakeLander();
  const wf = testLane(4, spec('build'), spec('sync'), { id: 'merge', gate: true });
  wf.lockInterval = { enter: 'sync', exit: 'merge' };
  const d = await newDriver({
    wi: { id: 'wi_land', capsuleDir: dir, bundleName: 'b' },
    execPath: join(dir, capsule.ExecutionJSON),
    workflow: wf,
    spawner: sp,
    log: log.logger,
    intervalLeases: fl,
    link: null,
    sleep: async () => {},
    askPollMs: 5,
    limits: { askWarmWindowMs: 60_000 },
  });
  const heldAtMerge: boolean[] = [];
  sp.script = [done(), done(), { hold: true, cancelErr: new Error('the asking step went idle') },
    { ...done(), act: () => void heldAtMerge.push(fl.held) }];
  const running = run(d, sig());
  await waitUntil('the merge dispatch', () => sp.spawns.length === 3);
  const spawnN = sp.spawnAt(2).spawnN ?? 0;
  const askAt = rfc(Date.now());
  await capsule.appendAsk(dir, { at: askAt, step: 'merge', spawn: spawnN, kind: capsule.AskKindAsk, text: 'a person decides the merge' });
  const asked = Date.now();
  await waitUntil('the lease given back for the question', () => fl.releases === 1);
  assert.ok(Date.now() - asked < 5_000, `the lease went back ${Date.now() - asked} ms after the ask (warm window 60 s)`);
  assert.equal(sp.runs[2]!.term, true, 'the asking process is ended, not kept warm');
  assert.equal(fl.held, false, 'nothing held while the person decides');
  assert.ok(log.of(EvLeaseReleased).some((e) => e.body.reason === 'ask'), 'released for the ask');
  await capsule.appendAsk(dir, { at: rfc(Date.now() + 1), step: 'merge', spawn: spawnN, kind: capsule.AskKindReply, ask_at: askAt, text: 'merged by hand', by: 'owner' });
  await running;
  assert.deepEqual(sp.dispatched().map((s) => s.split('@')[0]), ['build', 'sync', 'merge', 'merge'], 'the gate resumes in place');
  assert.deepEqual(heldAtMerge, [true], 'the answered gate runs only under the lease taken again');
  assert.equal(fl.holds, 2, 'the lease taken again after the answer');
  assert.equal((await readExec(d.execPath)).workflow_status, 'completed');
});
