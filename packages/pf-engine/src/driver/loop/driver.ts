// Go: internal/polyforge/driver/driver.go — the driver's construction (New), its main loop (Run) and the plan /
// dispatch helpers around it (polyforge#286 dev.29 D2c). The execution.json state machine, the loads and the
// helpers listed in D2a/interface.md §2 are @polyforge/pf-engine/driver/state's; every execution.json write here
// goes through its transition(). Go's mutex sections are synchronous reads of the core (one event loop); a write is
// always a transition.
//
// Not ported: orText and containsStr (driver.go:1535/1543) — no production caller.

import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { capsule, gostd } from '@polyforge/pf-core';
import { decode } from '@polyforge/pf-core/contract';
import * as crashpoint from '@polyforge/pf-core/crashpoint';
import { asError, WrappedError, errorText } from '@polyforge/pf-core/errors';
import * as harness from '@polyforge/pf-core/harness';
import type { driver } from '../../seams/index.ts';
import { OutcomeAwaitingOwner, OutcomeExitedWithoutResult, OutcomeResult } from '../../supervise/index.ts';
import { ledgerHandoff } from '../prompt/index.ts';
import {
  candidatePointer,
  cleanupParkFailedDispatch,
  cleanupParkKeptHandoff,
  cleanupParkNone,
  cleanupParkOpenAsk,
  cloneExec,
  effectiveCandidates,
  effectiveSkips,
  emit,
  epicChildrenBlocked,
  specChangedReason,
  TransReplan,
  epicResumePath,
  epicResumePending,
  auditOnly,
  FailEndedWithoutResult,
  isTerminalStatus,
  loadExecution,
  loadWorkflow,
  newDriverCore,
  now,
  rewindActivated,
  rewindArchive,
  rewindResumeContext,
  rewindResumes,
  rewindTargetCause,
  StatusBlocked,
  StatusCompleted,
  StatusRunning,
  stepOf,
  toolWindowMs,
  transientCause,
  transition,
  TransBlocked,
  TransClaimReentry,
  TransEpicResume,
  TransInit,
  TransInterrupted,
  TransStepSkipped,
  TransStepStart,
  TransTerminal,
  TransUnblock,
  treeHashSeams,
  unsettledStepLocked,
  type CleanupParkFlavor,
  type DriverCore,
  type TransitionRequest,
} from '../state/index.ts';
import {
  acquireStepResources,
  announceParkedAsk,
  awaitParkedAsk,
  AwaitingOwnerEnd,
  blockOnResources,
  cleanupFailedBlocked,
  cleanupParkFlavorOf,
  consumeLeaseReentry,
  emitLeaseLoss,
  ensureLease,
  enterWrapping,
  markLeaseReentry,
  markParkReentry,
  noteMessageResume,
  ownerWait,
  parkCleanupFailed,
  parkedAsk,
  refreshParkedAsk,
  releaseLease,
  releaseLeaseForAsk,
  repoHeads,
  settleHandoff,
  stepEndedSweep,
  stepOrderLines,
  takeMessageResume,
  undeliveredMessages,
  watchLease,
  writeCompletionEvent,
  writeHandoffOpening,
} from '../interact/index.ts';
import {
  addUnbookedUntil,
  announceEnd,
  announceStart,
  awaitDispatch,
  awaitOwedRetry,
  classifyWaitFailureWith,
  declaredPause,
  ErrDriverStalled,
  failDispatch,
  takeStalled,
  textRules,
  verdictCauseWith,
} from './supervision.ts';

/**
 * Go's `stop, err := f(); if stop { … return err }` over a function mapped to Promise<boolean> (a rejection is
 * "stop, with err"): [stop, err], err null when it resolved.
 */
async function stopOf(p: Promise<boolean>): Promise<[stop: boolean, err: unknown]> {
  try {
    return [await p, null];
  } catch (err) {
    return [true, err ?? new Error('driver: stopped with an empty error')];
  }
}

/** stepEndedSweep's error as a value (null = the sweep proved the step's processes gone). */
async function sweep(d: DriverCore, signal: AbortSignal): Promise<unknown> {
  try {
    await stepEndedSweep(d, signal);
    return null;
  } catch (err) {
    return err ?? new Error('driver: the step-end sweep failed');
  }
}

/** A cleanup_failed park: Run returns its error, or nothing (Go: `if stop, err := …; stop || err != nil { return err }; return nil`). */
async function parkAndStop(d: DriverCore, stepID: string, serr: unknown, flavor: CleanupParkFlavor): Promise<void> {
  await parkCleanupFailed(d, stepID, serr, flavor);
}

// ---------------------------------------------------------------------------
// Construction.

/**
 * Go: New — validates the config (work item id, capsule dir, spawner), resolves the paths, loads the workflow graph
 * (or takes cfg.workflow), applies the effective skips, loads execution.json (missing = a fresh skeleton the init
 * transition persists; torn = a rejection), seeds the derivation counter (never below the current step's recorded
 * dispatch) and reads the claim's repos. Rejects with Go's error texts.
 */
