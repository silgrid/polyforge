// runtime.ts — Go: internal/polyforge/runtime/runtime.go (polyforge#286 dev.29 D1d): the per-station WI
// lifecycle manager — Start (probe → pre-claim checks → the journaled claim → the CLAIMING placeholder → the
// capsule scene → the engine → RUNNING), Stop (seal → monitor release → final push → SessionEnd → DONE), the
// operator pause with record retention, the OB-message loop and the shutdown.
//
// Go's `*Runtime` and `*job` methods are functions over the Runtime below (RuntimeCore of D1a's F7 plus the
// scene host, the recovery lane's Lifecycle and the token revoker). Go's mutexes that only guard memory are
// gone (one event loop: no await between a read and its write); each work item's job is owned by its actor
// (actor.ts): every operation that changes it is a turn of that work item's queue, and the tables are never
// held across an await. The functions recover.go/restart.go own (killAgentTree, startEngine, parkClose, fence,
// reconcile, …) are r.lc (lifecycle.ts).

import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { AsksJSONL, DirSession, StepCallsJSONL, appendAsk, readAsks } from '@polyforge/pf-core/capsule';
import { loadWorkspaceYAML, loadWorkspaceYAMLBytes, pathFor as workspaceYAMLPath, type WorkspaceConfig } from '@polyforge/pf-core/config';
import * as gostd from '@polyforge/pf-core/gostd';
import { ERROR_CODES, GoTyped, go, api, protocol, runnotes, wistatus } from '@polyforge/pf-core/contract';
import { at } from '@polyforge/pf-core/crashpoint';
import { PfError, WrappedError, asPfError, errorText } from '@polyforge/pf-core/errors';
import {
  CodeLaneMissing, LaneSet, SharedDir, SourceBuiltin, SourcePublic, SourceWorkspace, WorkflowFile, asLoadError,
  builtinStandIn, laneDirHash, lanePresent, loadLane, pinFor, pinText, samePin, type Lane,
} from '@polyforge/pf-core/workflow';
import { readFile } from 'node:fs/promises';
import {
  CarrierAlerts, OversizeRefusal, adoptCommit, commitPush, hasCommit, head, push, pushFailureFacts, type Opts as GitOpts,
} from '../../gitops/index.ts';
import { wrapAttrs as pendingWrapAttrs } from '../../pendingwrites/index.ts';
import type { runtime as seams } from '../../seams/index.ts';
import {
  AcceptedRedsFile, ParkEngine, ParkEnv, Release, appendHandoff, handoffPath, labelsOf, laneChangedLabels, parkKindOf, parkNote, read as readLedger,
  readAcceptedReds, releases, sprintf, Waiver, waivers,
} from '../../stepcall/index.ts';
import { Queue } from '../../supervise/index.ts';
import { buildRunSummary, countNotes, type NotesCount } from './runsummary.ts';
import {
  PinUnreadable, RelMaterializeMarker, adoptStaged, materialize, prepareCapsule, quarantineCapsule, quarantinedGitDirs,
  sealReadOnly, stageAdopt, stageCheckedLane, type SceneHost,
} from '../scene/index.ts';
import {
  StateClaiming, StateDone, StateEndPending, StatePaused, StateRunning, StateSealing, canonicalID, claimAnswerID,
  clearClaiming, clearClaimingSession, clearManualModels, clearPendingOverrides, defaultRecallTopK, fixTargetBranch,
  gitEventSink, jobOf, loadClaiming, newRuntimeCore, noteClaiming, persistLog, plan, record, resolveJob,
  saveManualModels, transition, writeClaimedStepParams, writeMemoryPolicy, writePendingStepOverrides,
  writeRecalledMemories, writeSkippedSteps, writeStepModes,
  type claimClose, type Config, type JobCore, type JobState, type laneStage, type RuntimeCore,
} from '../state/index.ts';
import { call, closeRetryNote, errAbandoned, errStopped, post, retry, retryChainNote } from './actor.ts';
import {
  EventCloseRefused, closeParked, closePending, errEngineStopped, isStaleSession, parkKindRelease, parkedError,
  type Lifecycle, type LifecycleFactory, type TokenRevoker,
} from './lifecycle.ts';

type Aihub = seams.Aihub;
type Spawner = seams.Spawner;
type DriverAnswerFace = seams.DriverAnswerFace;

// ---------------------------------------------------------------------------
// The common/protocol and common/api names runtime.go speaks: the protocol constants and api.SessionFingerprint are
// pf-core's contract (one copy with observe, CDEDUP); the api statuses below are runtime.go's own.

/** protocol.RTStarted / RTFinished, OBNeedsRecovery / OBSuperseded, the Finish* close verdicts and releases. */
export const { RTStarted, RTFinished, OBNeedsRecovery, OBSuperseded, FinishWrapped, FinishFailed, FinishBlocked, FinishPaused, FinishSuperseded } = protocol;
/** The hub statuses a session end sends that runtime names itself (the close verdicts map through closeStatus). */
export const StatusPaused = wistatus.StatusPaused;
export const StatusParked = wistatus.StatusParked;

/** api.SessionFingerprint (api/types.go:565), pf-core's contract. */
export const { sessionFingerprint } = api;

/** api.PathName (api/types.go:122): "<project>-<seq>" from a "<project>#<seq>" slug, else the id. */
export function pathName(slug: string, id: string): string {
  return slugShape.test(slug) ? slug.replace('#', '-') : id;
}

// ---------------------------------------------------------------------------
// Runtime (runtime.go:233) and New (runtime.go:473).

/**
 * One station Cell's runtime: D1a's RuntimeCore field table plus what the TS split adds — the scene host D1f's
 * functions take (built once per Runtime), the recovery lane's Lifecycle (bound once by newRuntime) and the token
 * revoker (K0 F4; null = none). A Runtime IS a RuntimeCore: every D1a/D1f function takes it as is.
 */
export interface Runtime extends RuntimeCore {
  /** the SceneHost of this Runtime (D1f F17): the lane reads, checkBundle, call and the D1a claim writes bound here */
  scene: SceneHost;
  /** recover.go/restart.go/pitranscript.go behaviour (lifecycle.ts), bound by newRuntime */
  lc: Lifecycle;
  /** a work item's dispatch tokens die with its agent tree and its job (K0 F4); null = no registry */
  tokens: TokenRevoker | null;
}

/** What newRuntime takes beyond Go's New arguments. */
export interface NewRuntimeOpts {
  /** the recovery lane's binding (E6 passes D1e's; tests pass fakes) — required: there is no fallback */
  lifecycle: LifecycleFactory;
  /** the station's token registry (TokenRegistry satisfies it); null/absent = none */
  tokens?: TokenRevoker | null;
}

/** Config.fill (runtime.go:203): the documented defaults, in place (operatorAgentDir, harnessRoot, maxRecoveries, recallTopK, the retry backoff). */
export function fill(cfg: Config): void {
  if (!cfg.operatorAgentDir) {
    cfg.operatorAgentDir = operatorAgentDirDefault();
    cfg.operatorAgentDirExplicit = false;
  }
  // the step processes' session store lives under the harness root; an empty-DataDir bare Config keeps none
  if (!cfg.harnessRoot && cfg.dataDir) cfg.harnessRoot = cfg.dataDir;
  if ((cfg.maxRecoveries ?? 0) <= 0) cfg.maxRecoveries = 2;
  if ((cfg.recallTopK ?? 0) <= 0) cfg.recallTopK = defaultRecallTopK;
  if ((cfg.endRetryBaseMs ?? 0) <= 0) cfg.endRetryBaseMs = 2_000;
  if ((cfg.endRetryMaxMs ?? 0) <= 0) cfg.endRetryMaxMs = 60_000;
  if ((cfg.endRetryWindowMs ?? 0) <= 0) cfg.endRetryWindowMs = 24 * 60 * 60_000;
}

/** liveClaudeBin (runtime.go:716): the live claude binary when a live state is bound, else the startup value. */
export function liveClaudeBin(cfg: Config): string {
  return cfg.live ? cfg.live.getClaudeBin() : (cfg.claudeBin ?? '');
}

/**
 * New (runtime.go:473): fills a copy of cfg, builds the tables (D1a newRuntimeCore), the scene host and the
 * Lifecycle. toOB receives RT→Observe messages, fromOB carries Observe→RT messages.
 */
export function newRuntime(
  cfg: Config,
  hub: Aihub,
  spawner: Spawner | null,
  toOB: Queue<protocol.RTMsg> | null,
  fromOB: Queue<protocol.OBMsg> | null,
  opts: NewRuntimeOpts,
): Runtime {
  const c: Config = { ...cfg };
  fill(c);
  const core: RuntimeCore = newRuntimeCore(c, hub, spawner, toOB ?? new Queue<protocol.RTMsg>(), fromOB ?? new Queue<protocol.OBMsg>());
  const r = core as Runtime;
  r.tokens = opts.tokens ?? null;
  r.scene = sceneHost(r);
  r.lc = opts.lifecycle(r);
  return r;
}

