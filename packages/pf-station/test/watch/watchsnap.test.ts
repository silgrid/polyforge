// watchsnap.test.ts — the per-WI watch snapshot (polyforge#286 dev.29 E3). Go: internal/polyforge/daemon/
// override_watch_test.go, w414_watch_blocked_test.go, stephandoff_c2_test.go (the write-failed park),
// watchsnap_uncounted_test.go, landing_cache_test.go, landing_lock_projection_test.go, waitcall_status_test.go,
// contextusage_status_test.go, w262_slim_capsule_test.go, w509_integration_faces_gone_test.go and
// w371_verify_queue_test.go — each a watch face's assertion, one case per Go Test.
//
// Go reaches its states through a real daemon (submitClaim, rt.Stop, the overlay write route, the supervise lane);
// here the end state is built directly — the capsule files the claim and the writes leave, the job row the runtime
// lists, the /status bookkeeping row (E6's statusJobs), the pending record (the RuntimeFacade's), the LiveProgress
// the observe lane reports (D3d) — and each case says which. A Go route call drives the TS route through the station
// Router (fixtures' station); a Go call of a package function calls the TS export with a WatchCtx.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import * as capsule from '../../../execution/src/capsule/index.ts';
import * as workflow from '@polyforge/pf-core/workflow';
import { marshal, protocol, type api, type cli } from '../../../contract/index.ts';
import { StepBlockedRequiredAction } from '@polyforge/pf-engine/driver/interact';
import { BlockerKindContract, ContractRequiredAction } from '@polyforge/pf-engine/driver/prompt';
import { StatusBlocked, StatusRunning, stepBlockedReason } from '@polyforge/pf-engine/driver/state';
import type { LiveProgress } from '../../../session/src/observe/index.ts';
import { pathName } from '@polyforge/pf-engine/runtime/core';
import type { runtime } from '@polyforge/pf-engine/seams';
import type { WatchHubContext, WatchCtx, WatchObserve } from '../../src/watch/index.ts';
import {
  LeaseNone,
  LeaseStale,
  LeaseStaleAfterMs,
  LeaseUnavailable,
  LeaseWaiting,
  leaseLockFor,
  readExecution,
  watchBlocked,
  watchProgress,
  watchSnapshot,
} from '../../src/watch/watchsnap.ts';
import { capsuleDirOf, safeArtifactPath } from '../../src/watch/query.ts';
import { readFile } from 'node:fs/promises';
import { T, fakeCell, fakeHub, fakeLeaseSnaps, fakeRT, jobInfo, json, station, tempDir, testFns, workItem } from './fixtures.ts';

// ---------------------------------------------------------------------------
// helpers (Go workflowtest.WriteLane, the observe lane, a hub with failing reads)

/** Go workflowtest.WriteLane: workflow.yaml (the contract header + front) and a minimal definition per step. */
function writeLane(root: string, name: string, front: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, 'steps'), { recursive: true });
  writeFileSync(join(dir, workflow.WorkflowFile), `contract: ${workflow.ContractVersion}\nname: ${name}\ndescription: test lane ${name}\n` + front);
  for (const s of workflow.load(dir).lane?.steps ?? []) {
    writeFileSync(join(dir, 'steps', `${s.id}.md`), `---\nname: ${s.id}\ndescription: test definition ${s.id}\n---\n\nRun ${s.id}.\n`);
  }
  const { errors } = workflow.load(dir);
  if (errors.length > 0) throw new Error(`lane fixture ${name}: ${JSON.stringify(errors)}`);
  return dir;
}

function writeJSON(path: string, body: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
}

/** A LiveProgress with Go's zero values under over. */
function liveProgress(over: Partial<LiveProgress>): LiveProgress {
  return { inDispatch: false, step: '', command: '', commandAgeSec: 0, recentFiles: [], toolCalls: 0, waitCalls: 0, waitSeconds: 0, context: null, ...over };
}

/** An observe lane reporting the given progress per work item and no events. */
function observeWith(progress: Record<string, LiveProgress> = {}): WatchObserve {
  return {
    markClosing: () => {},
    progress: async (wi) => progress[wi] ?? null,
    events: () => ({ append: async () => {}, sinceAfter: async () => [], lastSeq: async () => 0 }),
  };
}

