// state.ts — the per-WI state machine and runtime-state.json
// (polyforge#286 dev.29 D1a; Go: internal/polyforge/runtime/state.go, plus
// runtime.go:597 persist/persistLog and repos.go:563 gitEventSink, whose
// only job is this file's writer and record restore).
//
// Daemon state is BOOKKEEPING ONLY: workflow progress lives in the
// capsule's runtime-state/execution.json and is never mirrored here. The
// record carries the SECRET session_id, so the file is 0600 and the secret
// reaches nothing else (no log line, event or other file).

import { readFile } from 'node:fs/promises';
import { decode, formatTime, marshalIndent } from '@polyforge/pf-core/contract';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { WrappedError } from '@polyforge/pf-core/errors';
import { CarrierAlerts } from '@polyforge/pf-engine/gitops';
import {
  StateClaiming, StateDone, StateEndPending, StatePaused, StateRecovering, StateRunning, StateSealing,
  jobRecord, stateFile, stateFilePerm,
  type JobCore, type JobState, type RuntimeCore,
} from './core.ts';

const legalEdges: ReadonlyMap<JobState, readonly JobState[]> = new Map([
  [StateRunning, [StateSealing, StateRecovering, StatePaused]],
  [StateSealing, [StateDone]],
  [StateRecovering, [StateRunning, StateSealing, StateDone, StateEndPending]],
  [StateEndPending, [StateDone]],
  [StatePaused, [StateRunning, StateDone]],
  [StateClaiming, [StateRunning]],
]);

/** JobState.can: whether s → to is a legal edge of the state machine. */
export function can(s: JobState, to: JobState): boolean {
  return legalEdges.get(s)?.includes(to) ?? false;
}

/**
 * job.transition: moves j along one legal edge. An illegal edge throws
 * naming both states and leaves j as it was — the fencing rules (SEALING
 * drops a same-fence recovery, RECOVERING ignores duplicates) ride on it.
 */
export function transition(j: JobCore, to: JobState): void {
  if (!can(j.state, to)) throw new Error(`runtime: ${j.wi}: illegal transition ${j.state} → ${to}`);
  j.state = to;
}

/** job.snapshot: the state plus the derivation counter the OB fence compares. */
export function snapshot(j: JobCore): { state: JobState; spawn: number } {
  return { state: j.state, spawn: j.spawnN };
}

/** job.record: the persisted form of j (field for field, Go's order). */
export function record(j: JobCore): jobRecord {
  return {
    work_item_id: j.wi,
    project: j.project,
    slug: j.slug,
    session_id: j.sessionID,
    session_fingerprint: j.sessionFingerprint,
    state: j.state,
    stop_reason: j.stopReason,
    sealed_push: j.sealedPush,
    capsule_dir: j.capsuleDir,
    git_dir: j.git.gitDir,
    remote_url: j.git.remoteURL,
    clean_pause: j.cleanPause,
    spawn_n: j.spawnN,
    recover_fails: j.recoverFails,
    accepted_at_relaunch: j.acceptedAtRelaunch,
    recovery_relaunch: j.lastRelaunchRecovery,
    transcript: j.transcript,
    bundle_name: j.bundleName,
    agent_pid: j.agentPID,
    agent_started_at: j.agentStartedAt,
    origin: j.origin,
    end_note: j.endNote,
    end_head: j.endHead,
    end_push_gave_up: j.endPushGaveUp,
  };
}

/** A decoded integer field (absent = 0; one past 2^53 is a bigint and loses precision here). */
function int(v: number | bigint | undefined): number {
  return v === undefined ? 0 : Number(v);
}

/**
 * jobFromRecord: the job a record restores — the persisted fields, the
 * gitops options of the v1.5 call sites (Username = the work-item id,
 * Secret = the session id) and every in-memory field at its zero.
 */