/** The SceneHost of r (D1f F17 §2): r's lane reads and actor, and D1a's claim-time writes bound to r. */
export function sceneHost(r: Runtime): SceneHost {
  const loadWS = (project: string): Promise<WorkspaceConfig | null> => loadWorkspace(r, project);
  const lanes = {
    readLane: (project: string, bundle: string) => readLane(r, project, bundle),
    laneSetLoad: async (project: string, bundle: string) => {
      const { lane, error } = laneSet(r, project).load(bundle);
      return { lane, error };
    },
  };
  const publish = (signal: AbortSignal | null, o: GitOpts, message: string) => coreSeams.commitPush(signal, o, message);
  return {
    laneSet: (project) => laneSet(r, project),
    readLane: (project, bundle) => readLane(r, project, bundle),
    checkBundle: (wi, project, bundle, pin) => checkBundle(r, wi, project, bundle, pin ?? null),
    bundleNotInstalled: (project, bundle, pin) => bundleNotInstalled(r, project, bundle, pin ?? null),
    resolveLane: (project, bundle, pin) => resolveLane(r, project, bundle, pin),
    refreshInstalls: () => refreshInstalls(r),
    unconfirmed: async (lane, hash) => (r.cfg.publicLanes ? r.cfg.publicLanes.unconfirmed(lane, hash) : []),
    laneChanged: (j, source, before, after, why) => laneChanged(r, j, source, before, after, why),
    claimRefused,
    call: (signal, wi, fn) => call(r, signal, wi, fn),
    fixTargetBranch: (j) => fixTargetBranch(r, j, lanes),
    // best-effort by contract (SceneHost: never rejects): a stray throw is one stderr line, never a failed claim
    writeRecalledMemories: (j) => writeRecalledMemories(r, j).catch((err: unknown) => bestEffort(j.wi, 'recalled-memories snapshot', err)),
    writeMemoryPolicy: (j) => writeMemoryPolicy(r, j).catch((err: unknown) => bestEffort(j.wi, 'memory policy', err)),
    writeSkippedSteps: (j) => writeSkippedSteps(j, loadWS),
    writeStepModes: (j) => writeStepModes(j, loadWS),
    writePendingStepOverrides: (signal, j) => writePendingStepOverrides(r, j, signal, publish),
    writeClaimedStepParams: (signal, j) => writeClaimedStepParams(r, j, signal, publish),
  };
}

/**
 * Runtime.Run (runtime.go:508): hands every Observe message to its work item's actor until signal aborts, drives
 * the paused records' revalidation at cfg.sessionRevalidateEveryMs, and cancels the actors at its end. Settles
 * when signal aborts.
 */
export async function run(r: Runtime, signal: AbortSignal): Promise<void> {
  const every = r.cfg.sessionRevalidateEveryMs ?? 0;
  let tickDue = false;
  let kick: (() => void) | null = null;
  const ticker = every > 0 ? setInterval(() => {
    tickDue = true;
    kick?.();
  }, every) : null;
  try {
    for (;;) {
      for (let msg = r.fromOB.pop(); msg !== undefined; msg = r.fromOB.pop()) {
        const m = msg;
        post(r, m.work_item, () => applyOB(r, m));
      }
      if (signal.aborted) return;
      if (tickDue) {
        tickDue = false;
        r.lc.revalidatePaused();
        continue;
      }
      const local = new AbortController();
      const woke = new Promise<void>((resolve) => {
        kick = resolve;
      });
      await Promise.race([r.fromOB.notified(AbortSignal.any([signal, local.signal])), woke]);
      kick = null;
      local.abort();
    }
  } finally {
    if (ticker !== null) clearInterval(ticker);
    r.cancel();
  }
}

/** Runtime.applyOB (runtime.go:542): fences one OB message and runs what it calls for (a turn of wi's actor). */
export async function applyOB(r: Runtime, msg: protocol.OBMsg): Promise<void> {
  const j = jobOf(r, msg.work_item);
  if (j === null || r.signal.aborted) return; // after the shutdown nothing recovers: the record waits for the next start
  const state = j.state;
  const spawn = j.spawnN;
  const fp = j.sessionFingerprint;
  switch (msg.kind) {
    case OBSuperseded: {
      const sfp = msg.session_fp ?? '';
      if (state === StateClaiming || state === StateDone || (sfp !== '' && sfp !== fp)) return;
      try {
        await supersede(r, j, 'session_superseded', msg.detail ?? '', '');
      } catch {
        // a parked release finishes from its waiter
      }
      release(r, j.wi);
      return;
    }
    case OBNeedsRecovery:
      if (state === StateRunning && msg.spawn_n === spawn) await r.lc.recoverCore(r.signal, j, msg.reason, msg.detail ?? '');
      return;
  }
}

/** Runtime.send (runtime.go:567): queues one RT→Observe message (unbounded, never drops, never blocks). */
export function send(r: Runtime, msg: protocol.RTMsg): void {
  r.toOB.push(msg);
}

/** Runtime.Close (runtime.go:574): the shutdown — aborts the actors' signal; never waits (drain does). Idempotent. */
export function close(r: Runtime): void {
  r.cancel();
}

/** Runtime.stopped (runtime.go:578): the shutdown (or the caller's signal) ended — an actor then starts no agent. */
export function stopped(r: Runtime, signal: AbortSignal | null): boolean {
  return (signal?.aborted ?? false) || r.signal.aborted;
}

/** Runtime.putJob (runtime.go:643): enters j in the job table (replacing any job of its work item). */
export function putJob(r: Runtime, j: JobCore): void {
  r.jobs.set(j.wi, j);
}

/**
 * Runtime.dropJob (runtime.go:651): removes j (only if it is still its work item's job) and the aliases naming
 * it; the work item's tokens die with it.
 */
export function dropJob(r: Runtime, j: JobCore): void {
  if (r.jobs.get(j.wi) !== j) return;
  r.jobs.delete(j.wi);
  for (const [a, id] of r.aliases) {
    if (id === j.wi) r.aliases.delete(a);
  }
  r.tokens?.revokeWI(j.wi);
}

/** Runtime.NoteAlias (runtime.go:669): alias (a slug or another non-canonical form) names canonical. */
export function noteAlias(r: Runtime, alias: string, canonical: string): void {
  if (alias === '' || canonical === '' || alias === canonical) return;
  r.aliases.set(alias, canonical);
}

/**
 * Go's `&job{wi: …, …}` literal: a JobCore with every field at its Go zero value (git: the zero Opts) and init's
 * fields over them.
 */
export function newJob(init: Partial<JobCore> & { wi: string }): JobCore {
  return {
    project: '',
    slug: '',
    sessionID: '',
    sessionFingerprint: '',
    state: '',
    stopReason: '',
    sealedPush: false,
    capsuleDir: '',
    git: { workItemID: '', capsuleDir: '', gitDir: '', remoteURL: '', username: '', secret: '' },
    transcript: '',
    bundleName: '',
    lane: null,
    origin: null,
    item: null,
    repos: null,
    sealedScene: '',
    targetBranch: '',
    agent: null,
    agentPID: 0,
    agentStartedAt: '',
    spawnN: 0,
    recoverFails: 0,
    acceptedAtRelaunch: 0,
    lastRelaunchRecovery: false,
    cleanPause: false,
    pauseSettled: false,
    endNote: '',
    endHead: '',
    endPushGaveUp: false,
    sealPushFailNoted: false,
    claimCancel: null,
    claimClose: null,
    retryInMs: 0,
    retryN: 0,
    retrySince: null,
    retryPending: false,
    retryExhausted: false,
    closePark: null,
    verified: false,
    ...init,
  };
}

/** Runtime.capsuleDirForProject (runtime.go:727): <workspace>/capsules/<name>; throws config.UnmappedError when unmapped. */
export function capsuleDirForProject(r: Runtime, project: string, name: string): string {
  return join(plan(r).workspaceFor(project), 'capsules', name);
}

/** Runtime.gitDirFor (runtime.go:735): <dataDir>/git/<wi>.git. */
export function gitDirFor(r: Runtime, wi: string): string {
  return join(r.cfg.dataDir ?? '', 'git', wi + '.git');
}

/** Runtime.remoteURLFor (runtime.go:739): <gitRemoteBase>/<wi>.git, "" when no base. */
export function remoteURLFor(r: Runtime, wi: string): string {
  const base = r.cfg.gitRemoteBase ?? '';
  if (base === '') return '';
  return (base.endsWith('/') ? base.slice(0, -1) : base) + '/' + wi + '.git';
}

/** sessionPathFor (runtime.go:751): <capsule>/session/session-<token>.jsonl. */
export function sessionPathFor(capsuleDir: string, token: string): string {
  return join(capsuleDir, DirSession, 'session-' + token + '.jsonl');
}

/** mintSessionID (runtime.go:759): the v1.5 SECRET — 32 CSPRNG bytes, hex. */
export function mintSessionID(): string {
  // a CSPRNG failure throws: a session secret never falls back to a clock
  return randomBytes(32).toString('hex');
}

// ---------------------------------------------------------------------------
// Start (runtime.go:767-1413).

/** StartOpts (runtime.go:775): the station's seams.StartOpts plus the pre-claim check's staged lane (Start sets it). */
export interface StartOpts extends seams.StartOpts {
  lane?: laneStage | null;
}

/**
 * Runtime.Start (runtime.go:804): the read-only probe and the pre-claim checks on the caller's turn, then the
 * claim as one turn of the canonical id's actor. Settles once the claim settled; a shutdown answers the
 * DAEMON-410 deferral (claimDeferredError).
 */
export async function start(r: Runtime, signal: AbortSignal | null, wi: string, opts: StartOpts): Promise<void> {
  if (stopped(r, signal)) throw claimDeferredError(wi);
  const ex = resolveJob(r, wi);
  if (ex !== null) {
    // a paused record is re-claimable, and a restart's journal placeholder (CLAIMING, no clone under way) may be
    // dropped by its replay — the claim re-checks once it is its turn
    const st = ex.state;
    const cloning = ex.claimCancel !== null;
    if (st !== StatePaused && (st !== StateClaiming || cloning)) throw alreadyActive(ex.wi, st);
  }
  const probe = await probeWorkItem(r, wi);
  // the pre-claim placement, workspace-yaml and lane checks: a bad local file must not block the team's task — the
  // work item stays queued at aihub so another machine may take it
  await loadWorkspace(r, probe.project);
  const o: StartOpts = { ...opts, lane: null }; // the staged lane is Start's own, never the caller's
  if (probe.bundle_name !== null && probe.bundle_name !== undefined) {
    o.lane = await coreSeams.stageCheckedLane(r, r.scene, wi, probe.project, probe.bundle_name, probe.lane_pin ?? null);
  }
  if (stopped(r, signal)) throw claimDeferredError(wi); // the shutdown came while the checks ran
  try {
    await call(r, signal, probe.id, () => claim(r, signal, wi, probe.id, o));
  } catch (err) {
    // the shutdown came while it waited its turn, or before it was queued
    if (err === errAbandoned || err === errStopped) throw claimDeferredError(wi);
    throw err;
  }
}