/** fakeHub with Go's probeFails: the next `fails` reads fail as a transport error. */
function flakyHub(items: api.WorkItem[]): { hub: WatchHubContext['hub']; fail(n: number): void } {
  const inner = fakeHub(items);
  let fails = 0;
  const hub = {
    ...inner,
    async getWorkItem(id: string) {
      if (fails > 0) {
        fails--;
        throw new Error('connection refused');
      }
      return inner.getWorkItem(id);
    },
  } as WatchHubContext['hub'];
  return { hub, fail: (n) => (fails = n) };
}

const ctxOf = (cell: WatchHubContext, now: () => Date = () => new Date()): WatchCtx => ({ cell, fns: testFns(), now });

/** The snapshot's execution block, failing when absent. */
function execOf(snap: unknown): protocol.WatchExecution {
  const ex = (snap as protocol.WatchSnapshot).execution;
  assert.ok(ex, `the snapshot carries no execution: ${JSON.stringify(snap)}`);
  return ex;
}

// ---------------------------------------------------------------------------
// Go newOverrideFixture (overrides_test.go:69): a live-claimed work item whose capsule carries ovLane, an execution
// record (build in_progress, review and merge pending), its job and its /status row. The capsule sits where the
// claim puts it (capsules/<path name> under the project's mapped workspace), so after a blocked close (the job and
// its row dropped, aihub's record blocked) loadExecution finds it from the hub record.

const ovLane = `max_rewinds: 3
steps:
  - id: build
  - id: review
    gate: true
    on_fail: { target: build }
  - id: merge
    skippable: true
    wrap_attrs: [rec]
`;

interface OvFixture {
  wi: string;
  capDir: string;
  cell: WatchHubContext;
  /** the Cell's pending overlay records (Go rt.PendingStepOverrides), keyed by work item */
  pending: Record<string, Record<string, capsule.StepOverride>>;
  /** Go rt.Stop(FinishBlocked) once the job dropped: no job, no /status row, aihub's record blocked */
  blockedClose(): void;
}

function newOverrideFixture(ws: string, wi: string, bundle = 'develop'): OvFixture {
  const capDir = join(ws, 'capsules', pathName('', wi));
  writeLane(join(capDir, capsule.DirWorkflows), bundle, ovLane);
  writeFileSync(join(capDir, capsule.CapsuleJSON), marshal(capsule.Identity, { work_item_id: wi, project: 'proj', bundle_name: bundle }));
  writeJSON(
    join(capDir, capsule.ExecutionJSON),
    marshal(capsule.Execution, {
      work_item_id: wi,
      workflow_status: StatusRunning,
      current_step: 'build',
      steps: {
        build: { status: capsule.StepInProgress, round: 1, candidate: 'pi:ovtest/m-build' },
        review: { status: capsule.StepPending },
        merge: { status: capsule.StepPending },
      },
    }),
  );
  const jobs: runtime.JobInfo[] = [jobInfo({ workItem: wi, capsuleDir: capDir, bundleName: bundle })];
  const rows: cli.StatusJob[] = [{ work_item_id: wi, status: 'running' }];
  const items = [workItem({ id: wi, status: 'running' })];
  const pending: OvFixture['pending'] = {};
  const cell = fakeCell({
    rt: fakeRT(jobs, { pending }),
    hub: fakeHub(items),
    plan: () => ({
      workspaceFor(p: string) {
        if (p !== 'proj') throw new Error(`project ${p} is not mapped`);
        return ws;
      },
    }),
    statusJobs: async () => structuredClone(rows),
  });
  return {
    wi,
    capDir,
    cell,
    pending,
    blockedClose() {
      jobs.length = 0;
      rows.length = 0;
      items[0]!.status = 'blocked';
    },
  };
}

/** The capsule's overlay record as the overlay write route leaves it (Go ovPost on a running job; ovSealedOverlay). */
async function writeOverlay(f: OvFixture, ov: capsule.StepOverrides): Promise<void> {
  await capsule.writeStepOverrides(f.capDir, ov);
}

/** GET /jobs/{wi}/watch (Go ovWatchGet: td.client.WatchSnapshot(wi, 0, false)), the decoded 200 body. */
async function watchGet(cell: WatchHubContext, wi: string): Promise<protocol.WatchSnapshot> {
  const res = await station(cell).get(`/jobs/${wi}/watch`);
  assert.equal(res.status, 200, JSON.stringify(json(res)));
  return json(res) as protocol.WatchSnapshot;
}