export async function newDriver(cfg: driver.Config): Promise<DriverCore> {
  const wi = cfg.wi ?? {};
  if (!wi.id) throw new Error('driver: config without a work item id');
  if (!wi.capsuleDir) throw new Error('driver: config without a capsule dir');
  if (!cfg.spawner) throw new Error('driver: config without a spawner');
  const execPath = cfg.execPath || join(wi.capsuleDir, capsule.ExecutionJSON);
  let wf = cfg.workflow ?? null;
  let bundleDir = cfg.bundleDir ?? '';
  if (bundleDir === '' && wi.bundleName) bundleDir = join(wi.capsuleDir, capsule.DirWorkflows, wi.bundleName);
  if (wf === null) {
    if (bundleDir === '') throw new Error('driver: config without a bundle name or dir');
    wf = await loadWorkflow(bundleDir);
  }
  if (wf.steps.length === 0) throw new Error('driver: workflow has no steps');
  // the steps the work item skips: the claim-fixed set UNION the overlay's skip switches (polyforge#25), read at
  // start; the plan loop re-reads the union before every step
  const lane = wf;
  const skips = await effectiveSkips(wi.capsuleDir);
  wf = lane.withSkipped(skips);
  const [exec, existed] = await loadExecution(execPath, wi, wf);
  // the step_start write lands before its process exists and the spawn journal line only after: the seed never
  // goes below the current step's recorded dispatch, so a re-dispatch never reuses a dispatch's ordinal
  let seed = cfg.spawnN ?? 0;
  const st = stepOf(exec, exec.current_step ?? '');
  if (st !== null && Number(st.dispatch ?? 0) > seed) seed = Number(st.dispatch);
  return newDriverCore({
    wi,
    workflow: wf,
    lane,
    skips,
    exec,
    execPath,
    spawnN: seed,
    initialized: existed,
    cfg,
    claimRepos: await claimRepos(wi.capsuleDir),
  });
}

/**
 * Go: ClaimRepos — the task repos the station materialized for the claim (capsule.json's repos, sorted); null when
 * the file is unreadable.
 */
export async function claimRepos(capsuleDir: string): Promise<string[] | null> {
  let idn: capsule.Identity;
  try {
    idn = decode(capsule.Identity, await readFile(join(capsuleDir, capsule.CapsuleJSON), 'utf8'));
  } catch {
    return null;
  }
  return gostd.sortedGo(Object.keys(idn?.repos ?? {}));
}

// ---------------------------------------------------------------------------
// The main loop.

/**
 * Go: Run — the main loop (01 §6.5): determine the current step, start it if it is not already in progress, spawn
 * its process, wait for the hand-off, settle, and repeat. Resolves when the workflow reaches a terminal state or
 * parks blocked (the durable file says why); rejects on an infrastructure failure (spawn, persist, rejected result,
 * the signal's abort, ErrDriverStalled): the recovery lane owns re-derivation. Not re-entrant.
 *
 * Crash safety: the step_start write lands BEFORE the process exists; a hand-off the call ledger holds but the
 * driver never settled is settled from the ledger (unconsumedResult), not run again (crash point driver.collected).
 */