/** Runtime.probeWorkItem (runtime.go:847): the canonical id and project; a hub refusal is final, a transport loss DAEMON-503. */
export async function probeWorkItem(r: Runtime, wi: string): Promise<api.WorkItem> {
  let probe: api.WorkItem | null;
  try {
    probe = await r.hub.getWorkItem(wi);
  } catch (err) {
    if (claimRefused(err)) throw new WrappedError(`runtime: ${wi}: work-item probe refused (not claiming): `, err);
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, `${wi}: work-item probe failed (not claiming; retry later): ${errorText(err)}`);
  }
  if (!probe || !probe.project) throw new Error(`runtime: ${wi}: work-item probe answered no project (not claiming)`);
  if (!probe.id) throw new Error(`runtime: ${wi}: work-item probe answered no id (not claiming)`);
  return probe;
}

/** Runtime.claim (runtime.go:876): one start of id, run to its end on id's actor (journal → claim → placeholder → scene → engine). */
export async function claim(r: Runtime, signal: AbortSignal | null, spelling: string, id: string, opts: StartOpts): Promise<void> {
  const ex = jobOf(r, id);
  if (ex !== null && ex.state !== StatePaused && ex.state !== StateClaiming) throw alreadyActive(id, ex.state);
  if (stopped(r, signal)) throw claimDeferredError(id);
  const [sessionID, replay] = await claimIntent(r, id);
  try {
    await noteClaiming(r, id, sessionID, opts.models ?? null);
  } catch (err) {
    throw new WrappedError(`runtime: ${id}: claiming journal write failed (refusing to claim): `, err);
  }
  at('claim.before-answer');
  const bare = newJob({ wi: id, sessionID });
  let resp: api.SessionClaimResponse;
  try {
    // a work item filed with no lane pin gets the one its lane set resolves now: AIHub writes it on its first claim
    // only, in the claim's own transaction (and ignores it on any other claim, or when it is too old to know pins)
    const req: api.SessionClaimRequest = { work_item_id: id, session_id: sessionID, machine_id: r.cfg.machineID ?? '' };
    if (opts.lane?.backfill && opts.lane.pin) req.lane_pin = opts.lane.pin;
    resp = await r.hub.sessionClaim(req);
  } catch (err) {
    if (!claimRefused(err)) {
      // transport loss, timeout or a hub 5xx: the claim MAY have been committed with the answer lost — the journal
      // entry (the only copy of the secret) is kept and the retry replays it
      throw new PfError(
        ERROR_CODES.ErrDaemonHubUnavailable,
        `${id}: claim answer lost (claiming journal kept; the retry replays the same claim): ${errorText(err)}`,
      );
    }
    // a replay of a claim whose verify matched: the session is open at the hub under our secret — end it blocked
    if (replay) return abandonClaim(r, bare, asErr(err), 'the replayed claim of an open session was refused: ' + errorText(err));
    // the hub refused: the claim never opened, nothing can dangle
    await clearClaimingSession(r, id, sessionID);
    throw err;
  }
  const cid = claimAnswerID(resp);
  if (cid !== id) {
    const cerr = new Error(`runtime: ${id}: the claim answer names work item ${cid}`);
    return abandonClaim(r, bare, cerr, cerr.message);
  }
  at('claim.after-answer');
  const [j, cctx] = await claimPlaceholder(r, signal, spelling, sessionID, resp, opts);
  opts.onClaimed?.();
  let { note, err: sceneErr } = await claimScene(r, cctx, j, resp.claim);
  if (sceneErr === null && opts.ownerMessage) {
    try {
      await appendAsk(j.capsuleDir, opts.ownerMessage);
    } catch (err) {
      note = 'the owner message that woke the work item was not recorded: ' + errorText(err);
      sceneErr = asErr(err);
    }
  }
  return finishClaim(r, signal, j, sceneErr, note);
}

/** alreadyActive (runtime.go:939): the DAEMON-409 refusal of a start of a work item this station holds. */
export function alreadyActive(id: string, st: JobState): PfError {
  return new PfError(ERROR_CODES.ErrDaemonConflict, `${id} already active (state ${st})`);
}

/** claimRefused (runtime.go:946): the hub's own typed refusal (a PfError whose status is < 500). */
export function claimRefused(err: unknown): boolean {
  const ae = asPfError(err);
  return ae !== null && ae.httpStatus < 500;
}

/** hubUnavailable (runtime.go:952): the typed transient (DAEMON-503) an actor retries. */
export function hubUnavailable(err: unknown): boolean {
  return asPfError(err)?.code === ERROR_CODES.ErrDaemonHubUnavailable;
}

/**
 * Runtime.claimIntent (runtime.go:963): the session secret this start claims with — a journaled one whose session
 * still holds the work item (replay), else a fresh one; a verify outage rejects DAEMON-503 (journal kept).
 */
export async function claimIntent(r: Runtime, id: string): Promise<[sessionID: string, replay: boolean]> {
  const rec = (await loadClaiming(r)).get(id) ?? null;
  if (rec !== null && rec.session_id) {
    let matches = false;
    try {
      matches = (await r.hub.sessionVerify(rec.work_item_id, rec.session_id)).matches;
    } catch (verr) {
      if (!claimRefused(verr)) {
        throw new PfError(
          ERROR_CODES.ErrDaemonHubUnavailable,
          `${id}: verify of the journaled claim failed (claiming journal kept; retry later): ${errorText(verr)}`,
        );
      }
    }
    if (matches) return [rec.session_id, true];
    await clearClaimingSession(r, id, rec.session_id);
  }
  return [mintSessionID(), false];
}

/**
 * Runtime.claimPlaceholder (runtime.go:991): the post-claim bookkeeping of one open claim; the job enters the table
 * CLAIMING with the abortable signal its clone and materialize run under. Every failure is compensated
 * (abandonClaim) and rejects.
 */
export async function claimPlaceholder(
  r: Runtime,
  signal: AbortSignal | null,
  spelling: string,
  sessionID: string,
  resp: api.SessionClaimResponse,
  opts: StartOpts,
): Promise<[j: JobCore, cctx: AbortSignal]> {
  const c = resp.claim;
  const id = claimAnswerID(resp);
  const fp = sessionFingerprint(sessionID);
  const bare = newJob({ wi: id, sessionID });
  if (c.session_fingerprint && c.session_fingerprint !== fp) {
    // the server computed a different fingerprint for our secret: the answer belongs to another session
    throw new Error(`runtime: ${id}: claim answer fingerprint ${c.session_fingerprint} does not match this session (${fp})`);
  }
  const ex = jobOf(r, id);
  if (ex !== null) {
    // a retained paused record or a journal placeholder: the new claim owns the WI (prepareCapsule quarantines the old scene)
    dropJob(r, ex);
    await persistLog(r, id);
  }
  noteAlias(r, spelling, id);
  // the workspace yaml governs this claim, loaded fresh: an edit since the pre-check ends the open claim blocked
  try {
    await loadWorkspace(r, resp.work_item.project);
  } catch (werr) {
    const ae = asPfError(werr);
    return abandonClaim(r, bare, asErr(werr), ae !== null && ae.detail !== '' ? ae.detail : errorText(werr));
  }
  // the manual `pf submit --models` list is station-local: a submit that carries one records it; a re-claim
  // carries none and the engine reads the recorded one back at every dispatch (Go's read-back here is unused)
  const manual = opts.models ?? null;
  if (manual !== null && manual.length > 0) await saveManualModels(r, id, manual);
  const j = newJob({
    wi: id,
    project: resp.work_item.project,
    slug: resp.work_item.slug,
    sessionID,
    sessionFingerprint: fp,
    state: StateClaiming,
    verified: true,
    git: {
      workItemID: id,
      capsuleDir: '',
      gitDir: gitDirFor(r, id),
      remoteURL: remoteURLFor(r, id),
      username: id,
      secret: sessionID, // v1.5: the session secret IS the push password
      eventSink: gitEventSink(r, id),
      // once-per-repo carrier_push_failed state: per job, so a re-claim alerts afresh
      carrierAlerts: new CarrierAlerts(),
    },
    bundleName: c.bundle_name,
    repos: c.repos ?? null,
    item: resp.work_item,
    origin: opts.origin ?? null,
  });
  // the capsule routes by the claim answer's project through the inverse mapping; an unmapped answer touches no capsule
  let capDir: string;
  try {
    capDir = capsuleDirForProject(r, j.project, pathName(j.slug, id));
  } catch {
    const err2 = unmappedProjectError(j.project);
    return abandonClaim(r, j, err2, err2.detail);
  }
  j.capsuleDir = capDir;
  j.git.capsuleDir = capDir;
  j.transcript = sessionPathFor(j.capsuleDir, fp);
  // the claim materializes the lane the pre-claim check judged; without one staged for this bundle and pin (a
  // journal replay, or an answer naming another lane or pin than the probe did) the lane is staged and judged now.
  // A pre-claim verdict of unconfirmed looser keys is judged again too (polyforge#305 F4): this host may have
  // confirmed them while the claim waited its turn or was on the wire, and the stale verdict would end the claim
  // blocked on keys already confirmed; the pre-claim check stays the fast refusal before any claim.
  const pin = resp.work_item.lane_pin ?? null;
  const stale = (opts.lane?.unconfirmed ?? []).length > 0;
  if (opts.lane && !stale && opts.lane.bundle === j.bundleName && (pin === null || samePin(opts.lane.pin, pin))) {
    j.lane = opts.lane;
  } else {
    try {
      j.lane = await coreSeams.stageCheckedLane(r, r.scene, j.wi, j.project, j.bundleName, pin);
    } catch (ferr) {
      return abandonClaim(r, j, asErr(ferr), errorText(ferr));
    }
  }
  // a pinned version this Cell's credential cannot read ends blocked with the reason, before any capsule exists
  if (j.lane?.unreadable) {
    const note = `${j.lane.unreadable}; nothing ran and the work item is blocked — run it on a machine whose AIHub credential reads its project, or cancel it`;
    return abandonClaim(r, j, new PfError(ERROR_CODES.ErrDaemonConflict, note), note);
  }
  // OD-AM15: a public version loosening access keys this host has not confirmed never runs silently — the claim
  // ends blocked naming them, before any capsule exists; once confirmed here, pf resume claims it again
  const unconfirmed = j.lane?.unconfirmed ?? [];
  if (unconfirmed.length > 0) {
    const note = relaxationNote(j.wi, j.project, j.lane!.pin ?? null, unconfirmed);
    return abandonClaim(r, j, new PfError(ERROR_CODES.ErrDaemonConflict, note), note);
  }
  const ctl = new AbortController();
  // the clone runs under the caller's signal and the shutdown's: either aborts it, as does claimCancel
  const cctx = AbortSignal.any(signal !== null ? [ctl.signal, r.signal, signal] : [ctl.signal, r.signal]);
  j.claimCancel = () => ctl.abort();
  putJob(r, j);
  return [j, cctx];
}