// ---------------------------------------------------------------------------
// override_watch_test.go

test('TestOverrideWatchSnapshotCarriesSkippableAndOverrides', T, async (t) => {
  const f = newOverrideFixture(await tempDir(t), 'wi_ov6a');
  let snap = await watchGet(f.cell, f.wi);
  const declared = execOf(snap).declared_steps ?? [];
  assert.equal(declared.length, 3, `declared steps: ${JSON.stringify(declared)}`);
  for (const s of declared) assert.equal(s.skippable, s.id === 'merge', `declared step ${s.id} skippable=${s.skippable}`);
  assert.equal(Object.keys(execOf(snap).overrides ?? {}).length, 0, 'a fresh capsule carries no overlay');
  // a write lands (Go ovPost merge models on the running job: the capsule's overlay record)
  await writeOverlay(f, { steps: { merge: { models: ['pi:ovtest/m-ok'], models_by: 'usr_6', models_at: '2026-12-04T10:00:00Z' } } });
  snap = await watchGet(f.cell, f.wi);
  const ovr = execOf(snap).overrides?.['merge'];
  assert.ok(ovr, 'the merge override on the snapshot');
  assert.deepEqual(ovr.models, ['pi:ovtest/m-ok']);
  assert.ok(!ovr.pending, `the merge override is the capsule's: ${JSON.stringify(ovr)}`);
});

test('TestOverrideWatchSnapshotMergesPending', T, async (t) => {
  const f = newOverrideFixture(await tempDir(t), 'wi_ov6b');
  // the running write: the capsule's overlay record (the blocked close commits it)
  await writeOverlay(f, { steps: { merge: { models: ['pi:ovtest/m-ok'], models_by: 'usr_1', models_at: '2026-12-04T10:00:00Z' } } });
  f.blockedClose();
  // a parked write: the Cell's pending record
  f.pending[f.wi] = { review: { models: ['pi:ovtest/m-two'], models_by: 'usr_2', models_at: '2026-12-04T10:01:00Z' } };
  const snap = await watchGet(f.cell, f.wi);
  assert.equal(snap.hub_status, 'blocked');
  const ov = execOf(snap).overrides ?? {};
  // the aspect the running write landed reads from the capsule, not pending
  const merge = ov['merge'];
  assert.ok(merge && !merge.pending && merge.models?.length === 1, `the capsule's merge overlay on the snapshot: ${JSON.stringify(merge)}`);
  // the parked write's aspect reads from the pending record, marked
  const review = ov['review'];
  assert.ok(
    review && review.pending === true && review.models?.length === 1 && review.models[0] === 'pi:ovtest/m-two',
    `the pending review overlay on the snapshot: ${JSON.stringify(review)}`,
  );
});

test('TestOverrideWatchHonoursMergeTimes', T, async (t) => {
  // Go ovStaleResidue: blocked; the pending record holds an older residue of merge (chain m-ok and skip on, written
  // while blocked); the sealed capsule carries newer values of both (chain m-two, skip off).
  const f = newOverrideFixture(await tempDir(t), 'wi_ov20b');
  f.blockedClose();
  f.pending[f.wi] = {
    merge: {
      models: ['pi:ovtest/m-ok'],
      models_by: 'usr_old',
      models_at: '2026-12-04T10:00:00.001Z',
      skip: true,
      skip_by: 'usr_old',
      skip_at: '2026-12-04T10:00:00.002Z',
    },
  };
  const sealed = '2026-12-04T10:00:00.005Z';
  await writeOverlay(f, { steps: { merge: { models: ['pi:ovtest/m-two'], models_by: 'usr_new', models_at: sealed, skip: false, skip_by: 'usr_new', skip_at: sealed } } });
  let ovr = execOf(await watchGet(f.cell, f.wi)).overrides?.['merge'];
  assert.ok(
    ovr && !ovr.pending && ovr.models?.length === 1 && ovr.models[0] === 'pi:ovtest/m-two' && ovr.skip === false,
    `an older pending residue must not show over the capsule's newer aspects: ${JSON.stringify(ovr)}`,
  );
  // the newer blocked write (Go ovPost on the blocked work item): the pending chain replaced, its skip residue kept
  f.pending[f.wi]!['merge'] = { ...f.pending[f.wi]!['merge'], models: ['claude:any-model'], models_by: 'usr_newer', models_at: '2026-12-04T10:00:01Z' };
  ovr = execOf(await watchGet(f.cell, f.wi)).overrides?.['merge'];
  assert.ok(
    ovr && ovr.pending === true && ovr.models?.length === 1 && ovr.models[0] === 'claude:any-model' && ovr.skip === false,
    `a newer pending chain must show pending (the skip stays the capsule's): ${JSON.stringify(ovr)}`,
  );
});

