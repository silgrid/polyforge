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

import { appendFile, lstat, mkdir, readdir, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pathEscape } from '@polyforge/pf-core/aihub';
import { formatRFC3339NanoUTC } from '@polyforge/pf-core/capsule';
import { decode, go, GoRawJSON, marshal, protocol } from '@polyforge/pf-core/contract';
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

/** Go: daemonEvents — the station-scope file. */
const daemonEvents = 'daemon.jsonl';

/** Go: os.ErrClosed's text (an append after close). */
const errClosedText = 'file already closed';

/** Go: wiLog — one work item's file and its seq counter; its I/O runs one operation at a time (Go: wiLog.mu). */
class WILog {
  readonly path: string;
  /** the last seq written (0 = none) */
  seq = 0;
  /** seq was learned from the file */
  loaded = false;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.path = path;
  }

  /** Runs fn after every earlier operation of this work item settled (Go: w.mu.Lock … Unlock). */
  locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(fn);
    this.#tail = run.catch(() => {});
    return run;
  }

  /**
   * Go: loadLocked — learns the last seq from the file (under locked). An unreadable file leaves the counter
   * unlearned (and the append that asked fails) rather than restart the numbering at 1.
   */
  async load(): Promise<void> {
    if (this.loaded) return;
    let es: protocol.EventEntry[] = [];
    try {
      es = await readEventsFile(this.path);
    } catch (err) {
      if (!isNotExist(err)) throw err;
    }
    for (const e of es) this.seq = Math.max(this.seq, Number(e.seq ?? 0));
    this.loaded = true;
  }
}

/**
 * Go: EventLog — appends protocol.EventEntry lines to the per-WI files (each append opens, writes and closes: no
 * descriptor outlives it). Appends of one work item run one at a time (Go's per-WI lock); different work items do
 * not wait on each other. Implements the driver's EventLogger seam (the station binds it directly).
 */
export class EventLog implements driver.EventLogger {
  /** <dataDir>/events */
  readonly dir: string;
  readonly #now: () => Date;
  readonly #logs = new Map<string, WILog>();
  #closed = false;

  /** Use newEventLog (it creates the directory and applies the retention). */
  constructor(dir: string, now: () => Date) {
    this.dir = dir;
    this.#now = now;
  }

  /**
   * Go: of — wi's log (null once closed); create=false answers null for a work item never touched by this
   * process, so reads of arbitrary ids grow nothing.
   */
  #of(wi: string, create: boolean): WILog | null {
    if (this.#closed) return null;
    let w = this.#logs.get(wi) ?? null;
    if (w === null && create) {
      w = new WILog(join(this.dir, eventsFileName(wi)));
      this.#logs.set(wi, w);
    }
    return w;
  }

  /** The work items this process touched (Go: len(l.logs); tests). */
  get size(): number {
    return this.#logs.size;
  }

