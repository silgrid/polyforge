// verifyqueue.ts — the heavy-run admission queue (polyforge#286 dev.29 E4). Go:
// internal/polyforge/daemon/verifyqueue.go. Every dispatch of a step declaring `resources: { admission: heavy }`
// asks it before its process starts; a run is admitted only while two gates are open at once:
//   - a global heavy-run slot: fewer than [daemon] max_concurrent_bars (live, default one per 16 CPUs, at least 1)
//     admitted runs are running;
//   - the load: the 1-minute load average is below [daemon] bar_load_threshold (live, default cores-4, at least 1),
//     and the last admission is at least SETTLE_MS old — both ignored when the load cannot be read, and while no
//     admitted run is running.
// A denied run waits in the admission order (priority, then the time it first queued, then arrival) and holds no
// process, no budget and no job slot. A running dispatch's own heavy command (`pf step heavy`) asks the same queue
// through enterCommand; it waits with its agent resident. State is memory only (the driver's execution.json is the
// durable record).
//
// Reach: station code only — the drivers call it in-process through the VerifyAdmission port (cellAdmission), the
// step face's heavy verbs through HeavyLeases; the status and watch faces read statusFace/waiting.

import { loadavg } from 'node:os';
import { defaultBarLoadThreshold, defaultMaxConcurrentBars } from '../../../settings/src/index.ts';
import type { protocol } from '../../../contract/index.ts';
import type { driver } from '@polyforge/pf-engine/seams';
import { rankOf } from './modes.ts';

/** The construction knobs (tests inject both). */
export interface VerifyQueueOptions {
  /** the 1-minute load average; null = unknown (the load gate is ignored). Default readLoadAvg */
  load?: () => number | null;
  /** stamps an entry that carries no since, and times the settle after an admission; default () => new Date() */
  now?: () => Date;
}

/**
 * How long a further run waits after an admission while another runs: the 1-minute load average shows a new run's
 * load only after about a minute, so a load read sooner would admit a second run on the first one's idle start.
 */
export const SETTLE_MS = 60_000;

/** Go vqEntry: one ask, queued until granted, then running until released (the driver's AdmissionTicket). */
export interface VerifyTicket extends driver.AdmissionTicket {}

/** Go verifyWaiting: one work item's queued state for the watch and status faces. */
export interface VerifyWaiting {
  position: number;
  reason: string;
  since: Date;
}

/** Go vqRank: a run's place in the admission order (priority, then the time it first queued, then arrival). */
interface Rank {
  prio: number;
  sinceMs: number;
  seq: number;
}

/** Go vqRank.before. */
function before(a: Rank, b: Rank): boolean {
  if (a.prio !== b.prio) return a.prio < b.prio;
  if (a.sinceMs !== b.sinceMs) return a.sinceMs < b.sinceMs;
  return a.seq < b.seq;
}

/** Go vqEntry. */
class Entry implements VerifyTicket {
  granted = false;
  released = false;
  position = 0;
  reason = '';
  readonly wi: string;
  /** a command-level ask (`pf step heavy`): its agent process stays resident while it waits */
  readonly command: boolean;
  readonly priority: string;
  readonly since: Date;
  readonly seq: number;
  readonly onRelease: (e: Entry) => void;
  readonly #ready: Promise<void>;
  #open!: () => void;

  constructor(wi: string, command: boolean, priority: string, since: Date, seq: number, onRelease: (e: Entry) => void) {
    this.wi = wi;
    this.command = command;
    this.priority = priority;
    this.since = since;
    this.seq = seq;
    this.onRelease = onRelease;
    this.#ready = new Promise((resolve) => {
      this.#open = resolve;
    });
  }
  rank(): Rank {
    return { prio: rankOf(this.priority), sinceMs: this.since.getTime(), seq: this.seq };
  }
  grant(): void {
    this.granted = true;
    this.reason = '';
    this.position = 0;
    this.#open();
  }
  /** Go Ready: settles once the run is admitted */
  ready(): Promise<void> {
    return this.#ready;
  }
  /** Go State */
  state(): [position: number, reason: string] {
    return [this.position, this.reason];
  }
  /** Go Release */
  release(): void {
    this.onRelease(this);
  }
}

/** Go's %.2f: the exact binary value rounded to two places, a tie to even (JS toFixed takes a tie up). */
function fixed2(x: number): string {
  const t = x * 200;
  if (Number.isInteger(t) && t % 2 !== 0 && t / 200 === x) {
    const lo = Math.floor(x * 100);
    return ((lo % 2 === 0 ? lo : lo + 1) / 100).toFixed(2);
  }
  return x.toFixed(2);
}

/** strconv.FormatFloat(x, 'g', -1, 64) for a threshold (%e from 1e+06 up and below 1e-04). */
function formatG(x: number): string {
  const a = Math.abs(x);
  if (x !== 0 && (a >= 1e6 || a < 1e-4)) return x.toExponential().replace(/e([+-])(\d)$/, 'e$10$2');
  return String(x);
}

/** Go verifyQueue: one per Host (shared by its Cells), or one per station when unhosted. */
export class VerifyQueue {
  #maxBars: number;
  #threshold: number;
  readonly #load: () => number | null;
  readonly #now: () => Date;
  #queued: Entry[] = [];
  readonly #running = new Set<Entry>();
  /** arrivals so far (the rank's last key) */
  #seq = 0;
  /** when the last run was admitted (ms); null before the first */
  #lastGrantMs: number | null = null;

