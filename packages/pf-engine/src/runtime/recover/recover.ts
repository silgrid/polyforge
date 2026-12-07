// recover.ts — Go: internal/polyforge/runtime/recover.go (polyforge#286 dev.29 D1e): the recovery engine and the
// recovery lifecycle entry. Every relaunch kills the agent tree, commits the dirty capsule and starts a fresh
// driver derivation that continues from execution.json:
//
//   relaunch failing → one FAILED recovery: the budget counts failures and a successful recovery RESETS it. After
//   cfg.maxRecoveries (default 2) consecutive failed recoveries the WI terminates RTFinished(blocked) — never a
//   third relaunch without an accepted step result after two failed ones, and never a poisoned budget after a
//   healthy relaunch.
//
// Go's `*Runtime` methods are functions over runtime/core's Runtime; what runtime.go calls of them comes in through
// r.lc (lifecycle.ts). Go's goroutine waiters (parkRecovery, parkClose) are detached async loops that only ever
// post a turn to the work item's actor, which the shutdown refuses (W72: no path re-enqueues after it).

import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DirWorkflows, Execution, ExecutionJSON, WorkflowStatusBlocked, WorkflowStatusCompleted, WorkflowStatusFailedGate,
  readStepOverrides, spawnJournalMaxN, type StepOverrides,
} from '@polyforge/pf-core/capsule';
import {
  composeCandidates, composeStepParamsWithOverlay, loadWorkspaceYAML, loadWorkspaceYAMLBytes, readPiModels, runnableChains,
  pathFor as workspaceYAMLPath, type WorkspaceConfig,
} from '@polyforge/pf-core/config';
import * as gostd from '@polyforge/pf-core/gostd';
import { ERROR_CODES, decode, wistatus } from '@polyforge/pf-core/contract';
import { PfError, WrappedError, errorText } from '@polyforge/pf-core/errors';
import { WorkflowFile, asLoadError, isReplanBlock, load as loadLane, paramValueProblem, type Lane } from '@polyforge/pf-core/workflow';
import { clearIndexLocks, commitPush, head, push, pushTaskWIP, type Opts as GitOpts } from '../../gitops/index.ts';
import type { runtime as seams } from '../../seams/index.ts';
import {
  EventCloseParked, FinishBlocked, FinishFailed, FinishWrapped, closeParked, closeParkedError, errEngineStopped,
  gitDirFor, post, releaseMonitor, send, stopOp, stopped, tap, unmappedProjectError, type Runtime,
} from '../core/index.ts';
import { cleanup, cleanupBoundMs, cleanupPollMs, reapOrphans } from '../proc/index.ts';
import {
  dirExists, ensureWorkItemFile, epicChildrenProvider, materializationComplete, writeCapsuleGitignore,
} from '../scene/index.ts';
import { syncLiveTranscript } from '../spawn/index.ts';
import {
  StateRecovering, StateRunning, jobOf, loadManualModels, persist, persistLog, plan,
  stepTiersCatalog, transition, type JobCore, type JobState,
} from '../state/index.ts';
import {
  CauseOperatorAttach, causeDaemonRestart, causeOperatorResume, closeBlocked, closeSettled, finishBlocked,
  refusedNotOurs, requireMidflightCapsule, resumeRecord,
} from './restart.ts';

type AgentHandle = seams.AgentHandle;
type AgentStartInput = seams.AgentStartInput;

/** RTRecovered (protocol.go:62): recovery succeeded; new handle, same attempt lineage (not in pf-core's contract yet). */
export const RTRecovered = 'wi_recovered';

/**
 * The package variables of recover.go and reap.go a test changes (Go: cleanupBound, pushTaskWIPFn, sleepFn and
 * the gitops calls), plus the D1c transcript sync this lane binds. Production never changes them.
 */
export const recoverSeams: {
  /** cleanupBound (recover.go:37): one teardown's bound inside the six-layer cleanup */
  cleanupBoundMs: number;
  pushTaskWIP: typeof pushTaskWIP;
  commitPush: typeof commitPush;
  push: typeof push;
  head: typeof head;
  /** pitranscript.go:251 (D1c) — best-effort; its failure is one stderr line */
  syncLiveTranscript: (r: Runtime, capsuleDir: string) => Promise<void>;
  /** reap.go:89 (D1b's reapOrphans with this runtime's daemon id and index-lock sweep bound) */
  reapOrphans: (r: Runtime, wi: string, capsuleDir: string) => Promise<void>;
  /** the waiters' poll of a handle's done() (Go: waitHandleDone's 20 ms ticker) */
  waitPollMs: number;
} = {
  cleanupBoundMs: cleanupBoundMs,
  pushTaskWIP,
  commitPush,
  push,
  head,
  syncLiveTranscript: (r, capsuleDir) => syncLiveTranscript(r.cfg, capsuleDir),
  reapOrphans: (r, wi, capsuleDir) => reapOrphans({
    wi,
    capsuleDir,
    daemonID: r.cfg.machineID ?? '',
    clearIndexLocks: (r.cfg.dataDir ?? '') === '' ? null : () => clearIndexLocks(wi, gitDirFor(r, wi), capsuleDir),
    boundMs: recoverSeams.cleanupBoundMs,
  }),
  waitPollMs: 20,
};