// ---------------------------------------------------------------------------
// w414_watch_blocked_test.go, stephandoff_c2_test.go

test('TestW414WatchBlockedKinds', T, () => {
  // a step's own `blocked` hand-off: its reason and its section
  const reason = stepBlockedReason('verification', {
    reason: 'could not resolve host',
    evidence: "artifacts/handoff.md, the section of step verification's call 3",
  });
  const env: capsule.Execution = {
    workflow_status: StatusBlocked,
    current_step: 'verification',
    blocked_reason: reason,
    steps: { verification: { status: capsule.StepInProgress } },
  };
  const got = watchBlocked(env);
  assert.deepEqual(got, {
    kind: 'incomplete',
    step: 'verification',
    reason: 'could not resolve host',
    required_action: StepBlockedRequiredAction,
    evidence: "artifacts/handoff.md, the section of step verification's call 3",
  });
  assert.equal(
    marshal(protocol.WatchBlocked, got!),
    `{"kind":"incomplete","step":"verification","reason":"could not resolve host","required_action":"${StepBlockedRequiredAction}","evidence":"artifacts/handoff.md, the section of step verification's call 3"}`,
  );

  const drv: capsule.Execution = { workflow_status: StatusBlocked, current_step: 'review', blocked_reason: 'supervision: 3 consecutive failures', steps: { review: {} } };
  const b = watchBlocked(drv);
  assert.ok(b && b.kind === 'driver' && b.reason === 'supervision: 3 consecutive failures', `driver: ${JSON.stringify(b)}`);

  env.workflow_status = StatusRunning;
  assert.equal(watchBlocked(env), null, 'a running workflow is not blocked, whatever its last reason');
});

test('TestW414NewBlockedKinds', T, () => {
  for (const reason of ['rewind budget spent: `merge` FAILed', 'effect failed: the hub refused the move']) {
    const b = watchBlocked({ workflow_status: StatusBlocked, current_step: 'merge', blocked_reason: reason, steps: { merge: {} } });
    assert.ok(b && b.kind === 'driver' && b.reason === reason, `${reason}: ${JSON.stringify(b)}`);
  }
});

test('TestWatchBlockedContract', T, () => {
  const reason =
    'contract: the capsule\'s lane snapshot targets workflow contract 0, this daemon implements contract 1 (WFC-100); it cannot run here — see docs/upgrade.md, section "x"';
  const b = watchBlocked({ workflow_status: StatusBlocked, current_step: 'fix', blocked_reason: reason });
  assert.ok(
    b && b.kind === BlockerKindContract && b.reason === reason && b.required_action === ContractRequiredAction && b.step === 'fix',
    `contract block projection = ${JSON.stringify(b)}`,
  );
});

test('TestWatchBlockedNamesAWriteFailedPark', T, () => {
  const b = watchBlocked({
    workflow_status: capsule.WorkflowStatusBlocked,
    current_step: 'close',
    blocked_reason: 'write failed: step close handed off done and the daemon could not make its pending hub writes — aihub unreachable',
  });
  assert.ok(b && b.kind === 'write_failed' && b.step === 'close' && (b.required_action ?? '').includes('pf answer'), `watchBlocked = ${JSON.stringify(b)}`);
});

// ---------------------------------------------------------------------------
// watchsnap_uncounted_test.go

/** Go c4Lane (stepcall_test.go): develop's step order and gate shape, the uncounted class capped at 1. */
const c4Lane = `max_rewinds: 3
uncounted_rewinds:
  reason_contains: the default branch moved since verification
  max: 1
steps:
  - id: build
  - id: review
    gate: true
    on_fail: { target: build }
  - id: sync
  - id: verification
    gate: true
    waivable: true
    on_fail: { target: build }
  - id: publish
  - id: merge
    resources: { locks: [merge] }
    wrap_attrs: [integration]
`;

