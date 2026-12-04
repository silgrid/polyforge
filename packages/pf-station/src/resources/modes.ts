// modes.ts — the auto switch and admission, the pending-job (submit) queue and the station's own small state files
// (polyforge#286 dev.29 E4). Go: internal/polyforge/daemon/modes.go, plus daemon.go autoOffPurge (:1738), which is
// the queue's other purge face.
//
// A Cell has ONE switch (auto on|off) and ONE number (max concurrent jobs): auto off = only explicit pf submit; auto
// on = the station also pulls the aihub ready queue. The switch changes only how future work is sourced and is
// independent of the shutting_down latch. Jobs/attempts bookkeeping is the runtime's state file, never duplicated.
//
// On-disk formats are frozen at dev.28 (plan-arch §5.1): <DataDir>/submit-queue.json {version, entries[qEntry]} and
// <DataDir>/daemon-state.json {version, auto}, both MarshalIndent("", "  ") without a trailing newline, 0600, atomic.
// Times are kept as the Go time text they were read or stamped with, so a Go-written entry rewrites byte-identically.
//
// Locking (AGENTS.md runtime locking): every in-memory read and change is synchronous (one event loop, no lock);
// the writers that persist (enqueue, settle, restore, purgeOrigin) run one at a time on the queue's write chain.
//
// Reach: station code only. No route serves these; a step or task agent reaches none of it.

import type { protocol } from '@polyforge/pf-core/contract';
import type { runtime } from '@polyforge/pf-engine/seams';

/** Go errShuttingDown: the admission refusal once shutting_down is latched; routes map it to DAEMON-410. */
export const ErrShuttingDown: Error = new Error('daemon is shutting down (DAEMON-410)');

/** Go runtime.OriginAuto: an auto-pulled claim (pf ops auto on). */
export const OriginAuto = 'auto';

/** Go protocol.HeartbeatModeAuto / HeartbeatModeManual: the mode string the machines heartbeat carries. */
export const HeartbeatModeAuto = 'auto';
export const HeartbeatModeManual = 'manual';

/**
 * Go ModeCtl: the auto switch and the admission against the shutting_down latch (which gates both external
 * submissions and the auto-pull's next fetch).
 */
export class ModeCtl {
  /** Go Auto: the auto-pull switch */
  auto(): boolean {
    throw new Error('unimplemented: ModeCtl.auto');
  }
  /** Go HeartbeatMode: "auto" | "manual" */
  heartbeatMode(): string {
    throw new Error('unimplemented: ModeCtl.heartbeatMode');
  }
  /** Go ShuttingDown */
  shuttingDown(): boolean {
    throw new Error('unimplemented: ModeCtl.shuttingDown');
  }
  /** Go SetShuttingDown: latches one-way, before any other shutdown action */
  setShuttingDown(): void {
    throw new Error('unimplemented: ModeCtl.setShuttingDown');
  }
  /** Go SetAuto: throws ErrShuttingDown once the latch is set */
  setAuto(on: boolean): void {
    void on;
    throw new Error('unimplemented: ModeCtl.setAuto');
  }
  /** Go AdmitSubmit: a claim/resume is always legal except once shutting_down is latched (throws ErrShuttingDown) */
  admitSubmit(): void {
    throw new Error('unimplemented: ModeCtl.admitSubmit');
  }
  /** Go AdmitAutoPull: auto on and not shutting down */
  admitAutoPull(): boolean {
    throw new Error('unimplemented: ModeCtl.admitAutoPull');
  }
}

/** Go NewModeCtl: starts with auto off. */
export function newModeCtl(): ModeCtl {
  return new ModeCtl();
}

/** Go priorityRank: urgent > high > normal > low (lower rank first). */
export const priorityRank: ReadonlyMap<string, number> = new Map([
  ['urgent', 0],
  ['high', 1],
  ['normal', 2],
  ['low', 3],
]);

/** Go rankOf: an unknown priority ranks as normal. */
export function rankOf(priority: string): number {
  void priority;
  throw new Error('unimplemented: rankOf');
}

/**
 * Go qEntry: one pending submit. workItemID … origin are the persisted shape (submit-queue.json); notBeforeMs and
 * deferrals are the running process's own DAEMON-503 backoff (json:"-"), starting over at a restart.
 */
export interface QEntry {
  workItemID: string;
  /** "" = normal */
  priority: string;
  /** the FIFO key: Go time text (RFC 3339, nanoseconds) */
  enqueuedAt: string;
  /** the manual `pf submit --models` list (null = none) */
  models: string[] | null;
  /** when the submit was accepted (replay evidence; equals enqueuedAt for a live submit) */
  submittedAt: string;
  origin: protocol.Origin;
  /** the backoff's earliest retry, ms since the epoch (0 = none) */
  notBeforeMs: number;
  deferrals: number;
}