  /** Go newVerifyQueue: the configured slot count and load threshold (0 = the default). */
  constructor(maxBars: number, threshold: number, opts?: VerifyQueueOptions) {
    this.#maxBars = maxBars;
    this.#threshold = threshold;
    this.#load = opts?.load ?? readLoadAvg;
    this.#now = opts?.now ?? (() => new Date());
  }
  /** Go SetLimits: re-sets the configured values (0 = the default) and admits what they now allow */
  setLimits(maxBars: number, threshold: number): void {
    const load = this.#load();
    this.#maxBars = maxBars;
    this.#threshold = threshold;
    this.#admit(load);
  }
  /** Go limitsLocked: the effective slot count and load threshold. */
  #limits(): [number, number] {
    const n = this.#maxBars <= 0 ? defaultMaxConcurrentBars() : this.#maxBars;
    const thr = this.#threshold <= 0 ? defaultBarLoadThreshold() : this.#threshold;
    return [n, thr];
  }
  /** Go enter: queues one ask and admits what the gates allow now */
  enter(req: driver.AdmissionRequest): VerifyTicket {
    return this.#enter(req, false);
  }
  /**
   * enterCommand: a command-level ask of a running dispatch (`pf step heavy`), in the same slots, load gate and
   * order as a step's; it differs only in what waiting means — its agent keeps its job slot (queuedFor ignores it).
   */
  enterCommand(req: driver.AdmissionRequest): VerifyTicket {
    return this.#enter(req, true);
  }
  #enter(req: driver.AdmissionRequest, command: boolean): VerifyTicket {
    const load = this.#load();
    this.#seq++;
    const since = req.since ?? this.#now();
    const e = new Entry(req.wi ?? '', command, req.priority ?? '', since, this.#seq, (x) => this.#release(x));
    this.#queued.push(e);
    this.#admit(load);
    return e;
  }
  /** Go Tick: re-evaluates the queue (the dispatch tick) */
  tick(): void {
    this.#admit(this.#load());
  }
  /** Go admitLocked: grants queued asks in the admission order while the gates allow; positions and reasons the rest. */
  #admit(load: number | null): void {
    this.#queued.sort((a, b) => (before(a.rank(), b.rank()) ? -1 : before(b.rank(), a.rank()) ? 1 : 0));
    const [limit, thr] = this.#limits();
    const nowMs = this.#now().getTime();
    const queued = this.#queued;
    this.#queued = [];
    for (const e of queued) {
      let reason = '';
      const settleLeft = this.#lastGrantMs === null ? 0 : this.#lastGrantMs + SETTLE_MS - nowMs;
      if (this.#running.size >= limit) {
        reason = `heavy-run slots full (${this.#running.size}/${limit} running)`;
      } else if (load !== null && this.#running.size > 0 && load >= thr) {
        reason = `load ${fixed2(load)} at or above the threshold ${formatG(thr)}`;
      } else if (load !== null && this.#running.size > 0 && settleLeft > 0) {
        reason = `load settling after the last start (${Math.ceil(settleLeft / 1000)} s left)`;
      }
      if (reason === '') {
        e.grant();
        this.#running.add(e);
        this.#lastGrantMs = nowMs;
        continue;
      }
      e.reason = reason;
      this.#queued.push(e);
    }
    this.#queued.forEach((e, i) => (e.position = i + 1));
  }
  /** Go vqEntry.release: an admitted run gives its slot back, a queued one leaves; what that allows is admitted. */
  #release(e: Entry): void {
    const load = this.#load();
    if (e.released) return;
    e.released = true;
    if (e.granted) this.#running.delete(e);
    else {
      const i = this.#queued.indexOf(e);
      if (i >= 0) this.#queued.splice(i, 1);
    }
    this.#admit(load);
  }
  /** Go queuedFor: a step-level run of wi waits in the queue (it then holds no job slot) */
  queuedFor(wi: string): boolean {
    return this.#queued.some((e) => e.wi === wi && !e.command);
  }
  /** admittedFor: wi holds an admitted heavy-run slot (step- or command-level): a further ask of it re-enters */
  admittedFor(wi: string): boolean {
    for (const e of this.#running) if (e.wi === wi) return true;
    return false;
  }
  /** Go waiting: wi's queued state; null when no run of wi is queued */
  waiting(wi: string): VerifyWaiting | null {
    const e = this.#queued.find((x) => x.wi === wi);
    return e === undefined ? null : { position: e.position, reason: e.reason, since: e.since };
  }
  /** Go statusFace: wi's queued state as the status face's job row shows it (null = not queued) */
  statusFace(wi: string): protocol.WatchVerifyQueue | null {
    const w = this.waiting(wi);
    if (w === null) return null;
    // Go: since.UTC().Format(time.RFC3339) — seconds, no fraction
    return { position: w.position, reason: w.reason, since: w.since.toISOString().replace(/\.\d{3}Z$/, 'Z') };
  }
}

/**
 * Go readLoadAvg: the 1-minute load average as /proc/loadavg writes it (null where there is none). The station may
 * not read files synchronously: os.loadavg (libuv) reads /proc/loadavg itself and falls back to sysinfo's fixed-point
 * figure; the kernel's own rounding (11 fraction bits, + FIXED_1/200, two decimals) maps either to /proc/loadavg's
 * number — the same Go parses (a two-decimal value passes through unchanged).
 */
export function readLoadAvg(): number | null {
  if (process.platform !== 'linux') return null;
  const avenrun = Math.round(loadavg()[0]! * 2048);
  const a = avenrun + 10;
  const int = Math.floor(a / 2048);
  const frac = Math.floor(((a % 2048) * 100) / 2048);
  return Number(`${int}.${String(frac).padStart(2, '0')}`);
}

/** Go cellAdmission: a Cell's driver.VerifyAdmission over the (possibly shared) queue — port factory. */
export function cellAdmission(q: VerifyQueue): driver.VerifyAdmission {
  return { enter: (req) => q.enter(req) };
}