export async function run(d: DriverCore, signal: AbortSignal): Promise<void> {
  if (!isInitialized(d)) {
    // workflow contract 4: the hand-off document opens at the claim (written once)
    await writeHandoffOpening(d);
    try {
      await transition(d, { kind: TransInit, spawnN: currentSpawnN(d) });
    } catch (err) {
      throw new WrappedError('driver: execution init failed: ', err);
    }
  }
  let [collected, collectedN] = await unconsumedResult(d);
  // r2#1/r3#1: a resume from a cleanup_failed park re-runs the step-end sweep before anything dispatches; still
  // failing — re-park with the resumed park's own flavor and dispatch nothing (the kept hand-off flavor settles
  // through the collected branch below, which re-runs the sweep itself)
  const flavor = consumeResumeCleanupPark(d);
  if ((flavor === cleanupParkFailedDispatch || flavor === cleanupParkOpenAsk) && collected === null) {
    const serr = await sweep(d, signal);
    if (serr !== null) return parkAndStop(d, d.exec.current_step ?? '', serr, flavor);
  }
  // a dispatch that asked the owner is settled by its ask: read it before the interruption archive and the claim
  // re-entry decide what the dispatch they found needs
  await refreshParkedAsk(d);
  try {
    if (collected === null && !d.cfg.interrupted && hasUnsettledDispatch(d)) {
      // a claim over a dispatch that never settled: that time is never booked
      try {
        await transition(d, { kind: TransClaimReentry, spawnN: currentSpawnN(d) });
      } catch (err) {
        throw new WrappedError('driver: claim re-entry write failed: ', err);
      }
    }
    if (collected === null && d.cfg.interrupted) {
      const req: TransitionRequest = {
        kind: TransInterrupted,
        reason: d.cfg.interrupted.detail ?? '',
        bookWall: d.cfg.interrupted.bookWall ?? false,
        spawnN: currentSpawnN(d),
      };
      // the tree hash is read before the transition takes the driver's lock; a hash error records none
      try {
        req.treeHash = await treeHashSeams.fn(d.wi.capsuleDir);
      } catch (herr) {
        process.stderr.write(`driver: ${d.wi.id}: interrupted-dispatch tree hash unavailable (recording none): ${errorText(herr)}\n`);
      }
      try {
        await transition(d, req);
      } catch (err) {
        throw new WrappedError('driver: interrupted-dispatch archive failed: ', err);
      }
    }
    // a decided backoff survives this driver's predecessor (retryOwed): serve its remainder before the next dispatch
    if (collected === null) await awaitOwedRetry(d, signal);
    for (;;) {
      if ((await takeStalled(d)) !== null) throw ErrDriverStalled; // the supervisor's needs_recovery records the stall
      if (collected !== null) {
        const res = collected;
        collected = null;
        // the step-end sequence never completed for this hand-off: re-run it BEFORE the settle (polyforge#200)
        const serr = await sweep(d, signal);
        if (serr !== null) return await parkAndStop(d, res.stepID, serr, cleanupParkKeptHandoff);
        // book the dead dispatch's runtime before its hand-off settles (B4), up to the hand-off's own stamp
        bookCollectedWall(d, res);
        const [stop, err] = await stopOf(settle(d, signal, res.stepID, collectedN, res, null));
        if (stop) {
          if (d.exec.workflow_status === StatusBlocked) await markParkReentry(d);
          if (err !== null) throw err;
          return;
        }
        continue;
      }
      const [stop, stepID] = await plan(d, signal);
      if (stop) {
        if (d.exec.workflow_status === StatusBlocked) await markParkReentry(d);
        return;
      }

      // a goal or acceptance the work item changed since the claim: the landing gives way and the work item goes
      // back to draft before this step runs (the runtime closes the replan block to draft)
      const replan = await specChangedReason(d, stepID);
      if (replan !== '') {
        await releaseLease(d, 'the work item goes back to draft');
        try {
          await transition(d, { kind: TransReplan, stepID, reason: replan, spawnN: currentSpawnN(d) });
        } catch (err) {
          throw new WrappedError('driver: the replan write failed: ', err);
        }
        continue; // the workflow is blocked: plan stops the loop
      }

      // the lane-declared landing-lock interval (polyforge#245)
      let handled: boolean;
      try {
        handled = await ensureLease(d, signal, stepID);
      } catch (err) {
        if (signal.aborted) throw err;
        const reason = `step ${stepID} could not take the lane's landing lock: ${errorText(err)}; fix the cause, then resume the work item (\`pf resume ${d.wi.id}\`)`;
        try {
          await transition(d, { kind: TransBlocked, stepID, reason, spawnN: currentSpawnN(d) });
        } catch (terr) {
          throw new WrappedError('driver: landing-lock park write failed: ', terr);
        }
        await emit(d, 'blocked', { step: stepID, reason, report: false });
        continue;
      }
      if (handled) continue;

      // the epic's running re-check (polyforge#117): a change in the children parks the workflow, no question asked
      const childrenReason = await epicChildrenBlocked(d, stepID);
      if (childrenReason !== '') {
        try {
          await transition(d, { kind: TransBlocked, stepID, reason: childrenReason, spawnN: currentSpawnN(d) });
        } catch (err) {
          throw new WrappedError(`driver: step ${stepID} children-re-check block write failed: `, err);
        }
        continue; // the workflow is blocked: plan stops the loop
      }

      if (await composeDispatch(d, stepID)) continue; // the workflow is blocked: plan stops the loop
      if (await enterWrapping(d, signal, stepID)) continue; // parked: plan stops the loop

      const [spawn, n] = prepareDispatch(d, stepID);
      // item 6: the first dispatch of a round a rewind reset keeps its dispatch SHAPE across a crash that lands
      // after the step_start but before the spawn journal line
      const [atBoundary, fresh] = await rewindReentryOrder(d, stepID);
      if (atBoundary) {
        if (fresh) spawn.resume = false;
        else if (spawn.resume) spawn.rewindResume = true;
      }
      // the owner messages no dispatch delivered ride this one's first message
      spawn.ownerMessages = await undeliveredMessages(d, stepID);
      spawn.messageResume = (await takeMessageResume(d, stepID)) && (spawn.ownerMessages?.length ?? 0) > 0;

      // the task repos' HEADs, read outside the lock: the round's start commits when this dispatch opens a round
      const startHeads = await repoHeads(d);
      try {
        await transition(d, {
          kind: TransStepStart,
          stepID,
          model: spawn.model ?? '',
          effort: spawn.effort ?? '',
          candidate: spawn.candidate ?? '',
          params: spawn.params ?? null,
          spawnN: n,
          startHeads,
        });
      } catch (err) {
        throw new WrappedError(`driver: step ${stepID} start failed: `, err);
      }
      spawn.round = stepRound(d, stepID);

      // contract 2: the step's declared resources are held for the dispatch (admission, then the locks)
      let releaseResources: () => void;
      try {
        releaseResources = await acquireStepResources(d, signal, stepID);
      } catch (err) {
        if (signal.aborted) throw err;
        const [rstop, rerr] = await stopOf(blockOnResources(d, stepID, err));
        if (rstop) {
          if (rerr !== null) throw rerr;
          return;
        }
        continue;
      }
      const dispatchedAt = now(d);
      d.dispatch = {
        step: stepID,
        spawnN: n,
        round: spawn.round ?? 0,
        harness: harness.of(spawn.harness ?? ''),
        model: spawn.model ?? '',
        effort: spawn.effort ?? '',
        candidate: spawn.candidate ?? '',
        startedAt: dispatchedAt,
      };
      ownerWait(d, false); // the slot is this dispatch's again
      let stepRun: driver.StepRun;
      try {
        stepRun = await d.cfg.spawner.spawnStep(signal, spawn);
      } catch (err) {
        releaseResources();
        const serr = new WrappedError(`driver: step ${stepID} spawn ${n} failed: `, err);
        if (signal.aborted) throw serr;
        // a dispatch that never produced a process is a failed dispatch like any other; the driver's own error is
        // judged by the built-in rows alone (Q7)
        const [cause, code, detail, src, etext] = classifyWaitFailureWith(serr, null);
        if (await failDispatch(d, signal, stepID, n, dispatchedAt, now(d), cause, code, detail, null, src, etext)) return;
        continue;
      }
      const announced = announceStart(d, spawn, stepRun, dispatchedAt);
      const stopWatch = new AbortController();
      const heldLease = d.leaseHold;
      if (heldLease !== null) {
        const watched = stepRun;
        void watchLease(d, watched, heldLease, stopWatch.signal).catch((err: unknown) => {
          process.stderr.write(`driver: ${d.wi.id}: landing-lease watch failed: ${errorText(err)}\n`);
        });
      }
      const [res, werr, verdict] = await awaitDispatch(d, signal, stepRun, stepID, n);
      stopWatch.abort();
      releaseResources(); // the dispatch's process is gone: what it held is free
      if (heldLease !== null && heldLease.err() !== null) {
        // Q7: the lease was lost while this dispatch ran: drop its result, release and re-queue at the enter step
        await emitLeaseLoss(d, stepID);
        await markLeaseReentry(d);
        await releaseLease(d, 'lost');
        d.leaseReentry = true;
        await announceEnd(d, stepID, n, OutcomeExitedWithoutResult, -1, 'landing lease lost');
        continue;
      }
      // the dispatch's wall ends when its process is known gone; the step-end hooks below are cleanup
      const endedAt = now(d);
      // R4: the wall booked into T starts after the observation gaps the supervisor declared during this dispatch
      const bookedFrom = new Date(dispatchedAt.getTime() + declaredPause(d, n, announced));
      const awaiting = asError(werr, AwaitingOwnerEnd);
      if (awaiting !== null) {
        // the dispatch asked the owner and its process is gone with the ask still open: no death, no result
        addUnbookedUntil(d, stepID, bookedFrom, awaiting.since);
        const serr = await sweep(d, signal);
        await announceEnd(d, stepID, n, OutcomeAwaitingOwner, 0, '');
        noteMessageResume(d, stepID); // the owner's message resumes this conversation
        if (serr !== null) return await parkAndStop(d, stepID, serr, cleanupParkOpenAsk);
        continue;
      }
      const sweepErr = await sweep(d, signal);
      if (verdict !== null) {
        // the supervisor judged the dispatch dead: this is the dispatch's one failure record
        const [vc, vsrc] = verdictCauseWith(verdict, textRules(d));
        const turnError = gostd.trimSpace(verdict.turnError ?? '');
        if (await failDispatch(d, signal, stepID, n, bookedFrom, endedAt, vc, -1, verdict.evidence, verdict, vsrc, turnError)) return;
        // the failure record is written; the park pauses the retry ladder until the sweep proves clean
        if (sweepErr !== null) return await parkAndStop(d, stepID, sweepErr, cleanupParkFailedDispatch);
        continue;
      }
      if (werr !== null) {
        await stepRun.terminate(5_000).catch(() => undefined);
        if (signal.aborted) {
          // cancellation (pause, recovery relaunch): not a failure of the step — nothing is counted or written
          await announceEnd(d, stepID, n, OutcomeExitedWithoutResult, -1, 'cancelled');
          throw new WrappedError(`driver: step ${stepID} dispatch ${n} ended without a result: `, werr);
        }
        const [cause, code, detail, src, etext] = classifyWaitFailureWith(werr, textRules(d));
        if (await failDispatch(d, signal, stepID, n, bookedFrom, endedAt, cause, code, detail, null, src, etext)) return;
        if (sweepErr !== null) return await parkAndStop(d, stepID, sweepErr, cleanupParkFailedDispatch);
        continue;
      }
      // a received hand-off: the park keeps it on the ledger and the resume settles it once the sweep proves clean
      if (sweepErr !== null) {
        await announceEnd(d, stepID, n, OutcomeResult, 0, '');
        return await parkAndStop(d, stepID, sweepErr, cleanupParkKeptHandoff);
      }
      await announceEnd(d, stepID, n, OutcomeResult, 0, '');
      addUnbookedUntil(d, stepID, bookedFrom, endedAt);
      crashpoint.at('driver.collected:' + stepID);
      const [sstop, serr] = await stopOf(settle(d, signal, stepID, n, res!, stepRun));
      if (sstop) {
        if (d.exec.workflow_status === StatusBlocked) await markParkReentry(d);
        if (serr !== null) throw serr;
        return;
      }
    }
  } finally {
    // the landing-lock interval never outlives this run; the slot accounting ends with it
    await releaseLease(d, 'driver run ended');
    ownerWait(d, false);
  }
}