test('TestWatchSnapshotCarriesTheUncountedTally', T, async (t) => {
  // Go newC4Fixture's capsule (the lane snapshot, capsule.json, the claimed job) — its repos/ (git) are not read by
  // the watch face — and writeExecRecord's record: one uncounted rewind on the ledger.
  const wi = 'wi_pf67w';
  const capDir = join(await tempDir(t), 'capsule');
  writeLane(join(capDir, capsule.DirWorkflows), 'develop', c4Lane);
  writeFileSync(join(capDir, capsule.CapsuleJSON), marshal(capsule.Identity, { work_item_id: wi, project: 'proj', bundle_name: 'develop' }));
  writeJSON(
    join(capDir, capsule.ExecutionJSON),
    marshal(capsule.Execution, {
      work_item_id: wi,
      workflow_status: StatusRunning,
      steps: { verification: { status: capsule.StepInProgress, round: 2 } },
      rewind_stats: { count: 1, rewinds: [{ gate: 'verification', to_step: 'build', class: capsule.RewindUncounted }] },
    }),
  );
  const cell = fakeCell({ rt: fakeRT([jobInfo({ workItem: wi, capsuleDir: capDir, bundleName: 'develop' })]) });
  const we = await readExecution(ctxOf(cell), wi, null);
  assert.ok(we?.rewinds, `the watch snapshot carries the rewind tally: ${JSON.stringify(we)}`);
  assert.deepEqual(
    we.rewinds,
    { agent: 0, max_rewinds: 3, owner: 0, uncounted: 1, max_uncounted_rewinds: 1 },
    'the uncounted class keeps its own tally and cap (0/3 automatic, 0 owner, 1/1 uncounted)',
  );
});

// ---------------------------------------------------------------------------
// landing_cache_test.go, landing_lock_projection_test.go

/** Go cacheFixture: aihub's record of wi_cache carrying a fresh-none projection (one stamp for both fields). */
function cacheFixture(lock: api.LeaseProjection): { cell: WatchHubContext; fail(n: number): void; clock: { at: number } } {
  const clock = { at: Date.now() };
  const { hub, fail } = flakyHub([workItem({ id: 'wi_cache', slug: 'alpha#1', status: 'running', landing_lock: lock })]);
  return { cell: fakeCell({ hub, leaseSnaps: fakeLeaseSnaps(() => new Date(clock.at)) }), fail, clock };
}

test('TestLandingLockCacheNoneNeverBecomesAWait', T, async () => {
  const now = new Date().toISOString();
  const { cell, fail, clock } = cacheFixture({ state: LeaseNone, observed_at: now, as_of: now });
  const ctx = ctxOf(cell);
  const base = clock.at;
  let got = await leaseLockFor(ctx, 'wi_cache', null);
  assert.equal(got.state, LeaseNone, `seed none = ${JSON.stringify(got)}`);
  clock.at = base + 20_000;
  fail(1);
  got = await leaseLockFor(ctx, 'wi_cache', null);
  assert.ok(got.state === LeaseUnavailable && (got.keys?.length ?? 0) === 0, `an aged none must answer unavailable, not a wait: ${JSON.stringify(got)}`);
});

test('TestLandingLockCacheBoundaryIsInclusive', T, async () => {
  const now = new Date().toISOString();
  const { cell, fail, clock } = cacheFixture({
    state: LeaseWaiting,
    observed_at: now,
    as_of: now,
    keys: [{ repo: 'github.com/o/app', branch: 'epic/245', position: 3 }],
  });
  const ctx = ctxOf(cell);
  const base = clock.at;
  let got = await leaseLockFor(ctx, 'wi_cache', null);
  assert.equal(got.state, LeaseWaiting, `seed waiting = ${JSON.stringify(got)}`);
  fail(2);
  clock.at = base + LeaseStaleAfterMs - 1_000;
  got = await leaseLockFor(ctx, 'wi_cache', null);
  assert.equal(got.state, LeaseWaiting, `14s must stay fresh: ${JSON.stringify(got)}`);
  clock.at = base + LeaseStaleAfterMs;
  got = await leaseLockFor(ctx, 'wi_cache', null);
  assert.ok(got.state === LeaseStale && got.keys?.length === 1, `exactly 15s must be stale with its key: ${JSON.stringify(got)}`);
});

