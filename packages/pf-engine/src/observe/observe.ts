// observe.ts — Go: internal/polyforge/observe/observe.go (polyforge#286 dev.29 D3d): the Observe hub — the
// supervisor's root object. It owns the events log (driver events land in it too, durably), builds one per-WI
// monitor per RTStarted, routes RTRecovered/RTFinished to the right monitor, and exposes the monitors' read faces
// (activities, progress, the events log) to the station. The runtime talks to Observe through two queues (RT
// lifecycle messages in, OB messages out); the agent handle a monitor watches is resolved when its lifecycle
// message is consumed (Config.agent).

import type { protocol } from '@polyforge/pf-core/contract';
import type { Defaults, Queue, Registry } from '../supervise/index.ts';
import type { observe } from '../seams/index.ts';
import type { EventLog } from './events.ts';
import type { Handle, LocateLive, PushFunc, WIInfo } from './monitor.ts';
import type { Activity, LiveProgress } from './view.ts';

/** Go: Attach — one adopted derivation: its lifecycle message and the agent handle the monitor watches. */
export interface Attach {
  msg: protocol.RTMsg;
  handle: Handle;
}

/**
 * Go: Config — wires the hub. Absent fields take the defaults (Go fill()). Durations are ms.
 */
export interface Config {
  /** the Runtime→Observe lifecycle queue (RTStarted/RTRecovered/RTFinished) */
  rt: Queue<protocol.RTMsg>;
  /**
   * resolves a work item's live agent handle and per-WI facts at the moment its RTStarted/RTRecovered is consumed;
   * null = no live agent to watch (Go ok=false). In-memory: synchronous.
   */
  agent: (wi: string) => [handle: Handle | null, info: WIInfo] | null;
  /** the Observe→Runtime queue (WINeedsRecovery, WISuperseded); unbounded: a send never blocks, never drops */
  ob: Queue<protocol.OBMsg>;
  /** hosts the per-WI events files (events/) */
  dataDir: string;
  /** overrides the capsule commit+push (tests); default gitops.commitPush */
  pushFunc?: PushFunc | null;
  /** the F3 commit-boundary transcript sync's locator; null disables the sync entirely */
  locateLive?: LocateLive | null;
  /** copies the capsule's subagent transcripts into it before the push; null disables it */
  syncSubagents?: ((capsuleDir: string) => Promise<void>) | null;
  /** the M4 revalidation seam (the shared aihub client); null disables revalidation */
  sessionVerify?: observe.SessionVerifier | null;
  /** the M4 cadence (0/absent = DefaultRevalidateEvery; negative = disabled) */
  sessionRevalidateEveryMs?: number;
  /** hands out the per-WI links shared with the driver; null = every monitor builds a private link (tests) */
  registry?: Registry | null;
  /** the supervisor tick (judging cadence; 500ms) */
  pollIntervalMs?: number;
  /** rule 1's grace after an error-ended turn (1m) */
  modelErrorGraceMs?: number;
  /** N: the driver between steps for longer than this, not waiting on a human, is stalled (10m; negative disables) */
  driverStallMs?: number;
  /**
   * answers the CURRENT supervision defaults at every tick (a live step_timeout / stall_window reload); a zero
   * stepTimeoutMs/driverStallMs resolves to the documented default, a negative driverStallMs disables. null keeps
   * driverStallMs and the dispatch-time T.
   */
  liveLimits?: (() => Defaults) | null;
  /** the first retry delay after a failed push (10s); doubles per failure */
  pushRetryBackoffMs?: number;
  /** the longest retry delay (5m); reaching it writes push_backpressure */
  pushBackoffMaxMs?: number;
  /** the per-push bound (protocol PushTimeout, 60s) */
  pushBoundMs?: number;
  /** TS: the wall clock (Go time.Now): events' `at` and retention, the push retry delay, the revalidation cadence */
  now?: () => Date;
}

/** Go: DefaultDriverStall — N's documented default, ms. */
export const DefaultDriverStall = 10 * 60_000;

/** Go: protocol.PushTimeout — the hard bound on one capsule commit+push, ms. */
export const PushTimeout = 60_000;

/** Go: Observe — the hub. Build it with newObserve. */
export class Observe {
  /** Use newObserve. */
  constructor(cfg: Config, log: EventLog) {
    void cfg, log;
    throw new Error('unimplemented: Observe');
  }

  /**
   * Go: Run — drives the hub until signal aborts: every RT message, in order. On exit it stops every monitor,
   * waits for them and closes the events log.
   */
  run(signal: AbortSignal): Promise<void> {
    void signal;
    throw new Error('unimplemented: Observe.run');
  }

  /**
   * Go: MarkClosing — turns the work item's monitor quiet for a station-initiated close: the agent's imminent exit
   * raises no recovery and writes no needs_recovery event. No monitor is a no-op.
   */
  markClosing(wi: string): void {
    void wi;
    throw new Error('unimplemented: Observe.markClosing');
  }

  /**
   * Go: Release — stops the work item's monitor and settles once it is gone (an in-flight push drained, queued
   * ones dropped), so no monitor push runs after the caller's next step. No monitor is a no-op.
   */
  release(wi: string): Promise<void> {
    void wi;
    throw new Error('unimplemented: Observe.release');
  }

  /** Go: Events — the log (the station appends its own kinds through it; the watch face reads it). */
  events(): EventLog {
    throw new Error('unimplemented: Observe.events');
  }

  /** Go: Activities (view.go) — the activity of every monitored work item, by canonical id. */
  activities(): Promise<Map<string, Activity>> {
    throw new Error('unimplemented: Observe.activities');
  }

  /** Go: Progress (view.go) — the live progress of one work item's current dispatch; null = not monitored here. */
  progress(wi: string): Promise<LiveProgress | null> {
    void wi;
    throw new Error('unimplemented: Observe.progress');
  }
}

/**
 * Go: New — validates the config and opens the events log. Rejects with Error("observe: the RT and OB queues and
 * the Agent resolver are required") when one is missing, or with the events directory's error.
 */
export async function newObserve(cfg: Config): Promise<Observe> {
  void cfg;
  throw new Error('unimplemented: newObserve');
}