/** What an enqueue is handed: the caller's intent; the queue stamps the times it leaves empty. */
export interface QEntryInit {
  workItemID: string;
  priority?: string;
  models?: string[] | null;
  origin?: protocol.Origin;
  /** "" / undefined = now */
  enqueuedAt?: string;
  /** "" / undefined = enqueuedAt */
  submittedAt?: string;
}

/** Go deferralBase / deferralMax: the hub-unavailable backoff bounds (1 s, 2 s, 4 s … capped at 30 s). */
export const deferralBaseMs = 1000;
export const deferralMaxMs = 30_000;

/** Go deferralBackoff: the wait after the n-th (1-based) consecutive deferral. */
export function deferralBackoff(n: number): number {
  void n;
  throw new Error('unimplemented: deferralBackoff');
}

/** Go jobQueue's construction knobs. */
export interface JobQueueOptions {
  /** the clock of the backoff (Go q.now; default () => new Date()) */
  now?: () => Date;
  /** atomically rewrites the queue file from the snapshot (inflight + pending); null = memory only */
  persist?: ((entries: readonly QEntry[]) => Promise<void>) | null;
}

/**
 * Go jobQueue: priority DESC, FIFO within a priority, no preemption, ordered backfill; one queue and one cap shared by
 * manual submits and auto pulls. A taken entry stays in flight — and in the file — until settled.
 */
export class JobQueue {
  /** Go q.persist: set once the station holds its data dir (Go: d.q.persist = d.persistQueue) */
  persist: ((entries: readonly QEntry[]) => Promise<void>) | null = null;

  /**
   * Go NewJobQueue: maxConc is the cap; occupied answers the work items holding a slot, derived from the runtime's
   * live job list (the single source of truth).
   */
  constructor(maxConc: number, occupied: () => ReadonlySet<string>, opts?: JobQueueOptions) {
    void maxConc, occupied, opts;
  }

  /** Go SetMaxConcurrent: throws "max_concurrent_jobs must be >= 1 (DAEMON-400)" for n < 1 */
  setMaxConcurrent(n: number): void {
    void n;
    throw new Error('unimplemented: JobQueue.setMaxConcurrent');
  }
  maxConcurrent(): number {
    throw new Error('unimplemented: JobQueue.maxConcurrent');
  }
  /** Go Idle: nothing pending, nothing in flight */
  idle(): boolean {
    throw new Error('unimplemented: JobQueue.idle');
  }
  /** Go Enqueue: appends and persists before resolving (an accepted submit is on disk); a persist failure rolls back */
  enqueue(e: QEntryInit): Promise<void> {
    void e;
    throw new Error('unimplemented: JobQueue.enqueue');
  }
  /**
   * Go EnqueueIf: Enqueue gated by admit, evaluated in the same write step as the append (the auto wave passes
   * ModeCtl.admitAutoPull, so an auto-off flip and its purge cannot miss the entry). false = nothing landed.
   */
  enqueueIf(e: QEntryInit, admit: (() => boolean) | null): Promise<boolean> {
    void e, admit;
    throw new Error('unimplemented: JobQueue.enqueueIf');
  }
  /** Go Settle: ends a taken entry's inflight state and persists the dequeue (rejects with the persist error) */
  settle(wi: string): Promise<void> {
    void wi;
    throw new Error('unimplemented: JobQueue.settle');
  }
  /** Go Requeue: a taken entry back to pending with its next backoff; nothing written (it never left the file) */
  requeue(wi: string): void {
    void wi;
    throw new Error('unimplemented: JobQueue.requeue');
  }
  /** Go Restore: appends the replayed entries and persists in one write; a persist failure rolls them back */
  restore(es: readonly QEntry[]): Promise<void> {
    void es;
    throw new Error('unimplemented: JobQueue.restore');
  }
  /** Go PurgeOrigin: drops every pending entry of the origin kind and persists; answers the dropped ([] = none) */
  purgeOrigin(kind: string): Promise<QEntry[]> {
    void kind;
    throw new Error('unimplemented: JobQueue.purgeOrigin');
  }
  isPending(wi: string): boolean {
    void wi;
    throw new Error('unimplemented: JobQueue.isPending');
  }
  /** Go IsRunning: its claim is under way, or it holds a slot */
  isRunning(wi: string): boolean {
    void wi;
    throw new Error('unimplemented: JobQueue.isRunning');
  }
  /** Go LenQueued: pending plus the claims under way the runtime does not list yet */
  lenQueued(): number {
    throw new Error('unimplemented: JobQueue.lenQueued');
  }
  lenPending(): number {
    throw new Error('unimplemented: JobQueue.lenPending');
  }
  /** Go FreeSlots: max − busy, at least 0 */
  freeSlots(): number {
    throw new Error('unimplemented: JobQueue.freeSlots');
  }
  /** Go Busy: running jobs plus claims in flight */
  busy(): number {
    throw new Error('unimplemented: JobQueue.busy');
  }
  /** Go Startable: whether take would answer an entry now */
  startable(): boolean {
    throw new Error('unimplemented: JobQueue.startable');
  }
  /** Go Take: the next due pending entry if a slot is free (null = not now); it is in flight afterwards */
  take(): QEntry | null {
    throw new Error('unimplemented: JobQueue.take');
  }
}