/** Runtime.reapOrphans (reap.go:89): the crashed derivations' step trees of wi, then its stale index locks. */
export function reapOrphansOf(r: Runtime, wi: string, capsuleDir: string): Promise<void> {
  return recoverSeams.reapOrphans(r, wi, capsuleDir);
}

/** Runtime.syncLiveTranscript (pitranscript.go:251) as Lifecycle binds it: best-effort, never rejects. */
export async function syncLiveTranscriptOf(r: Runtime, capsuleDir: string): Promise<void> {
  try {
    await recoverSeams.syncLiveTranscript(r, capsuleDir);
  } catch (err) {
    logf(`runtime: transcript sync before commit failed: ${errorText(err)}`);
  }
}

// ---------------------------------------------------------------------------
// recoverCore (recover.go:45)

/**
 * Runtime.recoverCore (recover.go:45): the recovery sequence, run by the work item's actor across its pushes and
 * the relaunch. cause names the trigger (the interrupted-dispatch archive's class input and the ledger's exempt
 * key); detail is the observe lane's elaboration ("" when none). Never rejects.
 */
export async function recoverCore(r: Runtime, signal: AbortSignal | null, j: JobCore, cause: string, detail: string): Promise<void> {
  if (closeParked(j)) return; // a parked close or release owns the job until the old Run exits
  if (tryTransition(j, StateRecovering) !== null) return; // lost the race to SEALING/DONE: the fence did its job
  // Mid-flight vanish-after-start guard (#103): against an ABSENT capsule the engine below would silently rebuild
  // residue; refuse with the bounded-fail verdict naming the WI and the missing path.
  const missing = await requireMidflightCapsule(r, j.wi, j.project, j.capsuleDir);
  if (missing !== null) {
    tap(r, j.wi, 'missing_midflight_capsule', {
      capsule_dir: j.capsuleDir,
      cause,
      note: 'mid-flight capsule absent at the active workspace; no rebuild from remote — restore the capsule, then unblock',
    });
    logf(`runtime: ${j.wi}: ${missing.message}`);
    await boundedFail(r, signal, j, missing.message);
    return;
  }
  // The capsule .gitignore is the current one before any commit below. Best-effort.
  try {
    await writeCapsuleGitignore(j.capsuleDir);
  } catch (err) {
    logf(`runtime: ${j.wi}: capsule .gitignore rewrite failed: ${errorText(err)}`);
  }
  // v2 terminal wiring (#99): the driver's Run returning IS its completion signal; translate the capsule's terminal
  // workflow_status into the WI's close before any recovery machinery runs.
  const status = await capsuleWorkflowStatus(j.capsuleDir);
  switch (status) {
    case WorkflowStatusCompleted:
      logf(`runtime: ${j.wi}: driver workflow completed — wrapping (recovery cause ${gostd.goQuote(cause)} is the completion signal, not a death)`);
      try {
        await stopOp(r, signal, j, FinishWrapped, false, '');
      } catch (err) {
        logTerminalClose(j, 'wrap', err);
      }
      return;
    case WorkflowStatusFailedGate:
      logf(`runtime: ${j.wi}: driver workflow failed (${await capsuleWorkflowStatus(j.capsuleDir)}) — closing failed (recovery cause ${gostd.goQuote(cause)})`);
      try {
        await stopOp(r, signal, j, FinishFailed, false, '');
      } catch (err) {
        logTerminalClose(j, 'fail close', err);
      }
      return;
    case WorkflowStatusBlocked: {
      const blockedReason = (await capsuleExecution(j.capsuleDir)).blocked_reason ?? '';
      if (isReplanBlock(blockedReason)) {
        // the work item's goal or acceptance moved: the session closes to draft and the work item is planned again
        logf(`runtime: ${j.wi}: driver workflow sent back to draft — ${blockedReason}`);
        try {
          await stopOp(r, signal, j, wistatus.StatusDraft, false, blockedReason);
        } catch (err) {
          logTerminalClose(j, 'draft close', err);
        }
        return;
      }
      logf(`runtime: ${j.wi}: driver workflow blocked on an incomplete result — the owner holds the next move (cause ${gostd.goQuote(cause)})`);
      // polyforge#116: seal the parked capsule explicitly (the bounded close commits and pushes it)
      await boundedFail(r, signal, j, await blockedWorkflowNote(j.capsuleDir));
      return;
    }
  }
  // The single recovery ledger (C7): ONE counter of consecutive recovery failures; a lifecycle cause (restart,
  // attach, resume) neither counts nor resets it.
  if (!lifecycleCause(cause)) {
    const accepted = await acceptedResultCount(j.capsuleDir);
    if (accepted > j.acceptedAtRelaunch) {
      j.recoverFails = 0; // real progress since the last relaunch: the only reset
    } else if (j.lastRelaunchRecovery) {
      j.recoverFails++; // the last RECOVERY relaunch failed to stabilize the WI
    }
    j.acceptedAtRelaunch = accepted;
    j.lastRelaunchRecovery = false; // the current relaunch re-arms it on success
    const fails = j.recoverFails;
    if (fails >= (r.cfg.maxRecoveries ?? 0)) {
      await boundedFail(r, signal, j,
        `recovery budget exhausted (${fails} consecutive recovery failures without an accepted step result, latest cause ${gostd.goQuote(cause)})`);
      return;
    }
  }
  // Kill the old tree first: no writer may survive next to the re-derivation. A Run still alive after its bounded
  // teardown parks the WI in RECOVERING with the handle in place (parkRecovery).
  try {
    await killAgentTree(r, j);
  } catch {
    const h = j.agent;
    await persistLog(r, j.wi);
    parkRecovery(r, j, h, cause, detail);
    return;
  }
  // commit-dirty-on-recover: the dead agent's unflushed capsule state is committed and pushed BEFORE the new
  // instance can touch the worktree; best-effort. A push the hub refused because the session no longer holds the
  // work item stops it here.
  const { err: perr } = await commitDirty(r, j);
  if (await refusedNotOurs(r, j, perr)) return;
  await ensureWorkItemFile(r, j);
  // The bundle is pinned at claim: recovery relaunches from the capsule's own snapshot, never re-pins.
  if ((r.cfg.workflowsDir ?? '') !== '' && j.bundleName !== '' && !(await materializationComplete(r, j))) {
    await boundedFail(r, signal, j,
      `the capsule's materialized snapshot of bundle ${j.bundleName} is missing or incomplete; recovery never re-pins to the current checkout (the bundle is pinned at claim)`);
    return;
  }
  // The engine binding is the driver or NOTHING (polyforge#106).
  if (!r.cfg.agentStarter) {
    await boundedFail(r, signal, j,
      'runtime misassembly: no execution engine bound (Config.AgentStarter is nil) — the legacy in-package WI-Agent engine was deleted (polyforge#106); the daemon binds the driver bridge starter unconditionally at assembly');
    return;
  }
  const interruptedCause = cause;
  for (;;) {
    if (stopped(r, signal)) {
      // the shutdown: no agent starts behind it; the persisted RECOVERING record recovers at the next start
      await persistLog(r, j.wi);
      logf(`runtime: ${j.wi}: recovery stopped by the shutdown before its relaunch (the next start recovers it)`);
      return;
    }
    let h: AgentHandle;
    try {
      h = await startEngine(r, signal ?? r.signal, j, interruptedCause);
    } catch (err) {
      // W72: a start the shutdown cut short (errEngineStopped, or a starter that answered the aborted signal) is no
      // recovery failure — it neither spends the ledger nor bounded-fails a work item behind the shutdown; the
      // record stays RECOVERING for the next start
      if (err === errEngineStopped || stopped(r, signal)) {
        await persistLog(r, j.wi);
        return;
      }
      logf(`runtime: ${j.wi}: engine relaunch failed: ${errorText(err)}`);
      j.recoverFails++;
      const fails = j.recoverFails;
      await persistLog(r, j.wi);
      if (fails >= (r.cfg.maxRecoveries ?? 0)) {
        await boundedFail(r, signal, j, `recovery budget exhausted (${fails} consecutive recovery failures, cause ${gostd.goQuote(cause)})`);
        return;
      }
      logf(`runtime: ${j.wi}: recovery failed (${fails}/${r.cfg.maxRecoveries ?? 0}), retrying the ladder`);
      continue;
    }
    await persistLog(r, j.wi); // persisted with the advanced counter (crash-safe)
    await recovered(r, j, h, cause);
    return;
  }
}

