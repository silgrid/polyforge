// watchsnap.ts — the per-WI watch snapshot (polyforge#286 dev.29 E3). Go: internal/polyforge/daemon/watchsnap.go —
// GET /jobs/{wi}/watch?after=<seq>: execution.json authority + events after a cursor + job bookkeeping.
// `pf watch <wi> --once` and the Pi Web panel's job detail read it; the holder's query face (query.ts) answers a
// remote caller with the same snapshot.
//
// Not ported (cut-list D4, summarize): humanSidePeer, summarizeDemand, resolveDispatch and the `?demand=1` marker
// (the parameter is ignored, as Go ignores any other value); the snapshot's summary fields stay absent.
// capsuleLaneGraph (the `pf step` checks' reading) is the step face's (E1); readExecutionFile and loadExecution are
// E2's (WatchFns).
//
// Reach: any caller reads its local snapshot, a step or task agent included; a step token is refused DAEMON-403
// before a snapshot is relayed from another machine (Go stepOriginRefusal: a step never routes a remote query).

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capsule, gostd } from '@polyforge/pf-core';
import { ERROR_CODES, decode, marshal, protocol, type api } from '@polyforge/pf-core/contract';
import {
  BlockerKindCleanupFailed,
  BlockerKindStepBlocked,
  BlockerKindWriteFailed,
  CleanupFailedRequiredAction,
  StepBlockedRequiredAction,
  WriteFailedRequiredAction,
} from '@polyforge/pf-engine/driver/interact';
import { BlockerKindContract, ContractRequiredAction } from '@polyforge/pf-engine/driver/prompt';
import {
  StatusBlocked,
  agentRewindCount,
  loadWorkflow,
  maxRewinds,
  maxUncountedRewinds,
  ownerRewindCount,
  retryOwed,
  uncountedRewindCount,
  type Workflow,
} from '@polyforge/pf-engine/driver/state';
import type { LiveProgress } from '@polyforge/pf-engine/observe';
import { StatePaused, StateRunning, mergedStepOverrides } from '@polyforge/pf-engine/runtime/state';
import type { runtime } from '@polyforge/pf-engine/seams';
import { stepOriginRefusal } from '../guard/index.ts';
import { answerError, answerJSON, type Cell, type RouteHandler } from '../routes/index.ts';
import { contextOf, watchFunctions, type WatchCell, type WatchCtx, type WatchDeps, type WatchFns } from './deps.ts';
import { maybeRemoteSnapshot, wouldRemote, type RemoteSnapCache } from './progresslookup.ts';
import { own, queryGet, queryValues } from './util.ts';

// ---------------------------------------------------------------------------
// GET /jobs/{wi}/watch?after=<seq>

/** Go watchSnapshotRoute. snapsOf answers the routed Cell's relayed-snapshot cache (Go d.remoteSnaps). */
export function watchSnapshotRoute(deps: WatchDeps, snapsOf: (c: Cell) => RemoteSnapCache): RouteHandler {
  return async (req) => {
    const q = queryValues(req.rawQuery);
    let after = 0;
    const s = queryGet(q, 'after');
    if (s !== '') {
      const n = gostd.parseInt64(s);
      if (n === null || n < 0n) return answerError(ERROR_CODES.ErrDaemonBadInput, 'after must be a non-negative integer cursor');
      // a cursor past every seq answers no events either way (seqs stay far below 2^53)
      after = Number(n);
    }
    const ctx = contextOf(deps, req.cell);
    const wi = req.params.wi!;
    let [canonical, item] = await ctx.fns.resolveWI(ctx.cell, wi);
    // the resolution already read aihub (record or failure): the snapshot does not read it again
    const hubRead = item !== null || canonical === '';
    if (canonical === '') canonical = wi;
    let snap = await watchSnapshot(ctx, canonical, item, hubRead, after);
    // Decision order step 2: aihub could not resolve the work item and no local queue/job/capsule answers —
    // CORE-404, never a fabricated empty snapshot. Retained events answer (polyforge#305 B2): a work item this Cell
    // released because the AIHub has no such work item (work_item_gone) shows why through them.
    if (!snap.known && !snap.queued && (snap.last_seq ?? 0) === 0 && item === null && canonical === wi) {
      return answerError(ERROR_CODES.ErrCoreNotFound, `work item ${wi} is unknown or unreadable at aihub`);
    }
    // A step process may read its own local snapshot, but must never be the caller that routes a remote query:
    // refused BEFORE the request leaves this station.
    if (wouldRemote(ctx.cell, item, snap)) {
      const reason = stepOriginRefusal(req.method, `/jobs/${wi}/watch`, req.identity);
      if (reason !== '') return answerError(ERROR_CODES.ErrDaemonForbidden, reason);
    }
    snap = await maybeRemoteSnapshot(ctx, snapsOf(req.cell!), item, snap);
    return answerJSON(200, marshal(protocol.WatchSnapshot, snap));
  };
}