/**
 * Go: unconsumedResult — the hand-off of the current dispatch the call ledger records but the driver never
 * settled (a predecessor died after the step handed off, or a park left it for the resume): [res, n], or [null, 0].
 */
export async function unconsumedResult(d: DriverCore): Promise<[res: driver.StepResult | null, n: number]> {
  const n = d.spawnN;
  const stepID = d.exec.current_step ?? '';
  const st = stepOf(d.exec, stepID);
  const awaiting =
    d.exec.workflow_status === StatusRunning &&
    st !== null &&
    st.status === capsule.StepInProgress &&
    n > 0 &&
    Number(st.dispatch ?? 0) === n;
  if (!awaiting || d.wi.capsuleDir === '') return [null, 0];
  const res = await ledgerHandoff(d.wi.capsuleDir, d.wi.id, stepID, n);
  return res !== null ? [res, n] : [null, 0];
}

/**
 * Go: bookCollectedWall — books the runtime of a dispatch whose hand-off a dead predecessor collected (B4): from the
 * dispatch's step_started_at to the hand-off's station stamp (submittedAt), so station downtime is not counted.
 */
export function bookCollectedWall(d: DriverCore, res: driver.StepResult): void {
  const startedAt = stepOf(d.exec, res.stepID)?.step_started_at ?? '';
  const fromNs = gostd.parseRFC3339Nano(startedAt);
  if (fromNs === null) return;
  const until = res.submittedAt ?? now(d);
  // Go: until.Sub(from).Milliseconds() — the start stamp keeps its nanoseconds
  const ms = (BigInt(until.getTime()) * 1_000_000n - fromNs) / 1_000_000n;
  d.unbooked.set(res.stepID, (d.unbooked.get(res.stepID) ?? 0) + Math.max(Number(ms), 0));
}