/** Runtime.claimScene (runtime.go:1086): prepare → adopt → sealed-head guard → materialize; answers the close note and the error (both null/"" on success). */
export async function claimScene(r: Runtime, signal: AbortSignal, j: JobCore, c: api.SessionClaim): Promise<{ note: string; err: Error | null }> {
  if (signal.aborted) {
    const err = ctxErr(signal);
    return { note: err.message, err };
  }
  try {
    await coreSeams.prepareCapsule(r, signal, j);
  } catch (err) {
    return { note: 'prepare capsule: ' + errorText(err), err: asErr(err) };
  }
  // an exported capsule chain staged by `pf submit --adopt-capsule` is grafted into the fresh clone and published first
  try {
    await coreSeams.adoptStaged(r, r.scene, signal, j);
  } catch (err) {
    return { note: errorText(err), err: asErr(err) };
  }
  try {
    await verifySealedHead(r, signal, j, c);
  } catch (err) {
    return { note: errorText(err), err: asErr(err) };
  }
  try {
    await coreSeams.materialize(r, r.scene, signal, j);
  } catch (err) {
    // a typed task-repo clone failure (DAEMON-507) keeps its detail as the close note
    const ae = asPfError(err);
    const note = ae !== null && ae.code === ERROR_CODES.ErrDaemonSpawnFail && ae.detail !== '' ? ae.detail : errorText(err);
    return { note, err: asErr(err) };
  }
  return { note: '', err: null };
}

/** Runtime.finishClaim (runtime.go:1120): settles a CLAIMING job (operator close, shutdown deferral, D5 compensation, or the engine and RUNNING). */
export async function finishClaim(r: Runtime, signal: AbortSignal | null, j: JobCore, sceneErr: Error | null, note: string): Promise<void> {
  const cancel = j.claimCancel;
  const cc = j.claimClose;
  j.claimCancel = null;
  j.claimClose = null;
  cancel?.();
  if (cc !== null) {
    // the close's own outcome goes to the Stop that asked for it; the start answers the settled close either way
    try {
      await closeClaim(r, j, cc.reason);
      cc.err = null;
    } catch (err) {
      cc.err = asErr(err);
    }
    cc.settled = true;
    throw new Error(`${ErrClaimClosed.message}: ${j.wi} (${cc.reason})`, { cause: ErrClaimClosed });
  }
  if (stopped(r, signal)) {
    // the shutdown DEFERS the claim: the placeholder goes, the journal entry stays and the next start replays it
    dropJob(r, j);
    process.stderr.write(`runtime: ${j.wi}: claim deferred by the shutdown (claiming journal kept; the next start replays it)\n`);
    throw claimDeferredError(j.wi);
  }
  if (sceneErr !== null) {
    dropJob(r, j);
    return abandonClaim(r, j, sceneErr, note);
  }
  if (!r.cfg.agentStarter) {
    const err = new Error(
      'runtime misassembly: no execution engine bound (Config.agentStarter is null) — the legacy in-package WI-Agent engine was deleted (polyforge#106); the station binds the driver bridge starter unconditionally at assembly',
    );
    dropJob(r, j);
    return abandonClaim(r, j, err, err.message);
  }
  // the derivation advances the counter so RTStarted carries spawn_n ≥ 1 (observe refuses to monitor ≤ 0)
  try {
    await r.lc.startEngine(signal ?? background, j, '');
  } catch (err) {
    dropJob(r, j);
    // nothing runs behind the shutdown: the claim is deferred like any the shutdown caught
    if (isErr(err, errEngineStopped)) throw claimDeferredError(j.wi);
    return abandonClaim(r, j, asErr(err), 'driver start: ' + errorText(err));
  }
  transition(j, StateRunning);
  // the start settled: the journal entry has done its job once the RUNNING record is durable
  if (await persistLog(r, j.wi)) await clearClaiming(r, j.wi);
  // the secret rides in-process to the observe lane only (its session revalidation needs it)
  send(r, { kind: RTStarted, spawn_n: j.spawnN, work_item: j.wi, agent_pid: j.agentPID, session_id: j.sessionID });
}

/** unmappedProjectError (runtime.go:1175): the typed DAEMON-412 placement refusal. */
export function unmappedProjectError(project: string): PfError {
  return new PfError(
    ERROR_CODES.ErrDaemonUnmappedProject,
    `project ${gostd.goQuote(project)} is not in the [workspace] mapping of this machine — the claim is refused before any capsule is created; add the project to a [workspace."<path>"] section in the config (\`pf doctor\` checks the mapping)`,
  );
}

/** Runtime.LoadWorkspace (runtime.go:1196): the project's workspace yaml, fresh; DAEMON-412 unmapped, DAEMON-414 refused, null absent. */
export async function loadWorkspace(r: Runtime, project: string): Promise<WorkspaceConfig | null> {
  let ws: string;
  try {
    ws = plan(r).workspaceFor(project);
  } catch {
    throw unmappedProjectError(project);
  }
  try {
    return await loadWorkspaceFile(ws);
  } catch (err) {
    throw new PfError(
      ERROR_CODES.ErrDaemonWorkspaceYaml,
      `the workspace yaml of project ${gostd.goQuote(project)} refused the claim before it was made (the work item stays queued): ${errorText(err)}`,
    );
  }
}

/** EvClaimPausedEndedBlocked (runtime.go:1215): a pause that landed while the claim materialized ended blocked. */
export const EvClaimPausedEndedBlocked = 'claim_paused_ended_blocked';

/** Runtime.CheckBundle (runtime.go:1225): the pre-claim lane read of the work item's pin (none: its lane set); rejects DAEMON-414. */
export async function checkBundle(r: Runtime, wi: string, project: string, bundle: string, pin: api.LanePin | null = null): Promise<void> {
  if (bundle === '') return;
  const refused = 'the workflow bundle of ' + wi + ' refused the claim before it was made (the work item stays queued): ';
  if (bundle === SharedDir) {
    throw new PfError(
      ERROR_CODES.ErrDaemonWorkspaceYaml,
      refused + `${gostd.goQuote(SharedDir)} holds the shared step definitions and is not a workflow bundle`,
    );
  }
  let ferr: unknown = null;
  let lane: Lane | null = null;
  try {
    lane = await readLane(r, project, bundle, pin);
  } catch (err) {
    // a pinned version this Cell cannot read is no pre-claim refusal: the claim ends the work item blocked with why
    if (err instanceof PinUnreadable) return;
    ferr = err;
  }
  if (ferr === null && lane === null) ferr = bundleNotInstalled(r, project, bundle, pin);
  if (ferr !== null) throw new PfError(ERROR_CODES.ErrDaemonWorkspaceYaml, refused + errorText(ferr));
}

/** LaneMissingDetail (runtime.go:1252): the WFC-123 refusal text of a lane the set does not carry. */
export function laneMissingDetail(bundle: string, set: LaneSet): string {
  let where = `${set.builtin} has no ${bundle}/${WorkflowFile}`;
  if (set.installed.length > 0) where += `, the project installs no public workflow of that name`;
  if (set.user !== '') where += `, and neither has the workspace's user lanes ${set.user}`;
  return `${CodeLaneMissing} the work item's lane ${bundle} is not in this daemon's lane set (${where}); nothing is claimed — re-bind a queued work item to an installed lane (pf file edit <wi> --bundle <lane>), cancel any other and file it again`;
}

/** pinMissingDetail: the WFC-123 refusal text of a pinned lane this host cannot carry (dev.31 REG-HOST). */
export function pinMissingDetail(bundle: string, pin: api.LanePin, set: LaneSet): string {
  const tail = 'nothing is claimed — the work item stays queued for a host that carries it';
  const what = `${CodeLaneMissing} the work item's lane ${bundle} is pinned to ${pinText(pin)}`;
  if (pin.source === SourceBuiltin) {
    return `${what}, and this host's release ships no such lane (${set.builtin} has no ${bundle}/${WorkflowFile}) nor does the project install the official lane ${bundle}: install the official lane ${bundle} from the workflow market; ${tail}`;
  }
  if (pin.source === SourceWorkspace) {
    return `${what}, and ${set.user !== '' ? `the workspace's user lanes ${set.user} have no ${bundle}` : 'this host maps no workspace for its project'}; ${tail}`;
  }
  if (pin.source === SourcePublic) {
    if (set.builtin !== '' && lanePresent(set.builtin, bundle)) {
      return `${what}, and this host's release ships a built-in lane named ${bundle}: a public workflow named like a built-in lane is not selectable here; ${tail}`;
    }
    return `${what}, and this daemon reads no AIHub workflow registry; ${tail}`;
  }
  return `${what}, a lane source this pf does not know; ${tail}`;
}