/** logTerminalClose (recover.go:266): a terminal close that did not finish here (parked, or failed and retried). */
function logTerminalClose(j: JobCore, what: string, err: unknown): void {
  if (closeParked(j)) {
    logf(`runtime: ${j.wi}: terminal ${what} parked: the driver Run outlived its bounded teardown; the close finishes once that Run exits: ${errorText(err)}`);
    return;
  }
  logf(`runtime: ${j.wi}: terminal ${what} failed (record kept sealing, retrying): ${errorText(err)}`);
}

// ---------------------------------------------------------------------------
// startEngine (recover.go:286) and the dispatch-time compositions

/**
 * Runtime.startEngine (recover.go:286): starts the execution engine for j as a fresh derivation and binds its
 * handle. The counter continues past the capsule spawn journal's max (the journal carries every derivation's
 * ordinals across sessions). A shutdown that lands while the engine starts tears it down again (errEngineStopped).
 */
export async function startEngine(r: Runtime, signal: AbortSignal, j: JobCore, interruptedCause: string): Promise<AgentHandle> {
  const starter = r.cfg.agentStarter;
  if (!starter) throw new Error('runtime: no execution engine bound (Config.agentStarter is null)');
  const m = await spawnJournalMaxN(j.capsuleDir);
  j.spawnN = Math.max(j.spawnN, m) + 1;
  const spawnN = j.spawnN;
  const project = j.project;
  const bundle = j.bundleName;
  // the manual `pf submit --models` list is frozen at the station-private record: a relaunch reads it back
  const manual = await loadManualModels(r, j.wi);
  const input: AgentStartInput = {
    wi: j.wi,
    project: j.project,
    capsuleDir: j.capsuleDir,
    bundleName: j.bundleName,
    sessionHandle: j.sessionFingerprint,
    spawnN,
    spawner: r.spawner,
    stepEnded: stepEnded(r, j.wi),
    compose: composeFor(r, j.wi, j.capsuleDir, project, bundle, manual),
    params: paramsFor(r, j.capsuleDir, project, bundle),
    epicChildren: await epicChildrenProvider(r, j),
    ticketSpec: async () => {
      const wi = await r.hub.getWorkItem(j.wi);
      return { goal: wi.goal ?? '', content: wi.content ?? '' };
    },
    replanned: await replannedSinceClose(r, j),
    enterWrapping: () => r.hub.sessionEnd(j.wi, { session_id: j.sessionID, status: wistatus.StatusWrapping }),
    interruptedCause,
    ownerWait: (waiting: boolean) => {
      j.ownerWait = waiting;
    },
  };
  const h = await starter(signal, input);
  // A bridge handle fronts no child process group (its pid() answers the station's own pid): recorded as 0.
  let pid = h.pid();
  if (pid === process.pid) pid = 0;
  j.agent = h;
  j.agentPID = pid;
  j.agentStartedAt = h.startedAt();
  j.ownerWait = false; // a fresh derivation holds its slot until its driver says otherwise
  if (stopped(r, signal)) {
    try {
      await killAgentTree(r, j);
    } catch {
      // the Run outlived its teardown: the persisted record recovers at the next start, where no old Run exists
    }
    throw errEngineStopped;
  }
  return h;
}