/**
 * Go: rewindReentryOrder — the dispatch SHAPE a rewind still owes the first new-round dispatch after a crash landed
 * between that dispatch's step_start and its spawn-journal line (item 6): [atBoundary, forceFresh].
 */
export async function rewindReentryOrder(d: DriverCore, stepID: string): Promise<[atBoundary: boolean, forceFresh: boolean]> {
  const st = stepOf(d.exec, stepID);
  if (st === null || st.status !== capsule.StepInProgress) return [false, false];
  // the newest rewind archive that reset or re-entered the step: its own target/superseded archive, or another
  // step's archive whose rewind_gate names it (the gate boundary)
  const b: { attempt: capsule.Attempt | null; at: bigint; own: boolean } = { attempt: null, at: 0n, own: false };
  const take = (a: capsule.Attempt, own: boolean): void => {
    if (!rewindArchive(a.cause)) return;
    const at = gostd.parseRFC3339Nano(a.archived_at ?? '');
    if (at === null) return;
    if (b.attempt === null || at > b.at) Object.assign(b, { attempt: a, at, own });
  };
  for (const a of st.attempts ?? []) take(a, true);
  for (const other of Object.values(d.exec.steps ?? {})) {
    if (other === st || other === null) continue;
    for (const a of other.attempts ?? []) if (a.rewind_gate === stepID) take(a, false);
  }
  if (b.attempt === null || (await spawnJournaledSince(d, stepID, b.at))) return [false, false];
  // the rewound target keeps its resume; a superseded step and the gate start a new conversation
  return [true, !(b.own && rewindTargetCause(b.attempt.cause) && rewindResumes(d, stepID))];
}