/** Runtime.laneSet (runtime.go:1266): the built-in lanes, the project's installed public workflows (as last read) and the user lanes of its workspace. */
export function laneSet(r: Runtime, project: string): LaneSet {
  let ws = '';
  try {
    ws = plan(r).workspaceFor(project);
  } catch {
    ws = ''; // an unmapped project sees the built-in lanes alone
  }
  return LaneSet.forWorkspace(r.cfg.workflowsDir ?? '', ws, r.cfg.publicLanes?.known() ?? []);
}

/** refreshInstalls: the AIHub's lane installs read now (best effort: a failed read keeps the last one). */
export async function refreshInstalls(r: Runtime): Promise<void> {
  if (!r.cfg.publicLanes || !r.cfg.workflowsDir) return;
  await r.cfg.publicLanes.refresh().catch((err: unknown) => {
    process.stderr.write(`runtime: the installed public workflows were not read (the last read stands): ${errorText(err)}\n`);
  });
}

/** Where one claim reads its lane: the directory and source, the pin it answers and whether that pin is a backfill. */
export interface ResolvedLane {
  dir: string;
  source: string;
  pin: api.LanePin | null;
  backfill: boolean;
  /** a workspace pin's bound content hash when the lane differs from it now (owner ruling ①: run it, record it) */
  boundHash?: string;
}

/**
 * resolveLane: the lane the work item runs (dev.31 REG-HOST, workflow-design §5.3) — its pin's source when it has
 * one (a built-in pin this host's Bundle, a public pin its version by content hash: the lane cache, else AIHub; a
 * workspace pin the workspace's lane as it stands, its drift from the pinned hash answered as boundHash), else the
 * name in the project's lane set as last read, with the pin a first claim writes. null when this host cannot carry
 * it; rejects a failed fetch.
 */
export async function resolveLane(r: Runtime, project: string, bundle: string, pin: api.LanePin | null): Promise<ResolvedLane | null> {
  let set = laneSet(r, project);
  if (set.builtin === '') return null;
  if (pin === null) {
    if (!set.resolve(bundle).ok && r.cfg.publicLanes) {
      // a name in no source as last read: it may have been installed since (read again, at most every recentMs)
      const installed = await r.cfg.publicLanes.recent().catch(() => null);
      if (installed !== null) set = new LaneSet(set.builtin, set.user, installed);
    }
    const res = set.resolve(bundle);
    if (!res.ok) return null;
    const own = pinFor(set, bundle);
    if (res.source === SourcePublic && own !== null && r.cfg.publicLanes) await r.cfg.publicLanes.fetch(own.name, own.hash ?? '');
    return { dir: res.dir, source: res.source, pin: own, backfill: own !== null };
  }
  if (pin.source === SourceBuiltin) {
    if (lanePresent(set.builtin, bundle)) return { dir: join(set.builtin, bundle), source: SourceBuiltin, pin, backfill: false };
    if (!r.cfg.publicLanes) return null;
    let inst = builtinStandIn(set, bundle);
    if (inst === null) {
      // the installs as last read may predate the official lane's install (or this start)
      const installed = await r.cfg.publicLanes.recent().catch(() => null);
      if (installed !== null) inst = builtinStandIn(new LaneSet(set.builtin, set.user, installed), bundle);
    }
    if (inst === null) return null;
    return { dir: await r.cfg.publicLanes.fetch(inst.name, inst.hash, inst.version), source: SourcePublic, pin, backfill: false };
  }
  if (pin.source === SourceWorkspace) {
    if (set.user === '' || !lanePresent(set.user, bundle)) return null;
    const dir = join(set.user, bundle);
    // owner ruling ①: a workspace lane edited since the bind runs as it stands now; the drift is recorded
    let now = '';
    try {
      now = laneDirHash(dir);
    } catch {
      now = '';
    }
    const drift = now !== '' && (pin.hash ?? '') !== '' && now !== pin.hash;
    return { dir, source: SourceWorkspace, pin, backfill: false, ...(drift ? { boundHash: pin.hash } : {}) };
  }
  if (pin.source !== SourcePublic || lanePresent(set.builtin, bundle) || !r.cfg.publicLanes) return null;
  return { dir: await r.cfg.publicLanes.fetch(pin.name, pin.hash ?? '', pin.version), source: SourcePublic, pin, backfill: false };
}

/** Runtime.bundleNotInstalled (runtime.go:1277): the WFC-123 refusal; null when no workflows dir is configured. */
export function bundleNotInstalled(r: Runtime, project: string, bundle: string, pin: api.LanePin | null = null): Error | null {
  if (!r.cfg.workflowsDir) return null;
  const set = laneSet(r, project);
  return new Error(pin === null ? laneMissingDetail(bundle, set) : pinMissingDetail(bundle, pin, set));
}

/** bundleKey: the key refusedBundles answers one work item's lane under: `<project> <lane>`, then its pin when it has one. */
export function bundleKey(project: string, bundle: string, pin: api.LanePin | null = null): string {
  return pin === null ? project + ' ' + bundle : project + ' ' + bundle + ' ' + pinText(pin);
}

/** Runtime.RefusedBundles (runtime.go:1289): bundleKey → the refusal checkBundle would answer. */
export async function refusedBundles(
  r: Runtime,
  pairs: readonly (readonly [project: string, lane: string, pin?: api.LanePin | null])[],
): Promise<Map<string, Error>> {
  const bad = new Map<string, Error>();
  const seen = new Set<string>();
  for (const [project, bundle, pin = null] of pairs) {
    const key = bundleKey(project, bundle, pin);
    if (bundle === '' || seen.has(key)) continue;
    seen.add(key);
    let err: Error | null = null;
    let lane: Lane | null = null;
    try {
      lane = await readLane(r, project, bundle, pin);
    } catch (e) {
      if (e instanceof PinUnreadable) continue; // claimable: the claim ends it blocked with the reason
      err = asErr(e);
    }
    if (err === null && lane === null) err = bundleNotInstalled(r, project, bundle, pin);
    if (err !== null) bad.set(key, err);
  }
  return bad;
}

/** Runtime.readLane (runtime.go:1314): the lane of the pin (none: the set's) through the one loader; null when absent or no workflows dir; rejects the wrapped refusal. */
export async function readLane(r: Runtime, project: string, bundle: string, pin: api.LanePin | null = null): Promise<Lane | null> {
  if (bundle === '' || !r.cfg.workflowsDir) return null;
  const res = await resolveLane(r, project, bundle, pin);
  if (res === null) return null;
  const { lane, errors } = loadLane(res.dir, res.source, join(r.cfg.workflowsDir, SharedDir));
  const error = asLoadError(res.dir, errors);
  if (error !== null) throw new WrappedError(`workflow bundle ${bundle} refused: `, error);
  return lane;
}

/** relaxationNote: the blocked reason of a claim whose public version loosens unconfirmed access keys (OD-AM15). */
export function relaxationNote(wi: string, project: string, pin: api.LanePin | null, keys: readonly string[]): string {
  const v = pin === null ? 'its lane' : `the public workflow ${pinText(pin)}`;
  const install = pin === null ? '' : ` (pf workflows install ${pin.name}@v${pin.version ?? 0} --project ${project})`;
  return `${v} loosens access keys this host has not confirmed: ${keys.join(', ')} — nothing ran and the work item is blocked; ` +
    `confirm them on this host (the work item page's confirm and continue, or install or clone that version on this host${install}), then pf resume ${wi}`;
}

/** EvLaneChanged: the station event of a claim whose lane differs from what the work item ran or was bound to. */
export const EvLaneChanged = 'lane_changed';

/**
 * laneChanged: a claim's lane differs from the snapshot the capsule carried (a host Bundle of another release, a
 * workspace lane edited since, an explicit re-pin) or — a first claim of a workspace pin — from the content hash the
 * bind recorded: one daemon log line, one lane_changed event in the station's events log, and, over an existing
 * hand-off document (a re-claim), one event section in artifacts/handoff.md so the steps after see it. Never rejects.
 */
export async function laneChanged(r: Runtime, j: JobCore, source: string, before: string, after: string, why: string): Promise<void> {
  process.stderr.write(`runtime: ${j.wi}: the lane ${j.bundleName} (${source}) differs from ${why}: ${before} → ${after}\n`);
  // the station's durable events log carries it on every claim (pf watch, the work item page)
  r.cfg.eventTap?.(j.wi, EvLaneChanged, { lane: j.bundleName, source, before, after, against: why });
  try {
    await stat(handoffPath(j.capsuleDir));
  } catch {
    return; // a first claim: no hand-off document yet (the driver writes its opening); the event stands
  }
  const lang = r.cfg.live?.getAgentLanguage() ?? '';
  const l = labelsOf(lang);
  const c = laneChangedLabels(lang);
  const stampAt = gostd.formatRFC3339NanoUTC(BigInt(Date.now()) * 1_000_000n);
  const b = `\n---\n\n## ${l.event} · ${c.title} · ${stampAt}\n\n<!-- ${l.eventNote} -->\n\n- ${sprintf(c.text, j.bundleName, source, before, after)}\n`;
  await appendHandoff(j.capsuleDir, b).catch((err: unknown) => {
    process.stderr.write(`runtime: ${j.wi}: the hand-off event of the changed lane could not be appended: ${errorText(err)}\n`);
  });
}

/**
 * Runtime.abandonClaim (runtime.go:1333): the D5 compensation — SessionEnd(parked), else the end_pending job and
 * its retry; clears the claiming journal entry. Always rejects with origErr.
 */
export async function abandonClaim(r: Runtime, j: JobCore, origErr: Error, note: string): Promise<never> {
  try {
    await r.hub.sessionEnd(j.wi, { session_id: j.sessionID, status: StatusParked, note: parkNote(ParkEngine, note) });
  } catch (err) {
    process.stderr.write(`runtime: ${j.wi}: session-end(parked) after failed start failed (kept end_pending, retrying): ${errorText(err)}\n`);
    if (!(await pendingClose(r, j, note))) throw origErr; // the secret is not durable elsewhere: the journal keeps it
  }
  await clearClaimingSession(r, j.wi, j.sessionID);
  throw origErr;
}