/**
 * Go watchSnapshot: one work item's snapshot by its canonical id. item is its aihub record when the caller already
 * read it; hubRead says the caller already asked aihub (so a null item is a failed read, not one still to make).
 */
export async function watchSnapshot(ctx: WatchCtx, wi: string, item: api.WorkItem | null, hubRead: boolean, after: number): Promise<protocol.WatchSnapshot> {
  const { cell } = ctx;
  const snap: protocol.WatchSnapshot = { work_item: wi, known: false, events: [], last_seq: 0 };
  // hubItem is the aihub record the landing-lock projection reads, kept apart from the status fields below: a live
  // local job still shows its own queue position (polyforge#249 Q11).
  const hubItem = item;
  snap.queued = cell.queue.isPending(wi);
  const jobs = await cell.statusJobs();
  let localLive = false;
  let held = false;
  for (const j of jobs) {
    if (j.work_item_id !== wi) continue;
    snap.known = held = true;
    snap.slug = j.slug ?? '';
    localLive = j.status !== StatePaused;
    const wj: protocol.WatchJob = { status: j.status, origin: j.origin ?? null, question_id: j.question_id ?? '', last_progress_ago_sec: j.last_work_ago_sec ?? null };
    snap.job = wj;
  }
  // The hub record (read at most once per snapshot, by the resolution or here) serves only when no live local job
  // answers: it names a closed WI's capsule (project + slug), its display name, and — a manual close (wrap / wrap
  // --fail / cancel / pause) leaves execution.json at `running` — its status, the authority for how the WI ended.
  if (localLive || (snap.queued && held)) {
    item = null;
  } else if (!hubRead) {
    try {
      const it = await cell.hub.getWorkItem(wi);
      if (it) item = it;
    } catch {
      // unreadable: no record
    }
  }
  if (item !== null) {
    if (!snap.slug) snap.slug = item.slug;
    if (!snap.queued) snap.hub_status = item.status;
  }
  const exec = await readExecution(ctx, wi, item);
  if (exec !== null) {
    snap.known = true;
    snap.execution = exec;
  }
  if (cell.obs !== null) {
    // live progress of the in-flight dispatch (current command, recent files, tool calls); absent between steps /
    // when nothing is monitored
    const lp = await cell.obs.progress(wi);
    if (lp !== null && lp.inDispatch) snap.progress = watchProgress(lp);
    snap.last_seq = await lastSeq(cell, wi);
    snap.events!.push(...(await cell.obs.events().sinceAfter(wi, after)));
  }
  snap.landing_lock = await leaseLockFor(ctx, wi, hubItem);
  return snap;
}

/** api.LeaseStaleAfter (internal/common/api/landing_lock.go:29): three 5 s poll cycles. */
export const LeaseStaleAfterMs = 15_000;

/** The landing-lock projection states (api.Lease*). */
export const LeaseWaiting = 'waiting';
export const LeaseNone = 'none';
export const LeaseStale = 'stale';
export const LeaseUnavailable = 'unavailable';

/** Go (*api.LeaseProjection).Waiting: the projection shows a live queue entry. */
export function leaseWaiting(l: api.LeaseProjection | null | undefined): boolean {
  return !!l && (l.keys?.length ?? 0) > 0 && (l.state === LeaseWaiting || l.state === LeaseStale);
}

/** Go time.Now().UTC().Format(time.RFC3339Nano) on the deps clock. */
function nowStamp(now: () => Date): string {
  return gostd.formatRFC3339NanoUTC(BigInt(now().getTime()) * 1_000_000n);
}