/**
 * Runtime.composeFor (recover.go:349): the dispatch-time candidate composition of one job (polyforge#33) — the
 * workspace yaml read fresh at every call, the lane's candidates from the capsule's lane snapshot, the frozen
 * manual list, the overlay and the Host's live host default chain. A WI without a bundle has no list. Each chain is
 * narrowed to the pi models the Cell's step-agent models.json declares (polyforge#316: a chain left empty takes the
 * host default chain, narrowed too; with that empty as well the step runs on its harness default and one line says so);
 * without a readable models.json nothing is narrowed.
 */
export function composeFor(
  r: Runtime, wi: string, capsuleDir: string, project: string, bundle: string, manual: string[] | null,
): () => Promise<Map<string, string[]> | null> {
  return async () => {
    const { lane, wcfg, ov } = await dispatchSources(r, capsuleDir, project, bundle);
    if (lane === null) return null;
    const catalog = stepTiersCatalog(r);
    const lists = composeCandidates(lane, wcfg, project, manual, ov, catalog);
    const accept = lists !== null && r.cfg.harnessRoot ? await readPiModels(r.cfg.harnessRoot) : null;
    if (lists === null || accept === null) return lists;
    const narrowed = runnableChains(lists, accept, catalog);
    for (const step of narrowed.unrunnable) {
      logf(`${wi}: step ${step}: no candidate of its chain or of the host default chain is a model this Cell can run (step-agent/models.json); it runs on its harness default model`);
    }
    return narrowed.lists;
  };
}

/**
 * Runtime.paramsFor (recover.go:384): the dispatch-time param composition of one job (polyforge#78) over the same
 * sources, read again at every call; a final value that is not a legal param value fails the composition.
 */
export function paramsFor(r: Runtime, capsuleDir: string, project: string, bundle: string): () => Promise<Map<string, Map<string, string>> | null> {
  return async () => {
    const { lane, wcfg, ov } = await dispatchSources(r, capsuleDir, project, bundle);
    if (lane === null) return null;
    const out = composeStepParamsWithOverlay(lane, wcfg, project, ov);
    for (const [id, params] of out ?? []) {
      for (const [name, v] of params) {
        const p = paramValueProblem(v);
        if (p !== '') throw new Error(`step ${id} param ${name}: ${p}`);
      }
    }
    return out;
  };
}

/**
 * Runtime.dispatchSources (recover.go:411): the capsule's lane snapshot (null when none), the workspace yaml and
 * the step-overlay record (a torn record is no overlay).
 */
export async function dispatchSources(
  r: Runtime, capsuleDir: string, project: string, bundle: string,
): Promise<{ lane: Lane | null; wcfg: WorkspaceConfig | null; ov: StepOverrides }> {
  if (bundle === '') return { lane: null, wcfg: null, ov: { steps: {} } };
  const lane = await snapshotLane(capsuleDir, bundle);
  const wcfg = await dispatchWorkspace(r, project);
  let ov: StepOverrides;
  try {
    ov = await readStepOverrides(capsuleDir);
  } catch {
    ov = { steps: {} };
  }
  return { lane, wcfg, ov };
}