/**
 * Go: spawnJournaledSince — whether a dispatch of this step was journaled after the rewind archive (ns stamp). An
 * unreadable journal or stamp answers false: keeping the rewind order is the safe side.
 */
export async function spawnJournaledSince(d: DriverCore, stepID: string, after: bigint): Promise<boolean> {
  let entries: capsule.SpawnJournalEntry[];
  try {
    entries = await capsule.readSpawnJournal(d.wi.capsuleDir);
  } catch {
    return false;
  }
  for (const e of entries) {
    if (e.step_id !== stepID || !e.transcript) continue;
    const at = gostd.parseRFC3339Nano(e.at ?? '');
    if (at === null) return false;
    if (at > after) return true;
  }
  return false;
}

/**
 * Go: settle — reacts to one collected hand-off of dispatch n (run null for a hand-off a dead predecessor left on
 * the ledger). Resolves true when run() must stop; rejects when it must stop with an error.
 */
export async function settle(
  d: DriverCore,
  signal: AbortSignal,
  stepID: string,
  n: number,
  res: driver.StepResult,
  run: driver.StepRun | null,
): Promise<boolean> {
  void run;
  if (res.handoff === null) {
    throw new Error(`driver: step ${stepID} dispatch ${n}: a result without its hand-off (the call ledger is the one source of a result)`);
  }
  return settleHandoff(d, signal, stepID, n, res);
}

/** Go's slices.Equal over two string lists (null = empty). */
function sameList(a: readonly string[] | null, b: readonly string[] | null): boolean {
  const x = a ?? [];
  const y = b ?? [];
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/**
 * Go: plan — one selection pass: a terminal or blocked workflow stops the loop ([true, ""]); a current dispatch with
 * an open `pf ask` parks the loop until the owner's reply; otherwise the earliest step neither done nor skipped is
 * dispatched — unless the workflow skips it or it is a rewind_only step no rewind has covered yet (recorded skipped,
 * then the pass selects again) — and an empty selection writes completed and stops.
 */
export async function plan(d: DriverCore, signal: AbortSignal): Promise<[stop: boolean, stepID: string]> {
  for (;;) {
    // the epic's resume marker (polyforge#117): landed as an owner-class rewind to the step it names, then consumed
    const marker = await epicResumePending(d);
    if (marker !== null) {
      const reason = `The epic's children changed (the claim wrote snapshot version ${Number(marker.snapshot_version ?? 0)}); the owner resumed, and the steps from ${marker.reset_from ?? ''} re-run.`;
      try {
        await transition(d, {
          kind: TransEpicResume,
          spawnN: currentSpawnN(d),
          ownerRewind: { to: marker.reset_from ?? '', by: "owner (the epic's children changed)", reason },
        });
      } catch (err) {
        throw new WrappedError('driver: the epic resume reset failed: ', err);
      }
      try {
        await unlink(epicResumePath(d.wi.capsuleDir));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new WrappedError('driver: the epic resume marker could not be consumed: ', err);
        }
      }
      continue; // re-plan: the reset moved the position
    }
    // a persisted landing-lock re-entry lands now that no ask is open
    let handled: boolean;
    try {
      handled = await consumeLeaseReentry(d);
    } catch (err) {
      throw new WrappedError('driver: landing-lock re-entry failed: ', err);
    }
    if (handled) continue;
    // the overlay's skip switch may change between steps (polyforge#25): re-derive the graph when the set moved
    const set = await effectiveSkips(d.cfg.wi?.capsuleDir ?? '');
    if (!sameList(set, d.skips)) {
      d.skips = set !== null && set.length > 0 ? [...set] : null;
      d.workflow = d.lane.withSkipped(set);
    }
    if (d.failed !== null) throw d.failed;
    const status = d.exec.workflow_status ?? '';
    const stop = isTerminalStatus(status) || status === StatusBlocked;
    let next = '';
    let skip = false;
    if (!stop) {
      for (const spec of d.workflow.steps) {
        const st = stepOf(d.exec, spec.id);
        if (st === null || (st.status !== capsule.StepDone && st.status !== capsule.StepSkipped)) {
          next = spec.id;
          skip =
            ((spec.skipped ?? false) || ((spec.rewindOnly ?? false) && !rewindActivated(st))) &&
            (st === null || st.status === capsule.StepPending || !st.status);
          break;
        }
      }
    }
    const seed = d.spawnN;
    if (stop) return [true, ''];
    const ask = await parkedAsk(d);
    if (ask !== null) {
      // the current dispatch asked the owner and the ask is open: no dispatch, no stall clock, the slot released,
      // the landing lock released while a person decides
      await releaseLeaseForAsk(d, ask.step ?? '');
      await announceParkedAsk(d, ask);
      await awaitParkedAsk(d, signal, ask);
      continue; // re-plan: the ask closed (or the state moved on)
    }
    if (skip) {
      try {
        await transition(d, { kind: TransStepSkipped, stepID: next, spawnN: seed });
      } catch (err) {
        throw new WrappedError(`driver: step ${next} skip transition failed: `, err);
      }
      continue;
    }
    if (next === '') {
      // §6.5 step 6: every step is done or skipped
      await releaseLease(d, 'workflow completed');
      try {
        await transition(d, { kind: TransTerminal, status: StatusCompleted, spawnN: seed });
      } catch (err) {
        throw new WrappedError('driver: workflow completion transition failed: ', err);
      }
      await writeCompletionEvent(d);
      return [true, ''];
    }
    return [false, next];
  }
}