// The Go test calls td.watchSnapshot only (no /status call); ported whole.
test('TestLandingLockStatusWatchFreshness', T, async () => {
  const wi = 'wi_lock';
  const now = new Date().toISOString();
  const item = workItem({
    id: wi,
    slug: 'alpha#1',
    status: 'running',
    landing_lock: { state: LeaseWaiting, observed_at: now, as_of: now, keys: [{ repo: 'github.com/o/app', branch: 'epic/245', position: 3, since: now }] },
  });
  const items = [item];
  const { hub, fail } = flakyHub(items);
  let shift = 0;
  const cell = fakeCell({ hub, leaseSnaps: fakeLeaseSnaps(() => new Date(Date.now() + shift)) });
  const ctx = ctxOf(cell);

  let snap = await watchSnapshot(ctx, wi, null, true, 0);
  let ll = snap.landing_lock;
  assert.ok(ll && ll.state === LeaseWaiting && ll.keys?.length === 1 && ll.keys[0]!.position === 3, `fresh watch projection = ${JSON.stringify(ll)}`);

  // the source record ages past 15 s; the next hub read fails: the last successful projection, stale, its old position
  shift = 20_000;
  fail(1);
  snap = await watchSnapshot(ctx, wi, null, true, 0);
  ll = snap.landing_lock;
  assert.ok(
    ll && ll.state === LeaseStale && ll.keys?.length === 1 && ll.keys[0]!.position === 3 && (ll.age_ms ?? 0) >= 15_000,
    `stale watch projection = ${JSON.stringify(ll)}`,
  );

  // a terminal hub status clears the leftover waiting entry
  items[0]!.status = 'done';
  fail(0);
  ll = (await watchSnapshot(ctx, wi, null, true, 0)).landing_lock;
  assert.ok(ll && ll.state === LeaseNone && (ll.keys?.length ?? 0) === 0, `terminal watch projection = ${JSON.stringify(ll)}`);

  // no record and no cache is unknown, never fresh-none (fakeHub: an unknown id is aihub's CORE-404)
  ll = (await watchSnapshot(ctx, 'wi_absent', null, true, 0)).landing_lock;
  assert.ok(ll && ll.state === LeaseUnavailable, `unreadable watch projection = ${JSON.stringify(ll)}`);
});

// ---------------------------------------------------------------------------
// waitcall_status_test.go, contextusage_status_test.go

test('TestWatchProgressProjectsWaitCalls', T, () => {
  let p = watchProgress(liveProgress({ inDispatch: true, step: 's', waitCalls: 3, waitSeconds: 240 }));
  assert.ok(p && p.wait_calls === 3 && p.wait_seconds === 240, `a step whose only progress is its wait calls still shows them: ${JSON.stringify(p)}`);
  p = watchProgress(liveProgress({ inDispatch: true, toolCalls: 2 }));
  assert.ok(p && p.wait_calls == null && p.wait_seconds == null, `no wait call: the fields are absent: ${JSON.stringify(p)}`);
});

const ctxStatusTS = '2026-01-02T03:04:05.000Z';
const ctxStatusModel = 'example-gateway/model-a';

test('TestStatusAndWatchCarryContextUsage', T, async () => {
  // The watch half. Go claims wi_ctxst and announces a resumed pi dispatch whose transcript the observe lane reads
  // (context = the reply's usage 5000 + the trailing tool result's estimate); the observe lane (D3d) is handed in
  // here reporting that LiveProgress, and the /status row (E6) is the running job's.
  const toolOut = 'CTX-TRANSCRIPT-MARKER API_KEY=sk-ctxtest-00000000000000000000000000000000 Authorization: Bearer ctxtest.eyJmYWtlIjoidG9rZW4ifQ.c2lnbmF0dXJl';
  const tokens = 5000 + Math.trunc((toolOut.length + 3) / 4);
  const context: protocol.ContextUsage = { tokens, model: ctxStatusModel, as_of: ctxStatusTS };
  const wi = 'wi_ctxst';
  const cell = fakeCell({
    rt: fakeRT([jobInfo({ workItem: wi })]),
    statusJobs: async () => [{ work_item_id: wi, status: 'running', context }],
    obs: observeWith({ [wi]: liveProgress({ inDispatch: true, step: 'build', context }) }),
  });
  const snap = await watchGet(cell, wi);
  const c = snap.progress?.context;
  assert.ok(
    c && c.tokens === tokens && c.model === ctxStatusModel && c.as_of === ctxStatusTS,
    `watch progress ${JSON.stringify(snap.progress)}: want the same context as /status`,
  );
});

