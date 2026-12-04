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

import type { Queue } from '../../supervise/index.ts';
import type { runtime as seams } from '../../seams/index.ts';
import type { config } from '@polyforge/pf-core';
import type { api, protocol } from '@polyforge/pf-core/contract';
import type { PfError } from '@polyforge/pf-core/errors';
import type { Lane, LaneSet } from '@polyforge/pf-core/workflow';
import type { SceneHost } from '../scene/index.ts';
import type { claimClose, Config, JobCore, JobState, laneStage, RuntimeCore } from '../state/index.ts';
import type { Lifecycle, LifecycleFactory, TokenRevoker } from './lifecycle.ts';

type Aihub = seams.Aihub;
type Spawner = seams.Spawner;
type DriverAnswerFace = seams.DriverAnswerFace;

// ---------------------------------------------------------------------------
// The common/protocol and common/api names runtime.go speaks (not generated into pf-core's contract yet).

/** protocol.RTStarted / RTFinished (protocol.go:61,63): the RT→Observe message kinds. */
export const RTStarted = 'wi_started';
export const RTFinished = 'wi_finished';
/** protocol.OBNeedsRecovery / OBSuperseded (protocol.go:69,74): the Observe→RT message kinds. */
export const OBNeedsRecovery = 'wi_needs_recovery';
export const OBSuperseded = 'wi_superseded';
/** protocol.FinishWrapped / FinishFailed / FinishBlocked (protocol.go:93): the terminal close verdicts. */
export const FinishWrapped = 'wrapped';
export const FinishFailed = 'failed';
export const FinishBlocked = 'blocked';
/** protocol.FinishPaused / FinishSuperseded (protocol.go:104): the non-terminal observe releases. */
export const FinishPaused = 'paused';
export const FinishSuperseded = 'superseded';
/** api.StatusPaused / StatusBlocked (api/types.go:137): the SessionEnd statuses runtime.go names itself. */
export const StatusPaused = 'paused';
export const StatusBlocked = 'blocked';

/** api.SessionFingerprint (api/types.go:565): the PUBLIC handle of a session secret, hex(sha256(secret))[:16]. */
export function sessionFingerprint(sessionID: string): string {
  throw new Error('unimplemented: sessionFingerprint');
}

/** api.PathName (api/types.go:122): "<project>-<seq>" from a "<project>#<seq>" slug, else the id. */
export function pathName(slug: string, id: string): string {
  throw new Error('unimplemented: pathName');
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
  throw new Error('unimplemented: fill');
}

/** liveClaudeBin (runtime.go:716): the live claude binary when a live state is bound, else the startup value. */
export function liveClaudeBin(cfg: Config): string {
  throw new Error('unimplemented: liveClaudeBin');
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
  throw new Error('unimplemented: newRuntime');
}

/** The SceneHost of r (D1f F17 §2): r's lane reads and actor, and D1a's claim-time writes bound to r. */
export function sceneHost(r: Runtime): SceneHost {
  throw new Error('unimplemented: sceneHost');
}

/**
 * Runtime.Run (runtime.go:508): hands every Observe message to its work item's actor until signal aborts, drives
 * the paused records' revalidation at cfg.sessionRevalidateEveryMs, and cancels the actors at its end. Settles
 * when signal aborts.
 */
export async function run(r: Runtime, signal: AbortSignal): Promise<void> {
  throw new Error('unimplemented: run');
}

/** Runtime.applyOB (runtime.go:542): fences one OB message and runs what it calls for (a turn of wi's actor). */
export async function applyOB(r: Runtime, msg: protocol.OBMsg): Promise<void> {
  throw new Error('unimplemented: applyOB');
}

/** Runtime.send (runtime.go:567): queues one RT→Observe message (unbounded, never drops, never blocks). */
export function send(r: Runtime, msg: protocol.RTMsg): void {
  throw new Error('unimplemented: send');
}

/** Runtime.Close (runtime.go:574): the shutdown — aborts the actors' signal; never waits (drain does). Idempotent. */
export function close(r: Runtime): void {
  throw new Error('unimplemented: close');
}

/** Runtime.stopped (runtime.go:578): the shutdown (or the caller's signal) ended — an actor then starts no agent. */
export function stopped(r: Runtime, signal: AbortSignal | null): boolean {
  throw new Error('unimplemented: stopped');
}

/** Runtime.putJob (runtime.go:643): enters j in the job table (replacing any job of its work item). */
export function putJob(r: Runtime, j: JobCore): void {
  throw new Error('unimplemented: putJob');
}