/**
 * Go: prepareDispatch — the dispatch order from the core's current state: the resume flag (an in_progress step is a
 * re-dispatch; a pending rewind target whose ledger says so re-enters as a resume), the retry's conversation shape,
 * the fast-path inputs and the effective candidate. [order, its spawn ordinal].
 */
export function prepareDispatch(d: DriverCore, stepID: string): [sp: driver.StepSpawn, n: number] {
  const st = stepOf(d.exec, stepID);
  const sp: driver.StepSpawn = {
    stepID,
    wiID: d.wi.id,
    // the order as it stands for this dispatch: the plan pass has re-derived d.workflow from the effective skips
    stepOrder: stepOrderLines(d.workflow),
    resume: st !== null && st.status === capsule.StepInProgress,
  };
  const attempts = st?.attempts ?? [];
  if (st !== null) {
    if (sp.resume && st.supervision?.next_dispatch === capsule.NextDispatchFresh) {
      sp.fresh = true;
      sp.resume = false;
    }
    // the rewind re-entry: a PENDING rewound target whose ledger's latest non-infra archived attempt is a rewind
    // target archive re-enters as a resume (the adapter degrades it to a new conversation when it cannot)
    if (!sp.resume && st.status === capsule.StepPending && rewindResumes(d, stepID) && rewindResumeContext(st.attempts)) {
      sp.resume = true;
      sp.rewindResume = true;
    }
    if (attempts.length > 0) {
      const last = attempts[attempts.length - 1]!;
      sp.recordedTreeHash = last.tree_hash ?? '';
      sp.retryTriggered = (last.cause ?? '') !== '';
      sp.recordedAttemptAt = last.interrupted_at || last.archived_at || '';
    }
  }
  if (attempts.length > 0 && attempts[attempts.length - 1]!.failure_cause === FailEndedWithoutResult) {
    sp.priorEndedWithoutResult = true;
  }
  // the candidate names the harness its dispatch runs on (polyforge#175); no list in effect runs pi's default model
  sp.harness = harness.Pi;
  if (d.workflow.step(stepID) !== null) {
    const cand = modelForLocked(d, stepID);
    try {
      const c = harness.parseCandidate(cand);
      sp.harness = c.harness;
      sp.model = c.model;
      sp.effort = c.effort;
      sp.candidate = cand;
    } catch {
      // no usable candidate: pi's default
    }
  }
  // a fresh dispatch on another candidate than the one whose transient deaths switched it names that switch
  // (G9FIX): the newest attempt that is no restart's audit entry died transient on the model it left
  if (sp.fresh && (sp.candidate ?? '') !== '') {
    let j = attempts.length - 1;
    while (j >= 0 && auditOnly(attempts[j]!)) j--;
    const last = j >= 0 ? attempts[j]! : null;
    if (last !== null && transientCause(last.failure_cause) && (last.candidate ?? '') !== '' && last.candidate !== sp.candidate) {
      sp.transientSwitchFrom = last.candidate;
    }
  }
  sp.toolWindowMs = toolWindowMs(d.workflow.step(stepID));
  sp.params = paramsForLocked(d, stepID);
  sp.spawnN = d.spawnN + 1;
  return [sp, sp.spawnN];
}

/**
 * Go: paramsForLocked — the step's params for the dispatch about to start: the dispatch's composition, else (none
 * bound, or none for this step) its lane defaults.
 */
export function paramsForLocked(d: DriverCore, stepID: string): ReadonlyMap<string, string> | null {
  if (d.params !== null && d.params.has(stepID)) return d.params.get(stepID)!;
  return d.workflow.step(stepID)?.params ?? null;
}

/** Go: stepRound — the step's current round (capsule Step.round; 0 before its first step_start). */
export function stepRound(d: DriverCore, stepID: string): number {
  return Number(stepOf(d.exec, stepID)?.round ?? 0);
}

/**
 * Go: composeDispatch — composes the candidate lists and the step params for the dispatch about to start
 * (polyforge#33, #78) and holds them for it. A composition that fails blocks the workflow (TransBlocked): resolves
 * true when it parked the workflow; rejects when that write failed.
 */