/**
 * Runtime.dispatchWorkspace (recover.go:434): project's workspace yaml, fresh, through the mapping (DAEMON-412 when
 * unmapped) and strictly parsed (DAEMON-414 when it does not parse).
 */
export async function dispatchWorkspace(r: Runtime, project: string): Promise<WorkspaceConfig | null> {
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
      `the workspace yaml of project ${gostd.goQuote(project)} does not load, so the dispatch cannot compose its step (fix it, then pf resume): ${errorText(err)}`,
    );
  }
}

/** workspace.Load over an async read: null when the workspace carries no yaml. */
async function loadWorkspaceFile(ws: string): Promise<WorkspaceConfig | null> {
  const p = workspaceYAMLPath(ws);
  let raw: Buffer;
  try {
    raw = await readFile(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return loadWorkspaceYAML(ws); // the loader's own wording of an unreadable file (Go's PathError text)
  }
  return loadWorkspaceYAMLBytes(raw, p);
}

/**
 * snapshotLane (recover.go:460): the capsule's lane snapshot of bundle as far as the loader read it; null when the
 * capsule carries no workflow.yaml for it; an error when the workflow.yaml cannot be read at all.
 */
export async function snapshotLane(capsuleDir: string, bundle: string): Promise<Lane | null> {
  const dir = join(capsuleDir, DirWorkflows, bundle);
  try {
    await stat(join(dir, WorkflowFile));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
  }
  const { lane, errors } = loadLane(dir);
  if (lane === null) {
    throw new WrappedError(`the capsule's lane snapshot of ${bundle} does not read: `, asLoadError(dir, errors));
  }
  return lane;
}

/**
 * Runtime.recovered (recover.go:479): finishes a successful re-derivation — back to RUNNING, persisted, and
 * RTRecovered (the B2 fence key and the session secret the observe lane revalidates with).
 */
export async function recovered(r: Runtime, j: JobCore, h: AgentHandle, cause: string): Promise<void> {
  const accepted = await acceptedResultCount(j.capsuleDir);
  j.lastRelaunchRecovery = true;
  j.acceptedAtRelaunch = accepted;
  const spawnN = j.spawnN;
  const pid = j.agentPID;
  const terr = tryTransition(j, StateRunning);
  if (terr !== null) logf(`runtime: ${j.wi}: recovery could not return to RUNNING: ${terr.message}`);
  try {
    await persist(r);
  } catch (err) {
    logf(`runtime: ${j.wi}: state persist failed: ${errorText(err)}`);
  }
  send(r, { kind: RTRecovered, spawn_n: spawnN, work_item: j.wi, agent_pid: pid, detail: cause, session_id: j.sessionID });
}

// ---------------------------------------------------------------------------
// the capsule's execution state

/** capsuleExecution (recover.go:511): execution.json, the zero value when absent or unreadable. */
export async function capsuleExecution(capsuleDir: string): Promise<Execution> {
  let raw: string;
  try {
    raw = await readFile(join(capsuleDir, ExecutionJSON), 'utf8');
  } catch {
    return {};
  }
  try {
    return decode(Execution, raw) ?? {};
  } catch {
    return {};
  }
}

/** capsuleWorkflowStatus (recover.go:526): execution.json's workflow_status ("" when absent or unreadable). */
export async function capsuleWorkflowStatus(capsuleDir: string): Promise<string> {
  return (await capsuleExecution(capsuleDir)).workflow_status ?? '';
}

/**
 * Whether a person sent the work item back to draft since its session last closed (a parked work item's new
 * direction): the newest return to draft is later than the newest session close. Only a capsule that arrives blocked
 * asks; a hub that answers no history, or a read that fails, says no.
 */
export async function replannedSinceClose(r: Runtime, j: JobCore): Promise<boolean> {
  const read = r.hub.getWorkItemEvents;
  if (read === undefined) return false;
  const ex = await capsuleExecution(j.capsuleDir);
  if (ex.workflow_status !== WorkflowStatusBlocked || isReplanBlock(ex.blocked_reason)) return false;
  let events;
  try {
    events = (await read.call(r.hub, j.wi)) ?? [];
  } catch {
    return false;
  }
  let closed = -1n;
  let redrafted = -1n;
  for (const e of events) {
    const id = BigInt(e.id ?? 0);
    if (e.type === 'session_ended' && id > closed) closed = id;
    if (e.type === 'wi_resumed' && payloadTo(e.payload) === wistatus.StatusDraft && id > redrafted) redrafted = id;
  }
  return redrafted > closed;
}

/** The `to` of an event payload (raw JSON text or a decoded object). */
function payloadTo(payload: unknown): string {
  try {
    const v = typeof payload === 'object' && payload !== null && 'text' in payload ? JSON.parse(String((payload as { text: string }).text)) : payload;
    return typeof (v as { to?: unknown })?.to === 'string' ? (v as { to: string }).to : '';
  } catch {
    return '';
  }
}

/** blockedReasonNoteMax (recover.go:534): the driver's blocked_reason inside the blocked close's note (runes). */
export const blockedReasonNoteMax = 500;

/** blockedWorkflowNote (recover.go:541): the hub note of a workflow the driver parked blocked. */
export async function blockedWorkflowNote(capsuleDir: string): Promise<string> {
  const note = 'workflow blocked: the owner holds the next move (resume / cancel)';
  let reason = gostd.trimSpace((await capsuleExecution(capsuleDir)).blocked_reason ?? '');
  if (reason === '') return note;
  const rs = [...reason];
  if (rs.length > blockedReasonNoteMax) reason = rs.slice(0, blockedReasonNoteMax).join('') + '…';
  return note + '; blocked reason: ' + reason;
}

/**
 * acceptedResultCount (recover.go:1007): the accepted-result attempts across the capsule's steps — the runtime's
 * real-progress signal for the consecutive-failures ledger; 0 when the file is absent or unparsable.
 */
export async function acceptedResultCount(capsuleDir: string): Promise<number> {
  let raw: string;
  try {
    raw = await readFile(join(capsuleDir, ExecutionJSON), 'utf8');
  } catch {
    return 0;
  }
  let exec: Execution;
  try {
    exec = decode(Execution, raw) ?? {};
  } catch {
    return 0;
  }
  let n = 0;
  for (const st of Object.values(exec.steps ?? {})) {
    if (st === null || st === undefined) continue;
    for (const at of st.attempts ?? []) {
      if (at.cause === 'accepted') n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// boundedFail (recover.go:563) and the commit-dirty step

/**
 * Runtime.boundedFail (recover.go:563): terminates the WI without a relaunch — SessionEnd(blocked), the hub marks
 * it blocked until a human intervenes. Before the verdict the agent tree is killed and the dirty capsule committed
 * and pushed best-effort; a SessionEnd the hub does not acknowledge keeps the record end_pending and retries. A
 * Run that outlives its bounded teardown parks the verdict (parkClose kind blocked) and re-runs it on its exit.
 */
export async function boundedFail(r: Runtime, signal: AbortSignal | null, j: JobCore, detail: string): Promise<void> {
  try {
    await killAgentTree(r, j);
  } catch {
    try {
      await parkClose(r, j, 'blocked', FinishBlocked, () => boundedFail(r, r.signal, j, detail));
    } catch {
      // the parked 409 is the operator's answer, not this caller's
    }
    return;
  }
  await releaseMonitor(r, j.wi);
  let headSHA = '';
  let chainPushed = true; // nothing local to push without a capsule
  if (await dirExists(j.capsuleDir)) {
    const res = await commitDirty(r, j);
    headSHA = res.sha;
    chainPushed = res.err === null;
    // the owner's re-claim restores the task repos from the carrier: their uncommitted work rides refs/pf-wip
    await saveTaskWIP(r, j, true, chainPushed);
  }
  j.endNote = detail;
  j.endHead = headSHA;
  // a boundedFail whose own push did not land closes through closeBlocked's push-then-close
  const outcome = await closeBlocked(r, j, !chainPushed);
  await finishBlocked(r, j, detail, outcome);
  if (outcome === closeSettled) await cancelIfRequested(r, j.wi, j.capsuleDir);
}

/**
 * Runtime.cancelIfRequested (recover.go:614): an owner's cancel (an `intent: cancel` owner message) completes once
 * the hub took the blocked close — the capsule's durable intent goes to cfg.cancelRequested (idempotent).
 */
export async function cancelIfRequested(r: Runtime, wi: string, capsuleDir: string): Promise<void> {
  if (!r.cfg.cancelRequested || capsuleDir === '') return;
  const intent = (await capsuleExecution(capsuleDir)).cancel_requested;
  if (intent !== null && intent !== undefined) r.cfg.cancelRequested(wi, intent);
}

/**
 * commitDirty (recover.go:629): stage everything, commit with the seq trailer, push. The local commit is the
 * durable half and stands on its own; err is the push's (the caller logs or judges it).
 */
export async function commitDirty(r: Runtime, j: JobCore): Promise<{ sha: string; err: Error | null }> {
  await syncLiveTranscriptOf(r, j.capsuleDir);
  const res = await recoverSeams.commitPush(null, j.git, 'recover: commit dirty capsule before re-derivation');
  if (res.err !== null) {
    logf(`runtime: ${j.wi}: commit-dirty-on-recover push failed (local commit ${gostd.goQuote(res.sha)} stands): ${res.err.message}`);
  }
  return { sha: res.sha, err: res.err };
}

/**
 * Runtime.saveTaskWIP (recover.go:644): the task-repo WIP lane (polyforge#167) at a close point where the step
 * process is gone (keep = snapshot dirty repos; false = only drop stale WIP refs; chainOK = the close's chain push
 * landed). Never rejects.
 */
export async function saveTaskWIP(r: Runtime, j: JobCore, keep: boolean, chainOK: boolean): Promise<void> {
  if (!(await dirExists(j.capsuleDir))) return;
  await recoverSeams.pushTaskWIP(j.git, keep, chainOK);
}

/**
 * Runtime.SaveTaskWIP (recover.go:663): snapshots wi's task-repo uncommitted work to refs/pf-wip once its step
 * process is gone. signal bounds the lane (gitops kills the running git call when it aborts); the caller is
 * released at signal's end at the latest. Never rejects.
 */
export async function saveTaskWIPOf(r: Runtime, signal: AbortSignal | null, wi: string): Promise<void> {
  const j = jobOf(r, wi);
  if (j === null || !(await dirExists(j.capsuleDir))) return;
  const o: GitOpts = { ...j.git, signal: signal ?? undefined };
  const done = recoverSeams.pushTaskWIP(o, true, true).catch(() => undefined);
  if (signal === null) return done;
  await untilAborted(done, signal);
}

/** stepWIPBound (recover.go:683): bounds the step-end WIP push (it holds the step's result write and the next dispatch). */
export const stepWIPBoundMs = 30_000;

/**
 * Runtime.stepEnded (recover.go:692): the driver's step-end sequence, run before the dispatch's result/failure is
 * written — the escapee sweep, then the WIP push of the task-repo work the step left uncommitted (even after a
 * failed sweep). Rejects with the sweep's failure.
 */
export function stepEnded(r: Runtime, wi: string): (signal: AbortSignal) => Promise<void> {
  return async (signal: AbortSignal) => {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(stepWIPBoundMs)]);
    const serr = await sweepStepEscapees(r, wi);
    await saveTaskWIPOf(r, bounded, wi);
    if (serr !== null) throw serr;
  };
}

/** Runtime.sweepStepEscapees (recover.go:708): what the ended step left outside its process group (the L4 env-marker layer). */
export async function sweepStepEscapees(r: Runtime, wi: string): Promise<Error | null> {
  const { report, err } = await cleanup({ wiID: wi, daemonID: r.cfg.machineID ?? '' }, recoverSeams.cleanupBoundMs);
  if (err !== null) {
    logf(`runtime: ${wi}: step-end escapee sweep incomplete: ${err.message} (warnings: ${gostd.goList(report.warnings ?? [])})`);
    return new WrappedError('step-end escapee sweep incomplete: ', err);
  }
  return null;
}

// ---------------------------------------------------------------------------
// the parks (recover.go:717-895)

/** EventRecoveryParked (recover.go:721): a recovery that could not prove the old driver Run gone waits for it. */
export const EventRecoveryParked = 'recovery_parked';

/**
 * Runtime.parkRecovery (recover.go:739): parks j's recovery on a live old handle; once that Run reports done, the
 * WI's actor re-enters recovery — only for the job still parked (same job in the table, still RECOVERING, same
 * handle). The wait ends with the shutdown (the persisted RECOVERING record resumes at the next start).
 */
export function parkRecovery(r: Runtime, j: JobCore, h: AgentHandle | null, cause: string, detail: string): void {
  if (h === null) return;
  tap(r, j.wi, EventRecoveryParked, {
    cause,
    detail,
    note: 'the old driver Run outlived its bounded teardown; the WI stays RECOVERING until it exits, then recovery re-enters (a daemon restart resumes it too)',
  });
  logf(`runtime: ${j.wi}: recovery parked: the old driver Run outlived its bounded teardown; re-entering recovery when it exits`);
  void (async () => {
    if (!(await waitHandleDone(r.signal, h))) return; // the shutdown: the persisted record waits for the next start
    post(r, j.wi, async () => {
      if (r.signal.aborted) return;
      if (jobOf(r, j.wi) !== j) return; // closed or superseded while parked
      if (j.state !== StateRecovering) return; // the close or another transition ended the park
      if (j.agent !== h) return; // a different handle (or none) owns the job now
      try {
        await resumeRecord(r, j, cause, detail);
      } catch {
        // resumeRecord's refusals are the door's answers; nobody waits on this one
      }
    });
  })();
}

/**
 * Runtime.parkClose (recover.go:832): parks a close of j whose teardown left the driver Run alive — the record keeps
 * the state the close persisted, the handle stays, an owner-visible event names the park, and a detached waiter
 * runs finish on j's actor once that Run exits (only for the park still standing). Always rejects with the
 * operator's 409.
 */
export async function parkClose(r: Runtime, j: JobCore, kind: string, reason: string, finish: () => Promise<void>): Promise<never> {
  const h = j.agent;
  const p = { h: h as AgentHandle, kind };
  j.closePark = p;
  const st: JobState = j.state;
  await persistLog(r, j.wi);
  tap(r, j.wi, EventCloseParked, {
    kind,
    reason,
    state: st,
    note: 'the old driver Run outlived its bounded teardown; the close waits (no push, WIP save or seal next to it) and finishes once that Run exits (a daemon restart finishes it too)',
  });
  logf(`runtime: ${j.wi}: ${kind} parked (${reason}): the old driver Run outlived its bounded teardown; finishing it when that Run exits`);
  if (h !== null) {
    void (async () => {
      if (!(await waitHandleDone(r.signal, h))) return; // the shutdown: the persisted record finishes at the next start
      post(r, j.wi, async () => {
        if (r.signal.aborted || jobOf(r, j.wi) !== j) return;
        const standing = j.closePark === p && j.agent === h;
        if (!standing) return;
        j.closePark = null;
        await finish();
      });
    })();
  }
  throw closeParkedError(j.wi, kind);
}

/**
 * waitHandleDone (recover.go:874): waits for h's Run to end, bounded only by signal (the shutdown); false when the
 * signal ended first. The TS Handle answers done() only, so it is polled (Go's ticker).
 */
export async function waitHandleDone(signal: AbortSignal, h: AgentHandle): Promise<boolean> {
  for (;;) {
    if (h.done()) return true;
    if (signal.aborted) return false;
    await abortableSleep(recoverSeams.waitPollMs, signal);
  }
}

/**
 * TerminateAgentHandle (recover.go:903): terminates h within boundMs and, when Terminate reports that the handle
 * outlived it, waits up to another boundMs for the handle's own done(). Rejects only when the handle is still
 * alive at the end (a caller that must not relaunch next to a live writer parks on it); null h settles at once.
 */
export async function terminateAgentHandle(h: AgentHandle | null, boundMs: number): Promise<void> {
  if (h === null) return;
  let terr: Error | null = null;
  try {
    await h.terminate(boundMs);
  } catch (err) {
    terr = asErr(err);
  }
  if (h.done()) return;
  const deadline = Date.now() + boundMs;
  while (!h.done()) {
    if (Date.now() > deadline) {
      terr ??= new Error('agent handle did not report Done');
      throw new WrappedError('agent handle still alive after the teardown wait: ', terr);
    }
    await sleep(cleanupPollMs);
  }
}

/**
 * Runtime.killAgentTree (recover.go:928): tears the current agent's whole tree down through the six layers and
 * clears the handle only once the teardown is proven (a live driver Run is a live writer: its handle stays and the
 * call rejects — the caller parks). A proven teardown also revokes the work item's dispatch tokens (K0 F4: no
 * agent of it lives any more; the next derivation mints its own).
 */
export async function killAgentTree(r: Runtime, j: JobCore): Promise<void> {
  const pid = j.agentPID;
  const start = j.agentStartedAt;
  const h = j.agent;
  if (pid > 0 || h === null) j.agent = null;
  // v2 driver shape (#99): a bridge handle carries no process id — its own terminate is the kill switch
  if (h !== null && pid <= 0) {
    try {
      await terminateAgentHandle(h, recoverSeams.cleanupBoundMs);
    } catch (err) {
      logf(`runtime: ${j.wi}: driver handle teardown incomplete: ${errorText(err)} (old Run still alive; the caller parks)`);
      throw err;
    }
    if (j.agent === h) j.agent = null;
    r.tokens?.revokeWI(j.wi);
    await reapOrphansOf(r, j.wi, j.capsuleDir);
    return;
  }
  if (pid <= 0) {
    // no live handle (the station crashed and the record carries pid 0): the journal + env-marker reap
    r.tokens?.revokeWI(j.wi);
    await reapOrphansOf(r, j.wi, j.capsuleDir);
    return;
  }
  const { report, err } = await cleanup({
    pid,
    pgid: pid, // the agent spawns as its own group leader
    startedAt: start,
    wiID: j.wi,
    daemonID: r.cfg.machineID ?? '',
    capsuleDir: j.capsuleDir,
  }, recoverSeams.cleanupBoundMs);
  if (err !== null) logf(`runtime: ${j.wi}: agent tree cleanup incomplete: ${err.message} (warnings: ${gostd.goList(report.warnings ?? [])})`);
  r.tokens?.revokeWI(j.wi);
}

/**
 * LifecycleCause (recover.go:995): a recovery cause that is a station restart, an operator attach or an operator
 * resume — a lifecycle event, exempt from the consecutive-failures ledger and from the step's booked wall.
 */
export function lifecycleCause(cause: string): boolean {
  return cause === causeDaemonRestart || cause === CauseOperatorAttach || cause === causeOperatorResume;
}

// ---------------------------------------------------------------------------
// helpers

/** job.transition's error return (Go): the illegal edge as an Error, j unchanged; null when it moved. */
export function tryTransition(j: JobCore, to: JobState): Error | null {
  try {
    transition(j, to);
    return null;
  } catch (err) {
    return asErr(err);
  }
}

/** One stderr line (Go's fmt.Fprintf(os.Stderr, …)). */
export function logf(line: string): void {
  process.stderr.write(line + '\n');
}

export function asErr(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** p, or settles once signal aborts first (the caller is released; p keeps running). */
function untilAborted(p: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => resolve();
    signal.addEventListener('abort', onAbort, { once: true });
    void p.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}
