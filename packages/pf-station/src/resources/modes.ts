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
// the writers that persist (enqueue, settle, restore, purgeOrigin) run one at a time on the queue's write chain, as
// Go's writers hold q.mu across their write. An appended entry (enqueue, restore) joins the in-memory queue once its
// write landed, so nothing takes it before it is on disk; a purged entry leaves it before its write, so nothing takes
// it while the purge is written (a failed write puts it back) — Go's readers wait out the write on q.mu instead.
//
// Reach: station code only. No route serves these; a step or task agent reaches none of it.

import { readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { formatRFC3339NanoUTC, parseRFC3339Nano } from '@polyforge/pf-core/capsule';
import { decode, formatTime, go, GoTyped, GO_ZERO_TIME, marshalIndent, protocol } from '@polyforge/pf-core/contract';
import { at as crashAt } from '@polyforge/pf-core/crashpoint';
import { WrappedError } from '@polyforge/pf-core/errors';
import { EvSubmitDropped } from '@polyforge/pf-engine/observe';
import { StateClaiming } from '@polyforge/pf-engine/runtime/state';
import type { runtime } from '@polyforge/pf-engine/seams';

/** Go errShuttingDown's text: every refusal of a request the stopping station can no longer take, answered DAEMON-410. */
export const shuttingDownText = 'daemon is shutting down (DAEMON-410)';
/** Go errShuttingDown: the admission refusal once shutting_down is latched; routes map it to DAEMON-410. */
export const ErrShuttingDown: Error = new Error(shuttingDownText);

/** Go runtime.OriginAuto: an auto-pulled claim (pf ops auto on). */
export const OriginAuto = 'auto';

/** Go protocol.HeartbeatModeAuto / HeartbeatModeManual: the mode string the machines heartbeat carries. */
export const HeartbeatModeAuto = 'auto';
export const HeartbeatModeManual = 'manual';

/** loadDaemonState's write of the switch (Go writes d.modes.auto directly, past SetAuto's latch check). */
let setAutoRaw: (m: ModeCtl, on: boolean) => void;

/**
 * Go ModeCtl: the auto switch and the admission against the shutting_down latch (which gates both external
 * submissions and the auto-pull's next fetch).
 */
export class ModeCtl {
  #auto = false;
  #shuttingDown = false;

  static {
    setAutoRaw = (m, on) => {
      m.#auto = on;
    };
  }

  /** Go Auto: the auto-pull switch */
  auto(): boolean {
    return this.#auto;
  }
  /** Go HeartbeatMode: "auto" | "manual" */
  heartbeatMode(): string {
    return this.#auto ? HeartbeatModeAuto : HeartbeatModeManual;
  }
  /** Go ShuttingDown */
  shuttingDown(): boolean {
    return this.#shuttingDown;
  }
  /** Go SetShuttingDown: latches one-way, before any other shutdown action */
  setShuttingDown(): void {
    this.#shuttingDown = true;
  }
  /** Go SetAuto: throws ErrShuttingDown once the latch is set */
  setAuto(on: boolean): void {
    if (this.#shuttingDown) throw ErrShuttingDown;
    this.#auto = on;
  }
  /** Go AdmitSubmit: a claim/resume is always legal except once shutting_down is latched (throws ErrShuttingDown) */
  admitSubmit(): void {
    if (this.#shuttingDown) throw ErrShuttingDown;
  }
  /** Go AdmitAutoPull: auto on and not shutting down */
  admitAutoPull(): boolean {
    return this.#auto && !this.#shuttingDown;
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
  return priorityRank.get(priority) ?? priorityRank.get('normal')!;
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
  let d = deferralBaseMs;
  for (let i = 1; i < n && d < deferralMaxMs; i++) d *= 2;
  return d > deferralMaxMs ? deferralMaxMs : d;
}

/** Go's time.Time zero test and order on the kept time text (nanoseconds; unparsable text sorts as the zero time). */
function instant(t: string): bigint {
  return parseRFC3339Nano(t) ?? ZERO_NS;
}
const ZERO_NS = parseRFC3339Nano(GO_ZERO_TIME)!;
function isZeroTime(t: string | undefined): boolean {
  return t === undefined || t === '' || instant(t) === ZERO_NS;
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

  #pending: QEntry[] = [];
  /** taken but not yet settled: the dispatcher popped them and the claim has not finished (not persisted as such) */
  readonly #inflight = new Map<string, QEntry>();
  readonly #occupied: () => ReadonlySet<string>;
  #maxConc: number;
  readonly #now: () => Date;
  /** the persisting writers, one at a time (Go: q.mu held across persistLocked) */
  #writes: Promise<unknown> = Promise.resolve();

  /**
   * Go NewJobQueue: maxConc is the cap; occupied answers the work items holding a slot, derived from the runtime's
   * live job list (the single source of truth).
   */
  constructor(maxConc: number, occupied: () => ReadonlySet<string>, opts?: JobQueueOptions) {
    this.#maxConc = maxConc;
    this.#occupied = occupied;
    this.#now = opts?.now ?? (() => new Date());
    this.persist = opts?.persist ?? null;
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#writes.then(fn, fn);
    this.#writes = run.catch(() => {});
    return run;
  }

  /** Go snapshotLocked: the persisted view, inflight first (older), then pending. */
  #snapshot(): QEntry[] {
    return [...this.#inflight.values(), ...this.#pending];
  }

  async #write(entries: readonly QEntry[]): Promise<void> {
    if (this.persist !== null) await this.persist(entries);
  }

  /** Go SetMaxConcurrent: throws "max_concurrent_jobs must be >= 1 (DAEMON-400)" for n < 1 */
  setMaxConcurrent(n: number): void {
    if (n < 1) throw new Error('max_concurrent_jobs must be >= 1 (DAEMON-400)');
    this.#maxConc = n;
  }
  maxConcurrent(): number {
    return this.#maxConc;
  }
  /** Go Idle: nothing pending, nothing in flight */
  idle(): boolean {
    return this.#pending.length === 0 && this.#inflight.size === 0;
  }
  /** Go Enqueue: appends and persists before resolving (an accepted submit is on disk); a persist failure rolls back */
  async enqueue(e: QEntryInit): Promise<void> {
    await this.enqueueIf(e, null);
  }
  /**
   * Go EnqueueIf: Enqueue gated by admit, evaluated in the same write step as the append (the auto wave passes
   * ModeCtl.admitAutoPull, so an auto-off flip and its purge cannot miss the entry). false = nothing landed.
   */
  enqueueIf(e: QEntryInit, admit: (() => boolean) | null): Promise<boolean> {
    const now = formatTime(new Date());
    const enqueuedAt = isZeroTime(e.enqueuedAt) ? now : e.enqueuedAt!;
    const entry: QEntry = {
      workItemID: e.workItemID,
      priority: e.priority ?? '',
      enqueuedAt,
      models: e.models ?? null,
      submittedAt: isZeroTime(e.submittedAt) ? enqueuedAt : e.submittedAt!,
      origin: e.origin ?? { kind: '' },
      notBeforeMs: 0,
      deferrals: 0,
    };
    return this.#serial(async () => {
      if (admit !== null && !admit()) return false;
      await this.#write([...this.#snapshot(), entry]);
      this.#pending.push(entry);
      return true;
    });
  }
  /** Go Settle: ends a taken entry's inflight state and persists the dequeue (rejects with the persist error) */
  settle(wi: string): Promise<void> {
    return this.#serial(async () => {
      if (!this.#inflight.has(wi)) return;
      try {
        await this.#write(this.#snapshot().filter((e) => e !== this.#inflight.get(wi)));
      } finally {
        // Go deletes before the write and keeps the delete on a failed one (the file still carries the entry)
        this.#inflight.delete(wi);
      }
    });
  }
  /** Go Requeue: a taken entry back to pending with its next backoff; nothing written (it never left the file) */
  requeue(wi: string): void {
    const e = this.#inflight.get(wi);
    if (e === undefined) return;
    this.#inflight.delete(wi);
    e.deferrals++;
    e.notBeforeMs = this.#now().getTime() + deferralBackoff(e.deferrals);
    this.#pending.push(e);
  }
  /** Go Restore: appends the replayed entries and persists in one write; a persist failure rolls them back */
  restore(es: readonly QEntry[]): Promise<void> {
    const add = es.map((e) => ({ ...e }));
    return this.#serial(async () => {
      await this.#write([...this.#snapshot(), ...add]);
      this.#pending.push(...add);
    });
  }
  /** Go PurgeOrigin: drops every pending entry of the origin kind and persists; answers the dropped ([] = none) */
  purgeOrigin(kind: string): Promise<QEntry[]> {
    return this.#serial(async () => {
      const original = this.#pending.slice();
      const dropped = original.filter((e) => e.origin.kind === kind);
      if (dropped.length === 0) return [];
      const gone = new Set(dropped);
      this.#pending = original.filter((e) => !gone.has(e));
      const kept = this.#pending.slice();
      try {
        await this.#write(this.#snapshot());
      } catch (err) {
        // Go: q.pending = original. A take or a requeue may have run while the write was out: keep what they did
        // and put the dropped entries back where they were.
        const current = new Set(this.#pending);
        const wasKept = new Set(kept);
        const appended = this.#pending.filter((e) => !wasKept.has(e));
        this.#pending = [...original.filter((e) => gone.has(e) || current.has(e)), ...appended];
        throw err;
      }
      return dropped.map((e) => ({ ...e }));
    });
  }
  isPending(wi: string): boolean {
    return this.#pending.some((e) => e.workItemID === wi);
  }
  /** Go IsRunning: its claim is under way, or it holds a slot */
  isRunning(wi: string): boolean {
    if (this.#inflight.has(wi)) return true; // its claim is under way (B-8)
    return this.#occupied().has(wi);
  }
  /** Go LenQueued: pending plus the claims under way the runtime does not list yet */
  lenQueued(): number {
    let n = this.#pending.length;
    const busy = this.#occupied();
    for (const wi of this.#inflight.keys()) if (!busy.has(wi)) n++;
    return n;
  }
  lenPending(): number {
    return this.#pending.length;
  }
  /** Go busyLocked: the runtime's live jobs plus the in-flight claims not yet among them. */
  #busy(): number {
    const busy = this.#occupied();
    let n = busy.size;
    for (const wi of this.#inflight.keys()) if (!busy.has(wi)) n++;
    return n;
  }
  /** Go FreeSlots: max − busy, at least 0 */
  freeSlots(): number {
    const n = this.#maxConc - this.#busy();
    return n < 0 ? 0 : n;
  }
  /** Go Busy: running jobs plus claims in flight */
  busy(): number {
    return this.#busy();
  }
  /** Go Startable: whether take would answer an entry now */
  startable(): boolean {
    if (this.#busy() >= this.#maxConc) return false;
    const now = this.#now().getTime();
    return this.#pending.some((e) => !this.#inflight.has(e.workItemID) && !(e.notBeforeMs > now));
  }
  /** Go Take: the next due pending entry if a slot is free (null = not now); it is in flight afterwards */
  take(): QEntry | null {
    if (this.#pending.length === 0 || this.#busy() >= this.#maxConc) return null;
    const now = this.#now().getTime();
    let best = -1;
    let bestAt = 0n;
    for (let i = 0; i < this.#pending.length; i++) {
      const a = this.#pending[i]!;
      if (a.notBeforeMs > now) continue;
      if (this.#inflight.has(a.workItemID)) continue;
      const aAt = instant(a.enqueuedAt);
      if (best < 0) {
        best = i;
        bestAt = aAt;
        continue;
      }
      const b = this.#pending[best]!;
      const ra = rankOf(a.priority);
      const rb = rankOf(b.priority);
      if (ra < rb || (ra === rb && aAt < bestAt)) {
        best = i;
        bestAt = aAt;
      }
    }
    if (best < 0) return null;
    const [e] = this.#pending.splice(best, 1);
    this.#inflight.set(e!.workItemID, e!); // stays in the file until settle
    return { ...e! };
  }
}

/** Go daemonStateFile / submitQueueFile. */
export const daemonStateFile = 'daemon-state.json';
export const submitQueueFile = 'submit-queue.json';

/** Go daemonState: the persisted switch (the cap is never persisted). */
interface DaemonStateRecord {
  version: number;
  auto: boolean;
}
const daemonStateType = go.struct<DaemonStateRecord>('daemon.daemonState', () => [go.field('version', go.int), go.field('auto', go.bool)]);

/** Go qEntry's persisted fields, keyed by their JSON names. */
interface QEntryRecord {
  work_item_id?: string;
  priority?: string;
  enqueued_at?: string;
  models?: string[] | null;
  submitted_at?: string;
  origin?: protocol.Origin;
}
const qEntryType = go.struct<QEntryRecord>('daemon.qEntry', () => [
  go.field('work_item_id', go.string),
  go.field('priority', go.string, 'omitempty'),
  go.field('enqueued_at', go.time),
  go.field('models', go.slice(go.string), 'omitempty'),
  go.field('submitted_at', go.time),
  go.field('origin', protocol.Origin),
]);
interface SubmitQueueRecord {
  version: number;
  entries: QEntryRecord[] | null;
}
const submitQueueType = go.struct<SubmitQueueRecord>('daemon.submitQueueState', () => [
  go.field('version', go.int),
  go.field('entries', go.slice(qEntryType)),
]);

function recordOf(e: QEntry): QEntryRecord {
  return {
    work_item_id: e.workItemID,
    priority: e.priority,
    enqueued_at: e.enqueuedAt,
    models: e.models,
    submitted_at: e.submittedAt,
    origin: e.origin,
  };
}

function entryOf(r: QEntryRecord): QEntry {
  return {
    workItemID: r.work_item_id ?? '',
    priority: r.priority ?? '',
    enqueuedAt: r.enqueued_at ?? GO_ZERO_TIME,
    models: r.models ?? null,
    submittedAt: r.submitted_at ?? GO_ZERO_TIME,
    origin: { kind: r.origin?.kind ?? '', ...(r.origin?.owner !== undefined ? { owner: r.origin.owner } : {}) },
    notBeforeMs: 0,
    deferrals: 0,
  };
}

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
  /** one stderr line, without its newline (default: process.stderr) */
  log?: (line: string) => void;
}

function logOf(c: { log?: (line: string) => void }): (line: string) => void {
  return c.log ?? ((line) => void process.stderr.write(line + '\n'));
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Go statePath: <DataDir>/daemon-state.json. */
export function statePath(dataDir: string): string {
  return join(dataDir, daemonStateFile);
}

/** Go loadDaemonState: auto from the state file (missing = first boot, auto off); rejects for an unreadable file. */
export async function loadDaemonState(c: Pick<ModesCell, 'dataDir' | 'modes'>): Promise<void> {
  setAutoRaw(c.modes, false);
  let raw: Buffer;
  try {
    raw = await readFile(statePath(c.dataDir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; // first boot
    throw err;
  }
  let st: DaemonStateRecord;
  try {
    st = decode(daemonStateType, raw.toString('utf8'));
  } catch (err) {
    throw new WrappedError(`daemon: ${daemonStateFile} unparsable: `, err);
  }
  setAutoRaw(c.modes, st.auto ?? false);
}

/** Go persistDaemonState: {version: 1, auto} atomically, 0600. */
export async function persistDaemonState(c: Pick<ModesCell, 'dataDir' | 'modes'>): Promise<void> {
  const blob = marshalIndent(daemonStateType, { version: 1, auto: c.modes.auto() }, '', '  ');
  await writeAsync(statePath(c.dataDir), Buffer.from(blob), 0o600);
}

/** Go persistModeQuietly: a persist failure is one loud line, never a failed change. */
export async function persistModeQuietly(c: Pick<ModesCell, 'dataDir' | 'modes' | 'log'>): Promise<void> {
  try {
    await persistDaemonState(c);
  } catch (err) {
    logOf(c)(`daemon: state persist failed: ${messageOf(err)}`);
  }
}

/** Go queuePath: <DataDir>/submit-queue.json. */
export function queuePath(dataDir: string): string {
  return join(dataDir, submitQueueFile);
}

/** Go persistQueue: {version: 1, entries} atomically, 0600 (the JobQueue's persist, bound to dataDir). */
export async function persistQueue(dataDir: string, entries: readonly QEntry[]): Promise<void> {
  const blob = marshalIndent(submitQueueType, { version: 1, entries: entries.map(recordOf) }, '', '  ');
  await writeAsync(queuePath(dataDir), Buffer.from(blob), 0o600);
}

/**
 * Go loadPersistedQueue: the previous run's entries (missing = none); an unparsable file is set aside as
 * submit-queue.json.corrupt and reported, never fatal.
 */
export async function loadPersistedQueue(c: Pick<ModesCell, 'dataDir' | 'log'>): Promise<QEntry[]> {
  const path = queuePath(c.dataDir);
  let raw: Buffer;
  try {
    raw = await readFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logOf(c)(`daemon: ${submitQueueFile} unreadable: ${messageOf(err)}`);
    return [];
  }
  let st: SubmitQueueRecord;
  try {
    st = decode(submitQueueType, raw.toString('utf8'));
  } catch (err) {
    await rename(path, path + '.corrupt').catch(() => {});
    logOf(c)(`daemon: ${submitQueueFile} unparsable (set aside as .corrupt): ${messageOf(err)}`);
    return [];
  }
  return (st.entries ?? []).map(entryOf);
}

/** Go dropReplay: one stderr line and a submit_dropped event (reason, submitted_at in UTC, origin when set). */
export async function dropReplay(c: Pick<ModesCell, 'obs' | 'log'>, e: QEntry, reason: string): Promise<void> {
  logOf(c)(`daemon: submit replay: ${e.workItemID} dropped: ${reason}`);
  await droppedEvent(c, e, reason);
}

/** The submit_dropped event of a replay or an auto-off purge (Go: the map body of dropReplay and autoOffPurge). */
async function droppedEvent(c: Pick<ModesCell, 'obs'>, e: QEntry, reason: string): Promise<void> {
  if (c.obs === null) return;
  const body: Record<string, unknown> = { reason, submitted_at: formatRFC3339NanoUTC(instant(e.submittedAt)) };
  if (e.origin.kind !== '') body['origin'] = new GoTyped(protocol.Origin, e.origin);
  await c.obs
    .events()
    .append(e.workItemID, EvSubmitDropped, body)
    .catch(() => {});
}

/**
 * Go replaySubmitQueue: re-enqueues the submits the previous process accepted but never started — after the
 * runtime's restart, before the face serves, asking aihub nothing. An auto entry on a Cell with auto off and a work
 * item the runtime already holds (other than claiming) are dropped; crash point `queue.replay:<i>` before each kept
 * entry; one write after the filter.
 */
export async function replaySubmitQueue(c: ModesCell): Promise<void> {
  const entries = await loadPersistedQueue(c);
  const keep: QEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.workItemID === '') continue;
    if (e.origin.kind === OriginAuto && !c.modes.auto()) {
      // v2-converge §5 at replay (audit B3b): the previous process's auto entries do not re-enter a machine the
      // operator turned auto off on; explicit entries replay as before
      await dropReplay(c, e, 'auto is off on this machine (only explicit pf submit replays)');
      continue;
    }
    const ji = c.rt.info(e.workItemID);
    if (ji !== null && ji.state !== StateClaiming) {
      await dropReplay(c, e, 'the work item is already held by this daemon (claiming-journal replay or kept record)');
      continue;
    }
    crashAt('queue.replay:' + i);
    keep.push(e);
  }
  // ONE write, after the filter: the file keeps the previous process's entries until then, so a crash mid-replay
  // loses none of them; it is rewritten even when nothing survived, so dropped entries do not replay again
  try {
    await c.q.restore(keep);
  } catch (err) {
    logOf(c)(`daemon: submit replay: queue persist failed: ${messageOf(err)}`);
  }
}

/** Go autoOffPurge (daemon.go:1738): auto off drops the pending auto entries, each a submit_dropped event. */
export async function autoOffPurge(c: Pick<ModesCell, 'q' | 'obs' | 'log'>): Promise<void> {
  let dropped: QEntry[];
  try {
    dropped = await c.q.purgeOrigin(OriginAuto);
  } catch (err) {
    logOf(c)(`daemon: auto-off queue purge failed: ${messageOf(err)}`);
    return;
  }
  for (const e of dropped) {
    logOf(c)(`daemon: auto off: pending ${e.workItemID} dropped from the submit queue`);
    await droppedEvent(c, e, 'auto off');
  }
}