export async function composeDispatch(d: DriverCore, stepID: string): Promise<boolean> {
  let m: Map<string, string[]> | null = null;
  let params: Map<string, Map<string, string>> | null = null;
  let cerr: Error | null = null;
  if (d.cfg.compose) {
    try {
      m = await d.cfg.compose();
      validateCandidates(m);
    } catch (err) {
      cerr = new WrappedError('the candidate composition failed at dispatch time: ', err);
    }
  }
  if (cerr === null && d.cfg.params) {
    try {
      params = await d.cfg.params();
    } catch (err) {
      cerr = new WrappedError('the param composition failed at dispatch time: ', err);
    }
  }
  if (cerr !== null) {
    const reason = `step ${stepID}: ${cerr.message}`;
    try {
      await transition(d, { kind: TransBlocked, stepID, reason, spawnN: currentSpawnN(d) });
    } catch (err) {
      throw new WrappedError(`driver: step ${stepID} blocked write failed: `, err);
    }
    return true;
  }
  d.cands = m;
  d.params = params;
  return false;
}

/** Go: validateCandidates — refuses any candidate that does not name its harness (polyforge#175). */
export function validateCandidates(m: ReadonlyMap<string, readonly string[]> | null): void {
  for (const [step, list] of m ?? []) {
    list.forEach((c, i) => {
      try {
        harness.parseCandidate(c);
      } catch (err) {
        throw new WrappedError(`step ${step}: models[${i}]: `, err);
      }
    });
  }
}

/**
 * Go: ResumeCurrent — the owner's resume of a blocked workflow: the unblock transition (the loop's own step_start
 * re-dispatches the frozen step in place), consuming no derivation ordinal; a cleanup_failed park's flavor is kept
 * for the run's re-sweep. Rejects when the workflow is not blocked.
 */
export async function resumeCurrent(d: DriverCore): Promise<void> {
  const blocked = d.exec.workflow_status === StatusBlocked;
  let flavor: CleanupParkFlavor = cleanupParkNone;
  const reason = d.exec.blocked_reason ?? '';
  if (cleanupFailedBlocked(reason)) flavor = cleanupParkFlavorOf(reason);
  if (!blocked) {
    throw new Error(`driver: resume is the owner's blocked-step verdict; workflow is ${gostd.goQuote(d.exec.workflow_status ?? '')}`);
  }
  await transition(d, { kind: TransUnblock, spawnN: currentSpawnN(d) });
  if (flavor !== cleanupParkNone) d.resumeCleanupPark = flavor;
}

/** Go: consumeResumeCleanupPark — answers (and clears) the flavor of the cleanup_failed park the resume unblocked. */
export function consumeResumeCleanupPark(d: DriverCore): CleanupParkFlavor {
  const flavor = d.resumeCleanupPark;
  d.resumeCleanupPark = cleanupParkNone;
  return flavor;
}

/** Go: hasUnsettledDispatch — whether the current step awaits a dispatch that never settled. */
export function hasUnsettledDispatch(d: DriverCore): boolean {
  return unsettledStepLocked(d) !== null;
}

/** Go: Snapshot — a deep copy of the current execution state. */
export function snapshot(d: DriverCore): capsule.Execution {
  return cloneExec(d.exec);
}

/** Go: SpawnN — the current derivation counter (the fence key a TransitionRequest carries). */
export function spawnN(d: DriverCore): number {
  return d.spawnN;
}

/** Go: isInitialized — execution.json exists on disk. */
export function isInitialized(d: DriverCore): boolean {
  return d.initialized;
}

/** Go: currentSpawnN — the same counter (the name the loop and the interaction lane call it by). */
export function currentSpawnN(d: DriverCore): number {
  return d.spawnN;
}

/** Go: readWorkItemDoc — runtime-state/work-item.json; rejects when it is missing, unreadable or torn. */
export async function readWorkItemDoc(capsuleDir: string): Promise<capsule.WorkItemDoc> {
  if (capsuleDir === '') throw new Error('driver: no capsule dir');
  return decode(capsule.WorkItemDoc, await readFile(join(capsuleDir, capsule.WorkItemJSON), 'utf8'));
}

/** Go: repoDir — a task repo's clone in the capsule (<capsuleDir>/repos/<repo>). */
export function repoDir(d: DriverCore, repo: string): string {
  return join(d.wi.capsuleDir, capsule.DirRepos, repo);
}

/**
 * Go: modelForLocked — the step's effective candidate for the NEXT dispatch: the candidate at the recomputed pointer
 * over the dispatch's live list ("" when no list is in effect).
 */
export function modelForLocked(d: DriverCore, stepID: string): string {
  const list = effectiveCandidates(d, stepID);
  if (list === null || list.length === 0) return '';
  const st = stepOf(d.exec, stepID);
  if (st === null) return list[0]!;
  return list[candidatePointer(st.candidate ?? '', st.attempts, list)]!;
}
