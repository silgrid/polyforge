// state.ts — the per-WI state machine and runtime-state.json
// (polyforge#286 dev.29 D1a; Go: internal/polyforge/runtime/state.go, plus
// runtime.go:597 persist and repos.go:563 gitEventSink, whose only job is
// this file's writer and record restore).

import type { JobCore, JobState, RuntimeCore, jobRecord, stateFile } from './core.ts';

/** JobState.can: whether s → to is a legal edge of the state machine. */
export function can(s: JobState, to: JobState): boolean {
  throw new Error('unimplemented: can');
}

/** job.transition: moves j along one legal edge; an illegal one throws Go's text. */
export function transition(j: JobCore, to: JobState): void {
  throw new Error('unimplemented: transition');
}

/** job.snapshot: the state plus the derivation counter the OB fence compares. */
export function snapshot(j: JobCore): { state: JobState; spawn: number } {
  throw new Error('unimplemented: snapshot');
}

/** job.record: the persisted form of j. */
export function record(j: JobCore): jobRecord {
  throw new Error('unimplemented: record');
}

/** jobFromRecord: a JobCore restored from its record (no runtime wiring). */
export function jobFromRecord(rec: jobRecord): JobCore {
  throw new Error('unimplemented: jobFromRecord');
}

/**
 * loadState reads runtime-state.json: a missing file is `{version: 1, jobs:
 * null}` (first boot), an unparsable one throws (never guess bookkeeping).
 */
export async function loadState(path: string): Promise<stateFile> {
  throw new Error('unimplemented: loadState');
}

/** nowStamp: the current UTC time as RFC 3339 with nanoseconds. */
export function nowStamp(now?: () => Date): string {
  throw new Error('unimplemented: nowStamp');
}

/** Runtime.gitEventSink: cfg.eventTap bound to wi (null when no tap). */
export function gitEventSink(r: RuntimeCore, wi: string): ((kind: string, body: Record<string, unknown>) => void) | null {
  throw new Error('unimplemented: gitEventSink');
}

/** Runtime.restoredJob: jobFromRecord plus the gitops event sink and a fresh carrier alert state. */
export function restoredJob(r: RuntimeCore, rec: jobRecord): JobCore {
  throw new Error('unimplemented: restoredJob');
}

/**
 * Runtime.persist: rewrites runtime-state.json (0600) from the live job set,
 * CLAIMING placeholders left out. A caller whose snapshot is older than the
 * one already written answers that write's outcome without writing.
 */
export async function persist(r: RuntimeCore): Promise<void> {
  throw new Error('unimplemented: persist');
}

/** Runtime.persistLog: persist whose failure is one stderr line; reports whether the write landed. */
export async function persistLog(r: RuntimeCore, wi: string): Promise<boolean> {
  throw new Error('unimplemented: persistLog');
}