/** Runtime.pendingClose (runtime.go:1349): keeps a claim's session end_pending (persisted, retried); answers whether it is durable. */
export async function pendingClose(r: Runtime, j: JobCore, note: string): Promise<boolean> {
  j.state = StateEndPending;
  j.endNote = note;
  j.endPushGaveUp = true;
  j.agent = null;
  putJob(r, j);
  retry(r, j);
  return persistLog(r, j.wi);
}

/** Runtime.verifySealedHead (runtime.go:1371): the continue guard of a blocked seal; rejects DAEMON-518. */
export async function verifySealedHead(r: Runtime, signal: AbortSignal, j: JobCore, c: api.SessionClaim): Promise<void> {
  const sealedHead = c.sealed_head ?? '';
  const sealedMachine = c.sealed_machine ?? '';
  if (sealedHead === '' || sealedMachine === '') return;
  let at_ = '';
  let herr: unknown = null;
  try {
    at_ = await coreSeams.head(j.git);
  } catch (err) {
    herr = err;
  }
  const atHead = herr === null && at_ === sealedHead;
  if (sealedMachine === (r.cfg.machineID ?? '')) {
    if (atHead) return;
    let gen = '';
    let scene = '';
    for (const q of await coreSeams.quarantinedGitDirs(j.git.gitDir)) {
      if (!(await coreSeams.hasCommit(j.git, q, sealedHead))) continue;
      const s = j.capsuleDir + (q.startsWith(j.git.gitDir) ? q.slice(j.git.gitDir.length) : q);
      if (await exists(join(s, RelMaterializeMarker))) {
        gen = q;
        scene = s;
        break;
      }
      if (gen === '') gen = q;
    }
    if (gen !== '') {
      await coreSeams.adoptCommit(signal, j.git, sealedHead, gen);
      j.sealedScene = scene;
      process.stderr.write(`runtime: ${j.wi}: continuing from the sealed head ${sealedHead} adopted from ${gen}\n`);
      return;
    }
    throw new PfError(
      ERROR_CODES.ErrDaemonSealedHeadMismatch,
      `continue refused: the work item was sealed blocked by this machine (${gostd.goQuote(sealedMachine)}) at capsule head ${sealedHead}, but neither the aihub capsule (at ${gostd.goQuote(at_)}) nor any quarantined capsule of it on this machine holds that commit — accept losing that work with pf resume ${j.wi} --accept-lost-work, or abandon (pf cancel)`,
    );
  }
  if (atHead) return;
  throw new PfError(
    ERROR_CODES.ErrDaemonSealedHeadMismatch,
    `continue refused: the work item was sealed blocked by machine ${gostd.goQuote(sealedMachine)} at capsule head ${sealedHead}, but the aihub capsule this daemon cloned is at ${gostd.goQuote(at_)} (${herr === null ? '<nil>' : errorText(herr)}) — the sealing daemon's last push did not land; continue it on ${gostd.goQuote(sealedMachine)}, accept losing that work with pf resume ${j.wi} --accept-lost-work, or abandon (pf cancel)`,
  );
}

// ---------------------------------------------------------------------------
// Stop (runtime.go:1415-1909).

/** Runtime.Stop (runtime.go:1425): seals wi with a terminal reason, or the operator pause (reason paused), as a turn of its actor. */
export async function stop(r: Runtime, signal: AbortSignal | null, wi: string, reason: string): Promise<void> {
  const id = canonicalID(r, wi);
  const pre = jobOf(r, id);
  const cc = pre !== null ? requestClaimClose(pre, reason) : null;
  return call(r, signal, id, async () => {
    if (cc !== null && cc.settled) {
      if (cc.err !== null) throw cc.err;
      return;
    }
    const j = jobOf(r, id);
    if (j === null) throw new Error(`runtime: ${wi}: no active job`);
    const st = j.state;
    if (closeParked(j)) {
      // the parked close finishes by itself once the old Run exits; a second close would only park again
      throw parkedError(j, id);
    }
    if (st === StatePaused && closePending(record(j))) {
      // one close at a time: a repeat would arm another retry, or swap the pending verdict mid-close
      throw new PfError(ERROR_CODES.ErrDaemonConflict, `${id}: its ${j.stopReason} close is already in progress (${closeRetryNote(j)})`);
    }
    // a repeat pause: the pause holds — or, when its SessionEnd(paused) never landed, is settled now (S3)
    if (st === StatePaused && reason === FinishPaused) return r.lc.repeatPause(j);
    if (st === StateSealing || st === StateEndPending) {
      throw new PfError(ERROR_CODES.ErrDaemonConflict, `${id}: work item is ${st}; its close is already in progress (${closeRetryNote(j)})`);
    }
    if (st === StateClaiming) {
      throw new PfError(
        ERROR_CODES.ErrDaemonHubUnavailable,
        `${id}: the claim of this work item is still waiting for aihub; ${retryChainNote(j, 'retry later')}`,
      );
    }
    await r.lc.fence(j);
    await stopOp(r, signal, j, reason, false, '');
  });
}

/** job.requestClaimClose (runtime.go:1468): records a close on a CLAIMING job and aborts its clone; null when not claiming. */
export function requestClaimClose(j: JobCore, reason: string): claimClose | null {
  if (j.claimCancel === null) return null;
  j.claimClose ??= { reason, settled: false, err: null };
  j.claimCancel();
  return j.claimClose;
}

/** Runtime.closeClaim (runtime.go:1487): ends a CLAIMING job's session on the operator's request; rejects when the SessionEnd failed (kept end_pending). */
export async function closeClaim(r: Runtime, j: JobCore, reason: string): Promise<void> {
  dropJob(r, j);
  let status = reason;
  let note = 'closed by the operator while the claim was materializing (the agent never started)';
  if (reason === FinishPaused) {
    status = FinishBlocked;
    note = 'paused by the operator while the claim was materializing (the agent never started); pf resume re-claims it';
    tap(r, j.wi, EvClaimPausedEndedBlocked, { session_fingerprint: j.sessionFingerprint, note });
  }
  // the (partly) materialized scene never ran an agent and belongs to a session that ends here: move it aside
  try {
    await coreSeams.quarantineCapsule(j.capsuleDir, j.git.gitDir);
  } catch (err) {
    process.stderr.write(`runtime: ${j.wi}: quarantine of the closed claim's capsule failed (scene left in place): ${errorText(err)}\n`);
  }
  try {
    await endWithVerdict(r, j.wi, { session_id: j.sessionID, status, note: wistatus.closeStatus(status) === StatusParked ? parkNote(ParkEngine, note) : note });
  } catch (err) {
    process.stderr.write(
      `runtime: ${j.wi}: session-end(${wistatus.closeStatus(status)}) of the claim failed (kept end_pending; retried with backoff up to the chain's bound, or parked on a typed 4xx refusal): ${errorText(err)}\n`,
    );
    if (await pendingClose(r, j, note)) await clearClaimingSession(r, j.wi, j.sessionID);
    throw new WrappedError(
      `runtime: ${j.wi}: the claim was stopped but its session-end failed (the blocked close is retried with backoff up to the chain's bound, or parked on a typed 4xx refusal): `,
      err,
    );
  }
  await clearClaimingSession(r, j.wi, j.sessionID);
  if (status !== FinishBlocked) await clearManualModels(r, j.wi);
}

/**
 * endWithVerdict: the session end of a close verdict (req.status a protocol.Finish* word): its hub status sent,
 * wrapping first for a wrapped verdict — the hub takes done only from wrapping, and a repeated wrapping is the same
 * verdict, so a replay after a crash between the two ends the same way. inWrapping runs between the two: the close's
 * work that still needs the session.
 */
export async function endWithVerdict(r: Runtime, wi: string, req: api.SessionEndRequest, inWrapping: (() => Promise<void>) | null = null): Promise<void> {
  const status = wistatus.closeStatus(req.status);
  if (status === wistatus.StatusDone) {
    await r.hub.sessionEnd(wi, { session_id: req.session_id, status: wistatus.StatusWrapping });
    at('seal.wrapping');
    if (inWrapping !== null) await inWrapping();
  }
  await r.hub.sessionEnd(wi, { ...req, status });
}

/** Runtime.tap (runtime.go:1516): one runtime event (cfg.eventTap; none when unset). */
export function tap(r: Runtime, wi: string, kind: string, body: Record<string, unknown>): void {
  r.cfg.eventTap?.(wi, kind, body);
}

/** tap, resolved once the event is written: for an event that must be on disk before the state it reports. */
export async function tapDurable(r: Runtime, wi: string, kind: string, body: Record<string, unknown>): Promise<void> {
  await r.cfg.eventTap?.(wi, kind, body);
}

/** claimDeferredError (runtime.go:1525): the DAEMON-410 answer of a start the shutdown stopped. */
export function claimDeferredError(wi: string): PfError {
  return new PfError(
    ERROR_CODES.ErrDaemonGone,
    `${wi}: the daemon is shutting down; the start is deferred (a landed claim stays in the claiming journal and resumes at the next start)`,
  );
}

/** ErrClaimClosed (runtime.go:1532): Start's answer of a claim an operator close settled (wrapped, as Go's %w). */
export const ErrClaimClosed: Error = new Error('runtime: the claim was closed by the operator before its agent started');

/** IsClaimDeferred (runtime.go:1536): a Start error is the shutdown deferral (DAEMON-410). */
export function isClaimDeferred(err: unknown): boolean {
  return asPfError(err)?.code === ERROR_CODES.ErrDaemonGone;
}

/**
 * Runtime.supersede (runtime.go:1556): releases a work item another session holds; a live Run parks it (rejects the
 * parked 409). note is the event's note (dev.31 ROTDRAIN: a work item the AIHub no longer has says so).
 */