/** Go daemonStateFile / submitQueueFile. */
export const daemonStateFile = 'daemon-state.json';
export const submitQueueFile = 'submit-queue.json';

/** The observe lane's events face the queue writes submit_dropped to (D3d Observe satisfies it). */
export interface QueueEvents {
  events(): { append(wi: string, kind: string, body?: unknown): Promise<void> };
}

/** One Cell's view the state files and the replay use (Go: the *Daemon fields modes.go reads). */
export interface ModesCell {
  /** Go d.cfg.DataDir */
  dataDir: string;
  modes: ModeCtl;
  q: JobQueue;
  /** Go d.rt (only Info is read) */
  rt: Pick<runtime.RuntimeFacade, 'info'>;
  /** Go d.obs (null = no observe lane) */
  obs: QueueEvents | null;
  /** one stderr line (default process.stderr) */
  log?: (line: string) => void;
}

/** Go statePath: <DataDir>/daemon-state.json. */
export function statePath(dataDir: string): string {
  void dataDir;
  throw new Error('unimplemented: statePath');
}

/** Go loadDaemonState: auto from the state file (missing = first boot, auto off); rejects for an unreadable file. */
export async function loadDaemonState(c: Pick<ModesCell, 'dataDir' | 'modes'>): Promise<void> {
  void c;
  throw new Error('unimplemented: loadDaemonState');
}

/** Go persistDaemonState: {version: 1, auto} atomically, 0600. */
export async function persistDaemonState(c: Pick<ModesCell, 'dataDir' | 'modes'>): Promise<void> {
  void c;
  throw new Error('unimplemented: persistDaemonState');
}

/** Go persistModeQuietly: a persist failure is one loud line, never a failed change. */
export async function persistModeQuietly(c: Pick<ModesCell, 'dataDir' | 'modes' | 'log'>): Promise<void> {
  void c;
  throw new Error('unimplemented: persistModeQuietly');
}

/** Go queuePath: <DataDir>/submit-queue.json. */
export function queuePath(dataDir: string): string {
  void dataDir;
  throw new Error('unimplemented: queuePath');
}

/** Go persistQueue: {version: 1, entries} atomically, 0600 (the JobQueue's persist, bound to dataDir). */
export async function persistQueue(dataDir: string, entries: readonly QEntry[]): Promise<void> {
  void dataDir, entries;
  throw new Error('unimplemented: persistQueue');
}

/**
 * Go loadPersistedQueue: the previous run's entries (missing = none); an unparsable file is set aside as
 * submit-queue.json.corrupt and reported, never fatal.
 */
export async function loadPersistedQueue(c: Pick<ModesCell, 'dataDir' | 'log'>): Promise<QEntry[]> {
  void c;
  throw new Error('unimplemented: loadPersistedQueue');
}

/** Go dropReplay: one stderr line and a submit_dropped event (reason, submitted_at in UTC, origin when set). */
export async function dropReplay(c: Pick<ModesCell, 'obs' | 'log'>, e: QEntry, reason: string): Promise<void> {
  void c, e, reason;
  throw new Error('unimplemented: dropReplay');
}

/**
 * Go replaySubmitQueue: re-enqueues the submits the previous process accepted but never started — after the
 * runtime's restart, before the face serves, asking aihub nothing. An auto entry on a Cell with auto off and a work
 * item the runtime already holds (other than claiming) are dropped; crash point `queue.replay:<i>` before each kept
 * entry; one write after the filter.
 */
export async function replaySubmitQueue(c: ModesCell): Promise<void> {
  void c;
  throw new Error('unimplemented: replaySubmitQueue');
}

/** Go autoOffPurge (daemon.go:1738): auto off drops the pending auto entries, each a submit_dropped event. */
export async function autoOffPurge(c: Pick<ModesCell, 'q' | 'obs' | 'log'>): Promise<void> {
  void c;
  throw new Error('unimplemented: autoOffPurge');
}