export function jobFromRecord(rec: jobRecord): JobCore {
  const wi = rec.work_item_id ?? '';
  const sessionID = rec.session_id ?? '';
  const capsuleDir = rec.capsule_dir ?? '';
  return {
    wi,
    project: rec.project ?? '',
    slug: rec.slug ?? '',
    sessionID,
    sessionFingerprint: rec.session_fingerprint ?? '',
    state: rec.state ?? '',
    stopReason: rec.stop_reason ?? '',
    sealedPush: rec.sealed_push ?? false,
    capsuleDir,
    git: {
      workItemID: wi,
      capsuleDir,
      gitDir: rec.git_dir ?? '',
      remoteURL: rec.remote_url ?? '',
      username: wi,
      secret: sessionID,
    },
    transcript: rec.transcript ?? '',
    bundleName: rec.bundle_name ?? '',
    lane: null,
    origin: rec.origin ?? null,
    item: null,
    repos: null,
    sealedScene: '',
    targetBranch: '',
    agent: null,
    agentPID: int(rec.agent_pid),
    agentStartedAt: rec.agent_started_at ?? '',
    ownerWait: false,
    spawnN: int(rec.spawn_n),
    recoverFails: int(rec.recover_fails),
    acceptedAtRelaunch: int(rec.accepted_at_relaunch),
    lastRelaunchRecovery: rec.recovery_relaunch ?? false,
    cleanPause: rec.clean_pause ?? false,
    pauseSettled: false,
    endNote: rec.end_note ?? '',
    endHead: rec.end_head ?? '',
    endPushGaveUp: rec.end_push_gave_up ?? false,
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
  };
}

/** Whether err is a missing file (os.IsNotExist). */
export function isNotExist(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/**
 * loadState reads runtime-state.json: a missing file is `{version: 1,
 * jobs: null}` (first boot), an unparsable one throws (never guess
 * bookkeeping); `null` is Go's zero stateFile.
 */
export async function loadState(path: string): Promise<stateFile> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if (isNotExist(err)) return { version: 1, jobs: null };
    throw err;
  }
  let st: stateFile | null | undefined;
  try {
    st = decode(stateFile, raw);
  } catch (err) {
    throw new WrappedError('runtime: state file unparsable: ', err);
  }
  return { version: int(st?.version), jobs: st?.jobs ?? null };
}

/** nowStamp: the current UTC time as RFC 3339 with nanoseconds (Go's time.RFC3339Nano). */
export function nowStamp(now: () => Date = () => new Date()): string {
  return formatTime(now());
}

/** Runtime.gitEventSink: cfg.eventTap bound to wi (null when no tap). */
export function gitEventSink(r: RuntimeCore, wi: string): ((kind: string, body: Record<string, unknown>) => void) | null {
  const tap = r.cfg.eventTap;
  if (!tap) return null;
  return (kind, body) => tap(wi, kind, body);
}

/** Runtime.restoredJob: jobFromRecord plus the gitops event sink and a fresh carrier alert state. */
export function restoredJob(r: RuntimeCore, rec: jobRecord): JobCore {
  const j = jobFromRecord(rec);
  j.git.eventSink = gitEventSink(r, rec.work_item_id);
  j.git.carrierAlerts = new CarrierAlerts();
  return j;
}

/**
 * persist's seams (Go's package vars writeStateFn and persistSnapped):
 * the file write, and a hook run between a snapshot and its write. Only the
 * write-ordering tests change them.
 */
export const persistSeams: {
  writeState: (path: string, data: Uint8Array, perm: number) => Promise<void>;
  snapped: ((gen: number) => void | Promise<void>) | null;
} = { writeState: writeAsync, snapped: null };

/**
 * Runtime.persist: rewrites runtime-state.json (0600) from the live job
 * set; a CLAIMING placeholder is never written (its durable form is the
 * claiming journal). The snapshot is taken and numbered at once; the
 * writes run one at a time under persistMu, and a caller whose snapshot
 * is older than the one already written answers that write's outcome
 * without writing — its change is part of the newer snapshot.
 */
export async function persist(r: RuntimeCore): Promise<void> {
  const gen = ++r.persistGen;
  const recs: jobRecord[] = [];
  for (const j of r.jobs.values()) {
    if (j.state === StateClaiming) continue;
    recs.push(record(j));
  }
  const blob = Buffer.from(marshalIndent(stateFile, { version: 1, jobs: recs }, '', '  '));
  await persistSeams.snapped?.(gen);
  return r.persistMu.run(async () => {
    if (gen <= r.persistDone) {
      if (r.persistErr) throw r.persistErr;
      return;
    }
    let err: Error | null = null;
    try {
      await persistSeams.writeState(r.statePath, blob, stateFilePerm);
    } catch (e) {
      err = e as Error;
    }
    r.persistDone = gen;
    r.persistErr = err;
    if (err) throw err;
  });
}

/** Runtime.persistLog: persist whose failure is one stderr line; reports whether the write landed. */
export async function persistLog(r: RuntimeCore, wi: string): Promise<boolean> {
  try {
    await persist(r);
    return true;
  } catch (err) {
    process.stderr.write(`runtime: ${wi}: state persist failed: ${(err as Error).message}\n`);
    return false;
  }
}