export async function supersede(
  r: Runtime, j: JobCore, kind: string, detail: string, currentFP: string, note = 'undelivered owner messages may be lost',
): Promise<void> {
  try {
    await r.lc.killAgentTree(j);
  } catch {
    // a Run that outlived its teardown may still write the capsule: the release parks and re-runs once it exits
    return r.lc.parkClose(j, parkKindRelease, kind, async () => {
      try {
        await supersede(r, j, kind, detail, currentFP, note);
      } catch {
        // parked again: its own waiter finishes it
      }
    });
  }
  r.tokens?.revokeWI(j.wi);
  try {
    await coreSeams.quarantineCapsule(j.capsuleDir, j.git.gitDir);
  } catch (err) {
    process.stderr.write(`runtime: ${j.wi}: superseded capsule quarantine failed (scene left in place): ${errorText(err)}\n`);
  }
  const body: Record<string, unknown> = { session_fingerprint: j.sessionFingerprint, note };
  if (detail !== '') body['detail'] = detail;
  if (currentFP !== '') body['current_fingerprint'] = currentFP;
  // the event lands before the record goes: a crash between them leaves the record, and the restart's verify
  // releases it again (the event may repeat, it is never lost)
  await tapDurable(r, j.wi, kind, body);
  at('supersede.between');
  dropJob(r, j);
  await persistLog(r, j.wi);
}

/** Runtime.releaseMonitor (runtime.go:1579): stops wi's observe monitor and waits until it is gone. */
export async function releaseMonitor(r: Runtime, wi: string): Promise<void> {
  await r.cfg.releaseMonitor?.(wi);
}

/** Runtime.release (runtime.go:1587): RTFinished superseded for a work item this station gave up. */
export function release(r: Runtime, wi: string): void {
  send(r, { kind: RTFinished, spawn_n: 0, work_item: wi, reason: FinishSuperseded });
}

/**
 * Runtime.stopOp (runtime.go:1604): one close to its end (or the pause, reason paused and not alreadySealing).
 * Rejects when the close stays pending (retried), is refused (parked) or parks on a live Run.
 */
export async function stopOp(r: Runtime, signal: AbortSignal | null, j: JobCore, reason: string, alreadySealing: boolean, note: string): Promise<void> {
  if (reason === FinishPaused && !alreadySealing) return pauseOp(r, j);
  const alreadyPushed = alreadySealing && j.sealedPush;
  const fromPaused = j.state === StatePaused;
  if (!alreadySealing) {
    // closing a RETAINED paused record has no SEALING hop — Paused → Done directly; its persisted terminal
    // stop_reason is the pending close
    if (!fromPaused) transition(j, StateSealing);
    j.stopReason = reason;
    j.sealedPush = false;
    j.endNote = note;
    await persistLog(r, j.wi);
  }
  // the six-layer teardown: no writer survives into the sealed scene. A driver Run that outlives its bounded
  // teardown is still a writer: the close parks in its persisted state and its waiter replays it once that Run exits.
  try {
    await r.lc.killAgentTree(j);
  } catch {
    return r.lc.parkClose(j, 'close', reason, async () => {
      try {
        await stopOp(r, r.signal, j, reason, j.state === StateSealing, note);
      } catch (perr) {
        process.stderr.write(`runtime: ${j.wi}: parked ${reason} close resumed and failed: ${errorText(perr)}\n`);
      }
    });
  }
  r.tokens?.revokeWI(j.wi);
  await releaseMonitor(r, j.wi);
  let finalReason: string;
  try {
    finalReason = await sealNetwork(r, j, reason, note, alreadyPushed);
  } catch (endErr) {
    // the close stays pending and this attempt's own retry replays it; a typed 4xx refusal (STALE_SESSION
    // excepted: the next reconcile finishes it locally) is final instead and parks the record
    const st = j.state;
    if (claimRefused(endErr) && !isStaleSession(endErr)) {
      await persistLog(r, j.wi);
      r.lc.parkRefused(j, EventCloseRefused, st, asErr(endErr));
      throw new WrappedError(`runtime: ${j.wi}: session-end failed (the hub refused the close; the record is parked, not retried): `, endErr);
    }
    if (st === StateSealing || (st === StatePaused && !alreadySealing)) {
      await persistLog(r, j.wi);
      retry(r, j);
    }
    throw new WrappedError(`runtime: ${j.wi}: session-end failed (the close stays pending, retrying): `, endErr);
  }
  at('seal.ended');
  try {
    await coreSeams.sealReadOnly(j.capsuleDir);
  } catch (err) {
    // a scene-preservation wart, not a seal failure: loud, non-fatal
    process.stderr.write(`runtime: ${j.wi}: read-only seal incomplete: ${errorText(err)}\n`);
  }
  transition(j, StateDone);
  dropJob(r, j);
  if (finalReason !== FinishBlocked) {
    // terminal here: the manual --models list and an unconsumed pending overlay die with it (a blocked end keeps
    // both for the re-claim)
    await clearManualModels(r, j.wi);
    await clearPendingOverrides(r, j.wi);
  }
  await persistLog(r, j.wi);
  send(r, { kind: RTFinished, spawn_n: 0, work_item: j.wi, reason: finalReason });
}

/** Runtime.sealNetwork (runtime.go:1692): the final push, the WIP lane and the fenced SessionEnd; answers the final verdict, rejects the SessionEnd's error. */
export async function sealNetwork(r: Runtime, j: JobCore, reason: string, note: string, alreadyPushed: boolean): Promise<string> {
  let finalReason = reason;
  let chainOK = true;
  let parkKind = '';
  if (!alreadyPushed) {
    await r.lc.syncLiveTranscript(j.capsuleDir);
    at('seal.committing');
    let perr: unknown = null;
    try {
      await sealPush(j, reason);
    } catch (err) {
      perr = err;
    }
    if (perr !== null) {
      process.stderr.write(`runtime: ${j.wi}: final push failed after retries: ${errorText(perr)}\n`);
      // one durable push_failed event per sealing series
      const noted = j.sealPushFailNoted;
      j.sealPushFailNoted = true;
      if (!noted) tap(r, j.wi, 'push_failed', pushFailedBody({ phase: 'seal', reason, error: errorText(perr) }, perr));
      finalReason = FinishBlocked;
      note = refusedPushNote(perr, note);
      chainOK = false;
      parkKind = ParkEnv;
    } else {
      j.sealedPush = true;
      at('seal.pushed');
    }
  }
  // the wrap attrs the lane's steps registered ride the wrap; a record that cannot be read never wraps without
  // them: the close fails closed to blocked, its note naming why
  let attrs: Record<string, unknown> | null = null;
  if (finalReason === FinishWrapped) {
    try {
      attrs = await wrapAttrs(j.capsuleDir);
    } catch (aerr) {
      process.stderr.write(`runtime: ${j.wi}: ${errorText(aerr)} — closing blocked instead of wrapping without it\n`);
      finalReason = FinishBlocked;
      note = handOffUnreadableNote(asErr(aerr));
      parkKind = ParkEngine;
    }
  }
  // task-repo uncommitted work: every close but wrapped snapshots it to refs/pf-wip; before SessionEnd, as the
  // session credential dies with it
  await r.lc.saveTaskWIP(j, finalReason !== FinishWrapped, chainOK);
  const req: api.SessionEndRequest = { session_id: j.sessionID, status: finalReason, note, attrs };
  if (finalReason === FinishBlocked) {
    try {
      req.head_sha = await coreSeams.head(j.git);
    } catch {
      req.head_sha = '';
    }
    if (parkKind === '') parkKind = (await parkKindOf(j.capsuleDir)) || ParkEngine;
    req.note = parkNote(parkKind, note);
  }
  // the wrap's marks and every end's run summary need the session: they are made before the end clears it — a done
  // end's in wrapping, after the marks, so the summary counts them
  const outcome = wistatus.closeStatus(finalReason);
  if (outcome !== wistatus.StatusDone) await writeRunSummary(r, j, outcome, note);
  await endWithVerdict(r, j.wi, req, async () => {
    await markOpenNotes(r.hub, j.wi);
    at('seal.notes-marked');
    await writeRunSummary(r, j, outcome, '');
  });
  return finalReason;
}

/**
 * The run summary of the end being sent (done, parked or failed; any other end writes none). Best effort: the
 * summary is a record of the run, not part of the close, so a failure only logs; a replayed close writes it again
 * and AIHub keeps one row per session and outcome.
 */
export async function writeRunSummary(r: Runtime, j: JobCore, outcome: string, reason: string): Promise<void> {
  if (outcome !== wistatus.StatusDone && outcome !== wistatus.StatusParked && outcome !== wistatus.StatusFailed) return;
  try {
    let notes: NotesCount | null = null;
    try {
      notes = countNotes((await r.hub.workItemNotes(j.wi)).notes ?? []);
    } catch {
      notes = null;
    }
    let laneVersion: number | null = null;
    try {
      laneVersion = (await r.hub.getWorkItem(j.wi)).lane_pin?.version ?? null;
    } catch {
      laneVersion = null;
    }
    const now = new Date().toISOString();
    const summary = await buildRunSummary({
      capsuleDir: j.capsuleDir, bundle: j.bundleName, outcome, reason, machine: r.cfg.machineID ?? '',
      laneVersion, notes, endedAt: now, writtenAt: now,
    });
    await r.hub.writeRunSummary(j.wi, summary);
    at('seal.summary-written');
  } catch (err) {
    process.stderr.write(`runtime: ${j.wi}: the ${outcome} run summary was not written: ${errorText(err)}\n`);
  }
}

/**
 * The wrap's default marks: every run note the run left open gets its kind's default (runnotes.DEFAULT_MARK); a
 * note a step already marked keeps its mark (only_open), so a repeated seal marks nothing twice. Best effort: a
 * note left open still counts as unresolved once the work item is done, so a failure only logs.
 */