  /**
   * Go: Append — writes one event for work item wi ("" = station scope). body undefined/null = no body; any other
   * value is encoded as Go's json.Marshal of an interface{} would (a plain object or Map is a Go map: sorted keys;
   * GoTyped / GoRawJSON / OrderedObject keep their shapes). Best-effort by design: a failed write rejects and
   * consumes no seq. Rejects with ERR closed once close() ran.
   */
  async append(wi: string, kind: string, body?: unknown): Promise<void> {
    const raw = body === undefined || body === null ? undefined : new GoRawJSON(marshal(go.any, body));
    const w = this.#of(wi, true);
    if (w === null) throw new Error(errClosedText);
    await w.locked(async () => {
      await w.load();
      const seq = w.seq + 1;
      // stamped under the lock: per WI, time order is seq order
      const at = formatRFC3339NanoUTC(BigInt(this.#now().getTime()) * 1_000_000n);
      const line = marshal(protocol.EventEntry, { at, kind, work_item: wi, body: raw, seq }) + '\n';
      await appendFile(w.path, line, { mode: 0o644 });
      w.seq = seq;
    });
  }

  /**
   * Go: SinceAfter — wi's entries whose seq is strictly greater than after, oldest first (at most HistoryCap). Each
   * entry's body is the GoRawJSON of the file's bytes (re-marshalled byte-identically). Go's nil answer is [].
   */
  async sinceAfter(wi: string, after: number): Promise<protocol.EventEntry[]> {
    if ((await this.lastSeq(wi)) <= after) return [];
    let es: protocol.EventEntry[] = [];
    try {
      es = await readEventsFile(join(this.dir, eventsFileName(wi)));
    } catch {
      // Go: `es, _ := readEventsFile(...)` — an unreadable file answers what it read (nothing)
    }
    const out: protocol.EventEntry[] = [];
    for (const e of es) {
      if (Number(e.seq ?? 0) > after && (e.work_item ?? '') === wi) {
        out.push(e);
        if (out.length >= HistoryCap) break;
      }
    }
    return out;
  }

  /** Go: LastSeq — the highest seq ever appended for wi (0 = none); learned from the file once and kept. */
  async lastSeq(wi: string): Promise<number> {
    let w = this.#of(wi, false);
    if (w === null) {
      try {
        await stat(join(this.dir, eventsFileName(wi)));
      } catch {
        return 0;
      }
      w = this.#of(wi, true);
      if (w === null) return 0;
    }
    const lw = w;
    return lw.locked(async () => {
      try {
        await lw.load();
      } catch {
        return 0;
      }
      return lw.seq;
    });
  }

  /** Go: Close — later appends reject (an append in flight completes). */
  close(): void {
    this.#closed = true;
  }
}

/**
 * Go: NewEventLog — opens (creating if needed) <dataDir>/events/ and drops the files (a work item's, or the
 * station-scope one) silent past EventsRetention. now is the wall clock (Go time.Now): the retention cut and each
 * entry's `at`; default the real clock.
 */
export async function newEventLog(dataDir: string, now: () => Date = () => new Date()): Promise<EventLog> {
  const dir = join(dataDir, EventsDir);
  await mkdir(dir, { recursive: true, mode: 0o755 });
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    // Go: a ReadDir error skips the retention
  }
  const cut = now().getTime() - EventsRetention;
  for (const name of names) {
    const p = join(dir, name);
    try {
      if ((await lstat(p)).mtimeMs < cut) await remove(p);
    } catch {
      // Go: an Info error skips the entry; a failed Remove is ignored
    }
  }
  return new EventLog(dir, now);
}

/** Go: os.Remove — a file, or an empty directory. */
async function remove(p: string): Promise<void> {
  try {
    await unlink(p);
  } catch (err) {
    try {
      await rmdir(p);
    } catch {
      throw err;
    }
  }
}

/** Go: eventsFileName — "daemon.jsonl" for the station scope, else "wi-" + url.PathEscape(wi) + ".jsonl". */
export function eventsFileName(wi: string): string {
  if (wi === '') return daemonEvents;
  return 'wi-' + pathEscape(wi) + '.jsonl';
}

/**
 * Go: readEventsFile — parses one events file, lines of any length; a torn or foreign line (one json.Unmarshal
 * refuses, or a seq that is not positive) is skipped. Rejects when the file cannot be read.
 */
export async function readEventsFile(path: string): Promise<protocol.EventEntry[]> {
  const data = await readFile(path);
  const out: protocol.EventEntry[] = [];
  for (let start = 0; start < data.length; ) {
    const nl = data.indexOf(0x0a, start);
    const end = nl < 0 ? data.length : nl + 1;
    const line = data.toString('utf8', start, end);
    start = end;
    let e: protocol.EventEntry;
    try {
      e = decode(protocol.EventEntry, line);
    } catch {
      continue;
    }
    if (Number(e.seq ?? 0) > 0) out.push(e);
  }
  return out;
}

function isNotExist(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}