/**
 * Runtime.dropJob (runtime.go:651): removes j (only if it is still its work item's job) and the aliases naming
 * it; the work item's tokens die with it.
 */
export function dropJob(r: Runtime, j: JobCore): void {
  throw new Error('unimplemented: dropJob');
}

/** Runtime.NoteAlias (runtime.go:669): alias (a slug or another non-canonical form) names canonical. */
export function noteAlias(r: Runtime, alias: string, canonical: string): void {
  throw new Error('unimplemented: noteAlias');
}

/**
 * Go's `&job{wi: …, …}` literal: a JobCore with every field at its Go zero value (git: the zero Opts) and init's
 * fields over them.
 */
export function newJob(init: Partial<JobCore> & { wi: string }): JobCore {
  throw new Error('unimplemented: newJob');
}

/** Runtime.capsuleDirForProject (runtime.go:727): <workspace>/capsules/<name>; throws config.UnmappedError when unmapped. */
export function capsuleDirForProject(r: Runtime, project: string, name: string): string {
  throw new Error('unimplemented: capsuleDirForProject');
}

/** Runtime.gitDirFor (runtime.go:735): <dataDir>/git/<wi>.git. */
export function gitDirFor(r: Runtime, wi: string): string {
  throw new Error('unimplemented: gitDirFor');
}

/** Runtime.remoteURLFor (runtime.go:739): <gitRemoteBase>/<wi>.git, "" when no base. */
export function remoteURLFor(r: Runtime, wi: string): string {
  throw new Error('unimplemented: remoteURLFor');
}

/** sessionPathFor (runtime.go:751): <capsule>/session/session-<token>.jsonl. */
export function sessionPathFor(capsuleDir: string, token: string): string {
  throw new Error('unimplemented: sessionPathFor');
}

/** mintSessionID (runtime.go:759): the v1.5 SECRET — 32 CSPRNG bytes, hex. */
export function mintSessionID(): string {
  throw new Error('unimplemented: mintSessionID');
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
  throw new Error('unimplemented: start');
}

/** Runtime.probeWorkItem (runtime.go:847): the canonical id and project; a hub refusal is final, a transport loss DAEMON-503. */
export async function probeWorkItem(r: Runtime, wi: string): Promise<api.WorkItem> {
  throw new Error('unimplemented: probeWorkItem');
}

/** Runtime.claim (runtime.go:876): one start of id, run to its end on id's actor (journal → claim → placeholder → scene → engine). */
export async function claim(r: Runtime, signal: AbortSignal | null, spelling: string, id: string, opts: StartOpts): Promise<void> {
  throw new Error('unimplemented: claim');
}

/** alreadyActive (runtime.go:939): the DAEMON-409 refusal of a start of a work item this station holds. */
export function alreadyActive(id: string, st: JobState): PfError {
  throw new Error('unimplemented: alreadyActive');
}

/** claimRefused (runtime.go:946): the hub's own typed refusal (a PfError whose status is < 500). */
export function claimRefused(err: unknown): boolean {
  throw new Error('unimplemented: claimRefused');
}

/** hubUnavailable (runtime.go:952): the typed transient (DAEMON-503) an actor retries. */
export function hubUnavailable(err: unknown): boolean {
  throw new Error('unimplemented: hubUnavailable');
}

/**
 * Runtime.claimIntent (runtime.go:963): the session secret this start claims with — a journaled one whose session
 * still holds the work item (replay), else a fresh one; a verify outage rejects DAEMON-503 (journal kept).
 */
export async function claimIntent(r: Runtime, id: string): Promise<[sessionID: string, replay: boolean]> {
  throw new Error('unimplemented: claimIntent');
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
  throw new Error('unimplemented: claimPlaceholder');
}

/** Runtime.claimScene (runtime.go:1086): prepare → adopt → sealed-head guard → materialize; answers the close note and the error (both null/"" on success). */
export async function claimScene(r: Runtime, signal: AbortSignal, j: JobCore, c: api.SessionClaim): Promise<{ note: string; err: Error | null }> {
  throw new Error('unimplemented: claimScene');
}

/** Runtime.finishClaim (runtime.go:1120): settles a CLAIMING job (operator close, shutdown deferral, D5 compensation, or the engine and RUNNING). */
export async function finishClaim(r: Runtime, signal: AbortSignal | null, j: JobCore, sceneErr: Error | null, note: string): Promise<void> {
  throw new Error('unimplemented: finishClaim');
}

/** unmappedProjectError (runtime.go:1175): the typed DAEMON-412 placement refusal. */
export function unmappedProjectError(project: string): PfError {
  throw new Error('unimplemented: unmappedProjectError');
}