export async function markOpenNotes(hub: Pick<seams.Aihub, 'workItemNotes' | 'markNote'>, wi: string): Promise<number> {
  let marked = 0;
  try {
    const list = await hub.workItemNotes(wi);
    for (const n of list.notes ?? []) {
      if (n.state !== 'open') continue;
      const kind = runnotes.kindOf(n.kind);
      if (kind === null) continue;
      await hub.markNote(wi, n.id, { state: runnotes.DEFAULT_MARK[kind], only_open: true });
      marked++;
    }
  } catch (err) {
    process.stderr.write(`runtime: ${wi}: the run notes left open keep no mark: ${errorText(err)}\n`);
  }
  return marked;
}

/** wrapAttrs (runtime.go:1764): the attrs a wrapped close carries (the wrap-attrs writes and the waivers); null when none; rejects an unreadable record. */
export async function wrapAttrs(capsuleDir: string): Promise<Record<string, unknown> | null> {
  let lines;
  try {
    lines = await readLedger(capsuleDir);
  } catch (err) {
    throw new WrappedError(`the call ledger (${StepCallsJSONL}) could not be read: `, err);
  }
  const attrs: Record<string, unknown> = {};
  let n = 0;
  for (const [name, value] of pendingWrapAttrs(lines)) {
    if (name === attrWaivers || name === attrReleasedReds) {
      process.stderr.write(`runtime: ${capsuleDir}: a step's wrap-attrs ${gostd.goQuote(name)} is dropped: the daemon writes it\n`);
      continue;
    }
    Object.defineProperty(attrs, name, { value: value ?? null, enumerable: true, writable: true, configurable: true });
    n++;
  }
  let asks;
  try {
    asks = await readAsks(capsuleDir);
  } catch (err) {
    throw new WrappedError(`the ask record (${AsksJSONL}) could not be read: `, err);
  }
  const ws = waivers(lines, asks);
  if (ws.length > 0) {
    attrs[attrWaivers] = new GoTyped(go.slice(Waiver), ws);
    n++;
  }
  let records;
  try {
    records = await readAcceptedReds(capsuleDir);
  } catch (err) {
    throw new WrappedError(`the release record (${AcceptedRedsFile}) could not be read: `, err);
  }
  const rs = releases(records, asks);
  if (rs.length > 0) {
    attrs[attrReleasedReds] = new GoTyped(go.slice(Release), rs);
    n++;
  }
  return n === 0 ? null : attrs;
}

/** attrWaivers (runtime.go:1795): the attrs key of the run's owner waivers. */
export const attrWaivers = 'waivers';

/** The attrs key of the run's owner releases of reds (who released which reds, at which step, on which message). */
export const attrReleasedReds = 'released_reds';

/** handOffUnreadableNote (runtime.go:1799): the blocked close's note when the hand-off could not be read. */
export function handOffUnreadableNote(err: Error): string {
  return (
    'workflow completed, but the work item is blocked instead of wrapped: ' +
    err.message +
    ' — wrapping without it would lose the hand-off attrs (the wrap-attrs and the waivers). Repair the named record in the capsule, then resume the work item so its close wraps with them'
  );
}

/** Runtime.pauseOp (runtime.go:1819): RUNNING → PAUSED persisted first, then finishPause. */
export async function pauseOp(r: Runtime, j: JobCore): Promise<void> {
  transition(j, StatePaused);
  j.stopReason = FinishPaused;
  j.sealedPush = false;
  j.cleanPause = true;
  j.pauseSettled = false;
  await persistLog(r, j.wi);
  at('pause.persisted');
  return finishPause(r, j);
}

/** Runtime.finishPause (runtime.go:1837): the teardown (a live Run parks), the agentless record, the network half, the observe release. */
export async function finishPause(r: Runtime, j: JobCore): Promise<void> {
  try {
    await r.lc.killAgentTree(j);
  } catch {
    return r.lc.parkClose(j, 'pause', FinishPaused, async () => {
      try {
        await finishPause(r, j);
      } catch (perr) {
        process.stderr.write(`runtime: ${j.wi}: parked pause resumed and failed: ${errorText(perr)}\n`);
      }
    });
  }
  r.tokens?.revokeWI(j.wi);
  // the retained record carries no live agent: the status face (and the restart's kill pass) read it agentless
  j.agentPID = 0;
  j.agentStartedAt = '';
  await persistLog(r, j.wi);
  try {
    await pauseNetwork(r, j);
  } catch (err) {
    throw new WrappedError(`runtime: ${j.wi}: session-end(paused) failed (record left paused; pause it again, or the next restart replays it): `, err);
  }
  j.pauseSettled = true;
  send(r, { kind: RTFinished, spawn_n: 0, work_item: j.wi, reason: FinishPaused });
}

/** Runtime.pauseNetwork (runtime.go:1866): commit+push (log-only), the WIP lane, SessionEnd(paused, clean_pause). */
export async function pauseNetwork(r: Runtime, j: JobCore): Promise<void> {
  await r.lc.syncLiveTranscript(j.capsuleDir);
  let perr: unknown = null;
  try {
    await sealPush(j, FinishPaused);
  } catch (err) {
    perr = err;
  }
  if (perr !== null) {
    process.stderr.write(`runtime: ${j.wi}: pause seal push failed after retries (local commit stands): ${errorText(perr)}\n`);
    tap(r, j.wi, 'push_failed', pushFailedBody({ phase: 'pause-seal', reason: FinishPaused, error: errorText(perr) }, perr));
  }
  await r.lc.saveTaskWIP(j, true, perr === null);
  await r.hub.sessionEnd(j.wi, { session_id: j.sessionID, status: StatusPaused, clean_pause: true });
}

/** pushFailedBody (runtime.go:1880): base plus the push error's structured facts (gitops.pushFailureFacts). */
export function pushFailedBody(base: Record<string, unknown>, perr: unknown): Record<string, unknown> {
  const facts = pushFailureFacts(perr);
  if (facts !== null) {
    for (const [k, v] of Object.entries(facts)) base[k] = v;
  }
  return base;
}

/** refusedPushNote (runtime.go:1891): a size refusal's summary ahead of note; note unchanged otherwise. */
export function refusedPushNote(perr: unknown, note: string): string {
  let ref: OversizeRefusal | null = null;
  for (let e: unknown = perr; e instanceof Error; e = e.cause) {
    if (e instanceof OversizeRefusal) {
      ref = e;
      break;
    }
  }
  if (ref === null) return note;
  return note === '' ? ref.summary() : ref.summary() + '; ' + note;
}

/** sealPush (runtime.go:1903): commits the capsule and pushes it, retrying the push twice; rejects the last push error. */
export async function sealPush(j: JobCore, reason: string): Promise<void> {
  let err: unknown = (await coreSeams.commitPush(null, j.git, 'seal: ' + reason)).err;
  for (let i = 0; i < 2 && err !== null; i++) {
    try {
      await coreSeams.push(j.git);
      err = null;
    } catch (e) {
      err = e;
    }
  }
  if (err !== null) throw err;
}

/** Runtime.DriverAnswerHandle (runtime.go:1921): the job's agent when it is a driver answer face, else null. */
export function driverAnswerHandle(r: Runtime, wi: string): DriverAnswerFace | null {
  const j = jobOf(r, canonicalID(r, wi));
  const h = j?.agent ?? null;
  if (h !== null && typeof (h as Partial<DriverAnswerFace>).ownerMessage === 'function') return h as unknown as DriverAnswerFace;
  return null;
}

// ---------------------------------------------------------------------------
// Helpers and test seams.

/** api.slugShape (api/types.go:131): the slug a path or ref may be built from. */
const slugShape = /^[a-z0-9][a-z0-9_-]{0,39}#[0-9]+$/;

/** OperatorAgentDirDefault (stepagentdir.go:174, D1c's): the operator's agent directory, $HOME/.pi/agent. */
function operatorAgentDirDefault(): string {
  const home = process.env['HOME'] ?? '';
  return home === '' ? join('.pi', 'agent') : join(home, '.pi', 'agent');
}

/** context.Background for the seams that take a non-null signal. */
const background: AbortSignal = new AbortController().signal;

/** Go's ctx.Err() of an aborted signal: deadline exceeded for a timeout, cancelled otherwise. */
function ctxErr(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return new Error(reason instanceof Error && reason.name === 'TimeoutError' ? 'context deadline exceeded' : 'context canceled', {
    cause: reason,
  });
}

/** The stderr line of a best-effort claim write that threw. */
function bestEffort(wi: string, what: string, err: unknown): void {
  process.stderr.write(`runtime: ${wi}: ${what} write failed: ${errorText(err)}\n`);
}

/** A thrown value as an Error. */
function asErr(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** errors.Is(err, target) along the cause chain. */
function isErr(err: unknown, target: Error): boolean {
  const seen = new Set<unknown>();
  for (let e: unknown = err; e instanceof Error && !seen.has(e); e = e.cause) {
    if (e === target) return true;
    seen.add(e);
  }
  return false;
}

/** os.Stat succeeded (a symlink followed). */
async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * workspace.Load (workspace.go:191): <root>/.polyforge.yaml read without blocking the loop, then the one strict
 * parse; null when absent. A read failure other than a missing file takes pf-core's loader for Go's exact
 * "unreadable: <PathError>" refusal.
 */
async function loadWorkspaceFile(ws: string): Promise<WorkspaceConfig | null> {
  const path = workspaceYAMLPath(ws);
  let raw: Buffer;
  try {
    raw = await readFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return loadWorkspaceYAML(ws); // the rare error path: Go's PathError text
  }
  return loadWorkspaceYAMLBytes(raw, path);
}

/**
 * The runtime core's test seams (Go's package-level `var …Fn` pattern; NOT part of the F18 surface): the scene
 * functions (D1f) and the capsule git calls (D3b) runtime.go makes. Tests swap a slot and restore it.
 */
export const coreSeams = {
  prepareCapsule,
  adoptStaged,
  materialize,
  quarantineCapsule,
  quarantinedGitDirs,
  sealReadOnly,
  stageCheckedLane,
  stageAdopt,
  commitPush,
  push,
  head,
  hasCommit,
  adoptCommit,
};