/**
 * Go leaseLockFor: the ticket's read-only landing-lock projection (polyforge#249 Q1/Q2) — a fresh hub record is the
 * source, the last successful record is served as stale after the 15 s window when a later read fails, and a
 * terminal hub status outranks a leftover waiting entry. A record that carries no projection (a hub older than the
 * field) or no readable record answers unavailable — unknown is never shown as "none".
 */
export async function leaseLockFor(ctx: WatchCtx, wi: string, hubItem: api.WorkItem | null): Promise<api.LeaseProjection> {
  const { cell } = ctx;
  const now = nowStamp(ctx.now);
  if (hubItem === null) {
    try {
      const it = await cell.hub.getWorkItem(wi);
      if (it) hubItem = it;
    } catch {
      // unreadable: the cache answers
    }
  }
  if (hubItem !== null) {
    switch (hubItem.status) {
      case 'wrapped':
      case 'failed':
      case 'canceled':
        cell.leaseSnaps.drop(wi);
        return { state: LeaseNone, observed_at: now, as_of: now };
    }
    if (hubItem.landing_lock) {
      cell.leaseSnaps.put(wi, hubItem.landing_lock);
      return hubItem.landing_lock;
    }
  }
  const cached = cell.leaseSnaps.get(wi);
  if (cached !== null) {
    const [ll, age] = cached;
    ll.age_ms = Math.trunc(age);
    if (age >= LeaseStaleAfterMs) {
      if ((ll.keys?.length ?? 0) > 0 && (ll.state === LeaseWaiting || ll.state === LeaseStale)) {
        ll.state = LeaseStale;
      } else {
        // A cached fresh-none is not a queue entry: an aged copy is unknown, never a fabricated wait (Q1; review r1#3).
        ll.state = LeaseUnavailable;
        ll.keys = null;
      }
    }
    return ll;
  }
  return { state: LeaseUnavailable, observed_at: now, as_of: now };
}

/** Go watchProgress: the observe lane's LiveProgress on the wire block; null when the dispatch has nothing to show yet. */
export function watchProgress(lp: LiveProgress): protocol.WatchProgress | null {
  const p: protocol.WatchProgress = { command: lp.command, recent_files: lp.recentFiles, context: lp.context };
  if (lp.command !== '') p.command_age_sec = lp.commandAgeSec;
  if (lp.toolCalls > 0) p.tool_calls = lp.toolCalls;
  if (lp.waitCalls > 0) {
    p.wait_calls = lp.waitCalls;
    p.wait_seconds = lp.waitSeconds;
  }
  if (p.command === '' && (p.recent_files?.length ?? 0) === 0 && p.tool_calls === undefined && p.wait_calls === undefined && !p.context) return null;
  return p;
}

/**
 * Go declaredSteps: the step sequence of the workflow the capsule's driver executes, in frontmatter order, with the
 * lane's skippable declarations (polyforge#25); null when that workflow is unreadable (the field is then omitted).
 */
export function declaredSteps(wf: Workflow | null): protocol.WatchDeclaredStep[] | null {
  if (wf === null) return null;
  return wf.steps.map((s) => ({ id: s.id, skippable: s.skippable === true, on_fail: s.onFail ? s.onFail.target : null }));
}

/**
 * Go watchOverrides: the step-overlay values the snapshot carries (polyforge#25) — the capsule's record, with the
 * pending record of a work item this Cell holds no job of merged on top by the claim's own rule; a step whose aspect
 * came from pending is marked pending. null when nothing carries an aspect.
 */
export async function watchOverrides(cell: Pick<WatchCell, 'rt'>, wi: string, capsuleDir: string): Promise<Record<string, protocol.WatchOverride> | null> {
  let ov: capsule.StepOverrides;
  try {
    ov = await capsule.readStepOverrides(capsuleDir);
  } catch {
    ov = { steps: {} };
  }
  // the pending record of a work item this Cell holds no job of; a live job consumed it at its claim, so this reads
  // empty there
  const pending = await cell.rt.pendingStepOverrides(wi);
  const merged = mergedStepOverrides(ov, pending === null ? null : Object.fromEntries(pending));
  const out: Record<string, protocol.WatchOverride> = {};
  for (const [id, e] of Object.entries(merged.ov.steps ?? {})) {
    const a = merged.applied.get(id);
    const pend = !!a && (a.models || a.skip);
    // a cleared chain (models nil, its clear's time kept) is no chain: an entry left with no aspect carries nothing
    // to show — unless a pending clear left it so (the sealed chain no longer governs)
    const models = e?.models ?? null;
    const skip = e?.skip ?? null;
    if (!e || (models === null && skip === null && !pend)) continue;
    Object.defineProperty(out, id, { value: { models, skip, pending: pend }, enumerable: true, writable: true, configurable: true });
  }
  return Object.keys(out).length === 0 ? null : out;
}