/** Runtime.LoadWorkspace (runtime.go:1196): the project's workspace yaml, fresh; DAEMON-412 unmapped, DAEMON-414 refused, null absent. */
export async function loadWorkspace(r: Runtime, project: string): Promise<config.WorkspaceConfig | null> {
  throw new Error('unimplemented: loadWorkspace');
}

/** EvClaimPausedEndedBlocked (runtime.go:1215): a pause that landed while the claim materialized ended blocked. */
export const EvClaimPausedEndedBlocked = 'claim_paused_ended_blocked';

/** Runtime.CheckBundle (runtime.go:1225): the pre-claim lane read; rejects DAEMON-414. */
export async function checkBundle(r: Runtime, wi: string, project: string, bundle: string): Promise<void> {
  throw new Error('unimplemented: checkBundle');
}

/** LaneMissingDetail (runtime.go:1252): the WFC-123 refusal text of a lane the set does not carry. */
export function laneMissingDetail(bundle: string, set: LaneSet): string {
  throw new Error('unimplemented: laneMissingDetail');
}

/** Runtime.laneSet (runtime.go:1266): the built-in lanes plus the user lanes of project's workspace. */
export function laneSet(r: Runtime, project: string): LaneSet {
  throw new Error('unimplemented: laneSet');
}

/** Runtime.bundleNotInstalled (runtime.go:1277): the WFC-123 refusal; null when no workflows dir is configured. */
export function bundleNotInstalled(r: Runtime, project: string, bundle: string): Error | null {
  throw new Error('unimplemented: bundleNotInstalled');
}

/** Runtime.RefusedBundles (runtime.go:1289): `<project> <lane>` → the refusal checkBundle would answer. */
export async function refusedBundles(r: Runtime, pairs: readonly (readonly [project: string, lane: string])[]): Promise<Map<string, Error>> {
  throw new Error('unimplemented: refusedBundles');
}

/** Runtime.readLane (runtime.go:1314): the lane through the one loader; null when absent or no workflows dir; rejects the wrapped refusal. */
export async function readLane(r: Runtime, project: string, bundle: string): Promise<Lane | null> {
  throw new Error('unimplemented: readLane');
}

/**
 * Runtime.abandonClaim (runtime.go:1333): the D5 compensation — SessionEnd(blocked), else the end_pending job and
 * its retry; clears the claiming journal entry. Always rejects with origErr.
 */
export async function abandonClaim(r: Runtime, j: JobCore, origErr: Error, note: string): Promise<never> {
  throw new Error('unimplemented: abandonClaim');
}

/** Runtime.pendingClose (runtime.go:1349): keeps a claim's session end_pending (persisted, retried); answers whether it is durable. */
export async function pendingClose(r: Runtime, j: JobCore, note: string): Promise<boolean> {
  throw new Error('unimplemented: pendingClose');
}

/** Runtime.verifySealedHead (runtime.go:1371): the continue guard of a blocked seal; rejects DAEMON-518. */
export async function verifySealedHead(r: Runtime, signal: AbortSignal, j: JobCore, c: api.SessionClaim): Promise<void> {
  throw new Error('unimplemented: verifySealedHead');
}

// ---------------------------------------------------------------------------
// Stop (runtime.go:1415-1909).

/** Runtime.Stop (runtime.go:1425): seals wi with a terminal reason, or the operator pause (reason paused), as a turn of its actor. */
export async function stop(r: Runtime, signal: AbortSignal | null, wi: string, reason: string): Promise<void> {
  throw new Error('unimplemented: stop');
}

/** job.requestClaimClose (runtime.go:1468): records a close on a CLAIMING job and aborts its clone; null when not claiming. */
export function requestClaimClose(j: JobCore, reason: string): claimClose | null {
  throw new Error('unimplemented: requestClaimClose');
}

/** Runtime.closeClaim (runtime.go:1487): ends a CLAIMING job's session on the operator's request; rejects when the SessionEnd failed (kept end_pending). */
export async function closeClaim(r: Runtime, j: JobCore, reason: string): Promise<void> {
  throw new Error('unimplemented: closeClaim');
}

/** Runtime.tap (runtime.go:1516): one runtime event (cfg.eventTap; none when unset). */
export function tap(r: Runtime, wi: string, kind: string, body: Record<string, unknown>): void {
  throw new Error('unimplemented: tap');
}

/** claimDeferredError (runtime.go:1525): the DAEMON-410 answer of a start the shutdown stopped. */
export function claimDeferredError(wi: string): PfError {
  throw new Error('unimplemented: claimDeferredError');
}