// ---------------------------------------------------------------------------
// w262_slim_capsule_test.go, w509_integration_faces_gone_test.go, w371_verify_queue_test.go

test('TestW262SlimmedCapsuleStillAnswersWatchAndArtifacts', T, async (t) => {
  const wi = 'wi_slim';
  const slug = 'proj#7';
  const ws = await tempDir(t);
  // the slimmed capsule: capsule.json and artifacts/ only
  const dir = join(ws, 'capsules', pathName(slug, wi));
  writeJSON(join(dir, capsule.CapsuleJSON), `{"work_item_id":"${wi}"}`);
  writeJSON(join(dir, capsule.DirArtifacts, 'plan.md'), '# plan\n');
  const cell = fakeCell({
    hub: fakeHub([workItem({ id: wi, slug, status: 'done' })]),
    plan: () => ({ workspaceFor: () => ws }),
  });
  const snap = await watchGet(cell, wi);
  assert.ok(snap.hub_status === 'done' && snap.slug === slug, `watch snapshot: hub status ${snap.hub_status} slug ${snap.slug}`);
  assert.equal(snap.execution, undefined, 'a capsule without runtime-state/ reports no execution');

  const res = await station(cell).get(`/jobs/${wi}/artifact?path=${encodeURIComponent('plan.md')}`);
  assert.equal(res.status, 200, JSON.stringify(json(res)));
  const ans = json(res) as api.ArtifactAnswer;
  assert.ok(ans.pointer === true && ans.status === 'done' && ans.slug === slug && ans.path === 'plan.md', `artifact answer: ${JSON.stringify(ans)}, want the wrapped work item's pointer`);

  const item = await cell.hub.getWorkItem(wi);
  assert.equal(capsuleDirOf(ctxOf(cell), wi, item), dir);
  const target = await safeArtifactPath(dir, 'plan.md');
  assert.equal(await readFile(target, 'utf8'), '# plan\n', 'the artifact content is the file the slim kept');
});

test('TestW509WatchSnapshotHasNoIntegrationFace', T, async () => {
  const item = workItem({
    id: 'wi_pub',
    slug: 'demo#1',
    status: 'done',
    attrs: {
      integration: {
        state: 'landed',
        merge_commits: { app: ['def'] },
        repos: [{ repo: 'app', pr: 'https://github.com/o/r/pull/7', head: 'abc', light_verified_head: 'abc', merge_commit: 'def' }],
      },
    },
  });
  const raw = marshal(protocol.WatchSnapshot, await watchSnapshot(ctxOf(fakeCell()), 'wi_pub', item, true, 0));
  const top = JSON.parse(raw) as Record<string, unknown>;
  // the snapshot read the record (its status), and nothing of its attrs
  assert.ok(top['hub_status'] === 'done' && top['slug'] === 'demo#1', `the snapshot did not read the work item's record: ${raw}`);
  assert.ok(!Object.hasOwn(top, 'integration'), `the watch snapshot carries an integration block: ${raw}`);
});

test('TestQueuedVerificationHoldsNoSlot', T, async () => {
  // The watch half. Go queues wi_q's verification behind a filler on the admission queue; the /status face (E6's
  // statusJobs) then shows the queue on the job's row — handed in here as that row.
  const wi = 'wi_q';
  const row: cli.StatusJob = { work_item_id: wi, status: 'running', verify_queue: { position: 1, reason: 'slots: 1 of 1 taken', since: '2026-12-04T10:00:00Z' } };
  const cell = fakeCell({ rt: fakeRT([jobInfo({ workItem: wi })]), statusJobs: async () => [structuredClone(row)] });
  // workflow contract v2 change 20: the watch snapshot no longer projects the queue
  const raw = marshal(protocol.WatchSnapshot, await watchSnapshot(ctxOf(cell), wi, null, false, 0));
  assert.ok(!raw.includes('verify_queue'), `the watch snapshot carries no verify_queue projection: ${raw}`);
  assert.ok(JSON.parse(raw).job, `the snapshot still shows the held job: ${raw}`);
});