/** Go capsuleWorkflow: the capsule's pinned bundle (capsule.json's bundle name under its workflows/); null when unreadable. */
export async function capsuleWorkflow(capsuleDir: string): Promise<Workflow | null> {
  let idn: capsule.Identity | undefined;
  try {
    idn = decode(capsule.Identity, await readFile(join(capsuleDir, capsule.CapsuleJSON), 'utf8'));
  } catch {
    return null;
  }
  if (!idn?.bundle_name) return null;
  try {
    return await loadWorkflow(join(capsuleDir, capsule.DirWorkflows, idn.bundle_name));
  } catch {
    return null;
  }
}

/**
 * Go execFace: one running job's status-face reading of its execution.json — the open `pf ask` of its current
 * dispatch (questionID, "" = none) and a pending retry backoff (driver.RetryOwed; retryInMs 0 = none owed). The
 * heartbeat's live summary (FLEET, dev.31) reads the same file's current step, its round and dispatch start, and the
 * open ask's stamp and text, so the summary is this reading projected, never a second state.
 */
export interface ExecFace {
  questionID: string;
  retryInMs: number;
  retryCause: string;
  /** the open ask's stamp ("" = none; it is questionID too, the ask's own id) and its text verbatim */
  questionSince: string;
  questionText: string;
  /** the workflow's current step ("" = none), its round (0 = none) and its dispatch's start stamp ("" = none) */
  step: string;
  round: number;
  stepStartedAt: string;
  /** the current step's candidate ("" or absent = none): what the next dispatch runs, between dispatches too */
  candidate?: string;
}

/**
 * Go execFaces: per running job with a live driver, what its execution.json holds at the current step — the open
 * `pf ask` of its current dispatch (the capsule's asks.jsonl, workflow contract v2 §5.2; the status face presents
 * such a job as needs_input, D6) and a pending retry backoff. Before the driver is (re-)derived nothing could take
 * a reply or serve the wait, so nothing is shown. A job whose reading is the zero ExecFace (no current step either) is
 * not keyed. E6's statusJobs and the heartbeat's live summary read it.
 */
export async function execFaces(
  cell: { rt: Pick<runtime.RuntimeFacade, 'list'> },
  now: Date,
  fns: Pick<WatchFns, 'readExecutionFile'> = watchFunctions,
): Promise<Map<string, ExecFace>> {
  const out = new Map<string, ExecFace>();
  for (const ji of cell.rt.list()) {
    if (ji.state !== StateRunning || ji.agent === null || ji.capsuleDir === '') continue;
    const ex = await fns.readExecutionFile(join(ji.capsuleDir, capsule.ExecutionJSON));
    if (ex === null) continue;
    const step = ex.current_step ?? '';
    const st = step === '' ? null : (own(ex.steps, step) ?? null);
    const f: ExecFace = {
      questionID: '',
      retryInMs: 0,
      retryCause: '',
      questionSince: '',
      questionText: '',
      step,
      round: Number(st?.round ?? 0),
      stepStartedAt: st?.step_started_at ?? '',
      ...(st?.candidate ? { candidate: st.candidate } : {}),
    };
    const ask = await capsule.openAskOf(ji.capsuleDir, ex);
    if (ask !== null) {
      f.questionID = ask.at ?? '';
      f.questionSince = ask.at ?? '';
      f.questionText = ask.text ?? '';
    }
    [f.retryInMs, f.retryCause] = retryOwed(ex, now);
    if (f.questionID !== '' || f.retryInMs !== 0 || f.retryCause !== '' || f.step !== '') out.set(ji.workItem, f);
  }
  return out;
}