/** ErrClaimClosed (runtime.go:1532): Start's answer of a claim an operator close settled (wrapped, as Go's %w). */
export const ErrClaimClosed: Error = new Error('runtime: the claim was closed by the operator before its agent started');

/** IsClaimDeferred (runtime.go:1536): a Start error is the shutdown deferral (DAEMON-410). */
export function isClaimDeferred(err: unknown): boolean {
  throw new Error('unimplemented: isClaimDeferred');
}

/** Runtime.supersede (runtime.go:1556): releases a work item another session holds; a live Run parks it (rejects the parked 409). */
export async function supersede(r: Runtime, j: JobCore, kind: string, detail: string, currentFP: string): Promise<void> {
  throw new Error('unimplemented: supersede');
}

/** Runtime.releaseMonitor (runtime.go:1579): stops wi's observe monitor and waits until it is gone. */
export async function releaseMonitor(r: Runtime, wi: string): Promise<void> {
  throw new Error('unimplemented: releaseMonitor');
}

/** Runtime.release (runtime.go:1587): RTFinished superseded for a work item this station gave up. */
export function release(r: Runtime, wi: string): void {
  throw new Error('unimplemented: release');
}

/**
 * Runtime.stopOp (runtime.go:1604): one close to its end (or the pause, reason paused and not alreadySealing).
 * Rejects when the close stays pending (retried), is refused (parked) or parks on a live Run.
 */
export async function stopOp(r: Runtime, signal: AbortSignal | null, j: JobCore, reason: string, alreadySealing: boolean, note: string): Promise<void> {
  throw new Error('unimplemented: stopOp');
}

/** Runtime.sealNetwork (runtime.go:1692): the final push, the WIP lane and the fenced SessionEnd; answers the final verdict, rejects the SessionEnd's error. */
export async function sealNetwork(r: Runtime, j: JobCore, reason: string, note: string, alreadyPushed: boolean): Promise<string> {
  throw new Error('unimplemented: sealNetwork');
}

/** wrapAttrs (runtime.go:1764): the attrs a wrapped close carries (the wrap-attrs writes and the waivers); null when none; rejects an unreadable record. */
export async function wrapAttrs(capsuleDir: string): Promise<Record<string, unknown> | null> {
  throw new Error('unimplemented: wrapAttrs');
}

/** attrWaivers (runtime.go:1795): the attrs key of the run's owner waivers. */
export const attrWaivers = 'waivers';

/** handOffUnreadableNote (runtime.go:1799): the blocked close's note when the hand-off could not be read. */
export function handOffUnreadableNote(err: Error): string {
  throw new Error('unimplemented: handOffUnreadableNote');
}

/** Runtime.pauseOp (runtime.go:1819): RUNNING → PAUSED persisted first, then finishPause. */
export async function pauseOp(r: Runtime, j: JobCore): Promise<void> {
  throw new Error('unimplemented: pauseOp');
}

/** Runtime.finishPause (runtime.go:1837): the teardown (a live Run parks), the agentless record, the network half, the observe release. */
export async function finishPause(r: Runtime, j: JobCore): Promise<void> {
  throw new Error('unimplemented: finishPause');
}

/** Runtime.pauseNetwork (runtime.go:1866): commit+push (log-only), the WIP lane, SessionEnd(paused, clean_pause). */
export async function pauseNetwork(r: Runtime, j: JobCore): Promise<void> {
  throw new Error('unimplemented: pauseNetwork');
}

/** pushFailedBody (runtime.go:1880): base plus the push error's structured facts (gitops.pushFailureFacts). */
export function pushFailedBody(base: Record<string, unknown>, perr: unknown): Record<string, unknown> {
  throw new Error('unimplemented: pushFailedBody');
}

/** refusedPushNote (runtime.go:1891): a size refusal's summary ahead of note; note unchanged otherwise. */
export function refusedPushNote(perr: unknown, note: string): string {
  throw new Error('unimplemented: refusedPushNote');
}

/** sealPush (runtime.go:1903): commits the capsule and pushes it, retrying the push twice; rejects the last push error. */
export async function sealPush(j: JobCore, reason: string): Promise<void> {
  throw new Error('unimplemented: sealPush');
}

/** Runtime.DriverAnswerHandle (runtime.go:1921): the job's agent when it is a driver answer face, else null. */
export function driverAnswerHandle(r: Runtime, wi: string): DriverAnswerFace | null {
  throw new Error('unimplemented: driverAnswerHandle');
}
