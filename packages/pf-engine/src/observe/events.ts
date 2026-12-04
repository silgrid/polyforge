// events.ts — Go: internal/polyforge/observe/events.go (polyforge#286 dev.29 D3d): the station events store, one
// JSONL file per work item.
//
// Every observation the supervisor makes AND every driver event is appended as ONE line (protocol.EventEntry, the
// wire-stable shape the CLI and the aihub read face share) to <dataDir>/events/wi-<id>.jsonl; station-scope entries
// (no work item) go to events/daemon.jsonl. Each line carries its per-WI seq, MONOTONIC across restarts: a work
// item's next seq is its file's last seq plus one, learned the first time the work item is touched. The watch face's
// ?after cursor reads the file. The execution-state authority is NEVER here — it stays the capsule's execution.json
// (INV-1); events are news, not state, and an append failure is a reported degradation, never a correctness
// dependency. A work item's file is dropped once it has been silent for EventsRetention (at open).
//
// Not ported (TS-SPLIT §9.1, cut-list Y1): the append observer (SetObserver, E-1: only modelhealth and the decision
// feed registered one), ReadEventsDir (E-2: only modelhealth read it), Newest (no caller), and the kinds
// EvRetiredEnvIgnored / EvModelUnhealthy (E-3: their writers are gone; dev.28 still reads files without them).

import type { protocol } from '@polyforge/pf-core/contract';
import type { driver } from '../seams/index.ts';

// Event kinds emitted by the supervisor. Driver events (step_started, step_done, needs_input, answered,
// interrupted, rewind, terminal, step_dead, step_failed, blocked, ...) land in the same log through the station
// binding — a supervisor verdict is recorded there, by the driver that consumes it.
export const EvJobStarted = 'job_started';
export const EvAgentRecovered = 'wi_agent_rederived';
export const EvNeedsRecovery = 'needs_recovery';
export const EvPublished = 'published';
export const EvPushFailed = 'push_failed';
export const EvPushBackpressure = 'push_backpressure';
/** The LOCAL gitlink precheck refusal (GIT-412 LOCAL_GITLINK_DETECTED): its own kind, outside push_failed and M8. */
export const EvPushPoisonedLocal = 'push_poisoned_local';
/** The F3 advisory: the commit-boundary transcript sync found no live transcript; once per attempt. */
export const EvTranscriptMissing = 'transcript_missing';
export const EvJobStopped = 'job_stopped';
/** The runtime's release of a work item (RTFinished) with the reason it ended with; `unconfirmed: true` marks a local seal. */
export const EvJobFinished = 'job_finished';
/** The supervisor's own observation gap (a host or station freeze): paused_ms, poll_interval_ms, spawn_n. */
export const EvSupervisorPaused = 'supervisor_paused';
/** Station-scope (wi ""): a project's ready-queue fetch was authorization-denied; once per episode. */
export const EvQueueFetchDenied = 'queue_fetch_denied';
/** M4: the periodic session revalidation learned another holder (matches=false); carries the public fingerprint only. */
export const EvSessionSuperseded = 'session_superseded';
/** M4: a session-verify could not reach aihub; log-only, never acted on. */
export const EvSessionVerifyFailed = 'session_verify_failed';
/** v2 §5: a submit's runtime start failed at dispatch. */
export const EvSubmitRejected = 'submit_rejected';
/** v2 §5: a persisted submit was not replayed after a restart. */
export const EvSubmitDropped = 'submit_dropped';
/** v2 §6: written into every WI the station recovered or parked after restart reconciliation. */
export const EvDaemonRestarted = 'daemon_restarted';
/** Station-scope: a successful cli.toml reload (key names only). */
export const EvConfigReload = 'config_reload';
/** Station-scope: a refused reload (key names only). */
export const EvConfigReloadFailed = 'config_reload_failed';
/** Station-scope: a workspace user lane the lane loader refuses. */
export const EvUserLaneRefused = 'user_lane_refused';

/** The per-WI events directory inside the station data dir. */
export const EventsDir = 'events';

/** Bounds one ?after answer (oldest first); the watcher's next poll continues after the last seq it was given. */
export const HistoryCap = 5000;

/** A work item's file silent this long is removed at open (Go time.Duration 30 days; ms). */
export const EventsRetention = 30 * 24 * 3_600_000;

/**
 * Go: EventLog — appends protocol.EventEntry lines to the per-WI files (each append opens, writes and closes: no
 * descriptor outlives it). Appends of one work item run one at a time (Go's per-WI lock); different work items do
 * not wait on each other. Implements the driver's EventLogger seam (the station binds it directly).
 */
export class EventLog implements driver.EventLogger {
  /** <dataDir>/events */
  readonly dir: string;

  /** Use newEventLog (it creates the directory and applies the retention). */
  constructor(dir: string, now: () => Date) {
    void dir, now;
    throw new Error('unimplemented: EventLog');
  }

  /**
   * Go: Append — writes one event for work item wi ("" = station scope). body undefined/null = no body; any other
   * value is encoded as Go's json.Marshal of an interface{} would (a plain object or Map is a Go map: sorted keys;
   * GoTyped / GoRawJSON / OrderedObject keep their shapes). Best-effort by design: a failed write rejects and
   * consumes no seq. Rejects with ERR closed once close() ran.
   */
  append(wi: string, kind: string, body?: unknown): Promise<void> {
    void wi, kind, body;
    throw new Error('unimplemented: EventLog.append');
  }

  /**
   * Go: SinceAfter — wi's entries whose seq is strictly greater than after, oldest first (at most HistoryCap). Each
   * entry's body is the GoRawJSON of the file's bytes (re-marshalled byte-identically). Go's nil answer is [].
   */
  sinceAfter(wi: string, after: number): Promise<protocol.EventEntry[]> {
    void wi, after;
    throw new Error('unimplemented: EventLog.sinceAfter');
  }

  /** Go: LastSeq — the highest seq ever appended for wi (0 = none); learned from the file once and kept. */
  lastSeq(wi: string): Promise<number> {
    void wi;
    throw new Error('unimplemented: EventLog.lastSeq');
  }

  /** Go: Close — later appends reject (an append in flight completes). */
  close(): void {
    throw new Error('unimplemented: EventLog.close');
  }
}

/**
 * Go: NewEventLog — opens (creating if needed) <dataDir>/events/ and drops the files (a work item's, or the
 * station-scope one) silent past EventsRetention. now is the wall clock (Go time.Now): the retention cut and each
 * entry's `at`; default the real clock.
 */
export async function newEventLog(dataDir: string, now?: () => Date): Promise<EventLog> {
  void dataDir, now;
  throw new Error('unimplemented: newEventLog');
}

/** Go: eventsFileName — "daemon.jsonl" for the station scope, else "wi-" + url.PathEscape(wi) + ".jsonl". */
export function eventsFileName(wi: string): string {
  void wi;
  throw new Error('unimplemented: eventsFileName');
}