/** Go readExecution: loadExecution projected onto the watch wire shape. */
export async function readExecution(ctx: WatchCtx, wi: string, item: api.WorkItem | null): Promise<protocol.WatchExecution | null> {
  const [ex, dir] = await ctx.fns.loadExecution(ctx.cell, wi, item, ctx.fns.pathName);
  if (ex === null) return null;
  const wf = await capsuleWorkflow(dir);
  const out: protocol.WatchExecution = {
    workflow_status: ex.workflow_status ?? '',
    current_step: ex.current_step ?? '',
    updated_at: ex.updated_at ?? '',
    steps: {},
    declared_steps: declaredSteps(wf),
    overrides: await watchOverrides(ctx.cell, wi, dir),
  };
  // the rewind tally: the automatic rewinds, the owner's and the lane-declared uncounted class's apart
  if (wf !== null) {
    const rewinds = ex.rewind_stats?.rewinds;
    out.rewinds = {
      agent: agentRewindCount(rewinds),
      max_rewinds: maxRewinds(wf),
      owner: ownerRewindCount(rewinds),
      uncounted: uncountedRewindCount(rewinds),
      max_uncounted_rewinds: maxUncountedRewinds(wf),
    };
  }
  const ids = Object.keys(ex.steps ?? {}).sort(compareBytes);
  for (const id of ids) {
    const st = own(ex.steps, id);
    if (!st) continue;
    Object.defineProperty(out.steps!, id, {
      value: { status: st.status ?? '', started_at: st.step_started_at ?? '' },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  // workflow contract v2 §5.2: the current dispatch's open `pf ask` (the capsule's asks.jsonl) is the step's pending
  // question — its id and asked_at the ask's own stamp, the question verbatim.
  const ask = await capsule.openAskOf(dir, ex);
  if (ask !== null) out.pending_question = { id: ask.at ?? '', step: ask.step ?? '', question: ask.text ?? '', asked_at: ask.at ?? '' };
  out.blocked = watchBlocked(ex, ctx.fns);
  return out;
}

/** sort.Strings: byte-wise UTF-8 order. */
function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** Go lastSeq: the highest retained event seq of a work item (0 = none). */
async function lastSeq(cell: Pick<WatchCell, 'obs'>, wi: string): Promise<number> {
  if (cell.obs === null) return 0;
  return cell.obs.events().lastSeq(wi);
}

/** The driver park the watch face shows when no kind of its own matches. */
const driverRequiredAction = 'resolve the cause, then resume the work item (`pf resume`) or cancel it';

/**
 * Go watchBlocked: a blocked workflow's cause (null unless blocked) from the driver's blocked reason — a step's own
 * `blocked` hand-off (kind incomplete: its reason and its section of artifacts/handoff.md), a lane snapshot this pf
 * cannot run (another contract, or keys this pf does not know), the hub writes of a done hand-off that failed, a
 * step-end cleanup that failed, or any other park the driver made (kind driver).
 */
export function watchBlocked(
  ex: capsule.Execution,
  fns: Pick<WatchFns, 'stepBlocked' | 'stepBlockedParts' | 'contractBlocked' | 'writeFailedBlocked' | 'cleanupFailedBlocked'> = watchFunctions,
): protocol.WatchBlocked | null {
  if (ex.workflow_status !== StatusBlocked) return null;
  const reason = ex.blocked_reason ?? '';
  const step = ex.current_step ?? '';
  if (fns.stepBlocked(reason)) {
    const [why, evidence] = fns.stepBlockedParts(reason);
    return { kind: BlockerKindStepBlocked, step, reason: why, required_action: StepBlockedRequiredAction, evidence };
  }
  if (fns.contractBlocked(reason)) return { kind: BlockerKindContract, step, reason, required_action: ContractRequiredAction };
  if (fns.writeFailedBlocked(reason)) return { kind: BlockerKindWriteFailed, step, reason, required_action: WriteFailedRequiredAction };
  if (fns.cleanupFailedBlocked(reason)) return { kind: BlockerKindCleanupFailed, step, reason, required_action: CleanupFailedRequiredAction };
  return { kind: 'driver', step, reason, required_action: driverRequiredAction };
}
