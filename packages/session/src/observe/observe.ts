// observe.ts — Go: internal/polyforge/observe/observe.go (polyforge#286 dev.29 D3d): the Observe hub — the
// supervisor's root object. It owns the events log (driver events land in it too, durably), builds one per-WI
// monitor per RTStarted, routes RTRecovered/RTFinished to the right monitor, and exposes the monitors' read faces
// (activities, progress, the events log) to the station. The runtime talks to Observe through two queues (RT
// lifecycle messages in, OB messages out); the agent handle a monitor watches is resolved when its lifecycle
// message is consumed (Config.agent).

import type { protocol } from '../../../contract/index.ts';
import { commitPush } from '../../../pf-engine/src/gitops/index.ts';
import { DefaultModelErrorGrace, Link, type Defaults, type Queue, type Registry } from '../supervise/index.ts';
import type { observe } from '../../../pf-engine/src/seams/index.ts';
import { EvJobFinished, EvJobStopped, newEventLog, type EventLog } from './events.ts';
import {
  DefaultDriverStall,
  Monitor,
  RTFinished,
  RTRecovered,
  RTStarted,
  type Attach,
  type Handle,
  type LocateLive,
  type MonitorCfg,
  type PushFunc,
  type WIInfo,
} from './monitor.ts';
import { DefaultRevalidateEvery } from './session.ts';
import type { Activity, LiveProgress } from './view.ts';

export { type Attach, DefaultDriverStall } from './monitor.ts';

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
  /** told each work item's close verdict once its job finished (wrapped, blocked, draft…); never awaited */
  finished?: ((wi: string, reason: string) => void) | null;
}

/** Go: protocol.PushTimeout — the hard bound on one capsule commit+push, ms. */
export const PushTimeout = 60_000;

/** Go: Config after fill(): every default applied. */
type Filled = Required<Omit<Config, 'agent' | 'rt' | 'ob' | 'pushFunc'>> & Pick<Config, 'agent' | 'rt' | 'ob'> & { pushFunc: PushFunc };

/** Go: Config.fill — zero fields take the documented defaults (a negative duration stays: it disables). */
function fill(cfg: Config): Filled {
  const or = (v: number | undefined, def: number): number => (v === undefined || v === 0 ? def : v);
  return {
    rt: cfg.rt,
    agent: cfg.agent,
    ob: cfg.ob,
    dataDir: cfg.dataDir,
    pushFunc: cfg.pushFunc ?? commitPush, // the signal (PushBound) bounds the chain push
    locateLive: cfg.locateLive ?? null,
    syncSubagents: cfg.syncSubagents ?? null,
    sessionVerify: cfg.sessionVerify ?? null,
    sessionRevalidateEveryMs: or(cfg.sessionRevalidateEveryMs, DefaultRevalidateEvery),
    registry: cfg.registry ?? null,
    pollIntervalMs: or(cfg.pollIntervalMs, 500),
    modelErrorGraceMs: or(cfg.modelErrorGraceMs, DefaultModelErrorGrace),
    driverStallMs: or(cfg.driverStallMs, DefaultDriverStall),
    liveLimits: cfg.liveLimits ?? null,
    pushRetryBackoffMs: or(cfg.pushRetryBackoffMs, 10_000),
    pushBackoffMaxMs: or(cfg.pushBackoffMaxMs, 5 * 60_000),
    pushBoundMs: or(cfg.pushBoundMs, PushTimeout),
    now: cfg.now ?? (() => new Date()),
    finished: cfg.finished ?? null,
  };
}

/** Go: Observe — the hub. Build it with newObserve. */
export class Observe {
  readonly #cfg: Filled;
  readonly #log: EventLog;
  readonly #monitors = new Map<string, Monitor>();
  /** the monitors' running loops (Go: wg) */
  readonly #running = new Set<Promise<void>>();

  /** Use newObserve. */
  constructor(cfg: Config, log: EventLog) {
    this.#cfg = fill(cfg);
    this.#log = log;
  }

  /**
   * Go: Run — drives the hub until signal aborts: every RT message, in order. On exit it stops every monitor,
   * waits for them and closes the events log.
   */
  async run(signal: AbortSignal): Promise<void> {
    try {
      for (;;) {
        for (let msg = this.#cfg.rt.pop(); msg !== undefined; msg = this.#cfg.rt.pop()) await this.onRT(msg);
        if (!(await this.#cfg.rt.notified(signal))) return;
      }
    } finally {
      this.#stopAll();
      await Promise.all([...this.#running]);
      this.#log.close();
    }
  }

  /** Appends one event; a failure is a degradation only. */
  async #event(wi: string, kind: string, body: Record<string, unknown>): Promise<void> {
    await this.#log.append(wi, kind, body).catch(() => {});
  }

  /** Go: onRT — one lifecycle message. */
  async onRT(msg: protocol.RTMsg): Promise<void> {
    const wi = msg.work_item;
    switch (msg.kind) {
      case RTStarted:
      case RTRecovered: {
        const a = this.#cfg.agent(wi);
        const h = a?.[0] ?? null;
        const info = a?.[1];
        const live = h !== null && info !== undefined && msg.spawn_n > 0 && info.workItem !== '';
        let m = this.#monitors.get(wi);
        if (msg.kind === RTRecovered && m !== undefined) {
          if (live) m.rtQ.push({ msg, handle: h });
          return;
        }
        // a start, or a recovery no monitor watches (a restart's, or a paused record's resume): it builds the monitor
        if (m !== undefined) m.requestStop(); // a stale monitor (no RTFinished): the new derivation wins
        if (!live) {
          if (msg.kind === RTStarted) await this.#event(wi, EvJobStopped, { error: 'RTStarted without a live agent or spawn_n; not monitored' });
          this.#take(wi);
          return;
        }
        m = this.newMonitor({ msg, handle: h }, info);
        this.#monitors.set(wi, m);
        await m.announceStart();
        const loop = m.run();
        this.#running.add(loop);
        void loop.finally(() => this.#running.delete(loop));
        return;
      }
      case RTFinished: {
        const body: Record<string, unknown> = { reason: msg.reason ?? '' };
        if (msg.unconfirmed) body.unconfirmed = true;
        await this.#event(wi, EvJobFinished, body);
        this.#take(wi)?.requestStop(); // the monitor emits its own job_stopped event
        this.#cfg.finished?.(wi, msg.reason ?? '');
        return;
      }
      default:
        await this.#event(wi, EvJobStopped, { error: 'unknown RT message kind: ' + msg.kind });
    }
  }

  #stopAll(): void {
    const ms = [...this.#monitors.values()];
    this.#monitors.clear();
    for (const m of ms) m.requestStop();
  }

  #take(wi: string): Monitor | null {
    const m = this.#monitors.get(wi) ?? null;
    this.#monitors.delete(wi);
    return m;
  }

  /** Go: lookup — the monitor of a work item by its canonical id (tests and the read faces). */
  lookup(wi: string): Monitor | null {
    return this.#monitors.get(wi) ?? null;
  }

  /**
   * Go: MarkClosing — turns the work item's monitor quiet for a station-initiated close: the agent's imminent exit
   * raises no recovery and writes no needs_recovery event. No monitor is a no-op.
   */
  markClosing(wi: string): void {
    this.lookup(wi)?.markClosing();
  }

  /**
   * Go: Release — stops the work item's monitor and settles once it is gone (an in-flight push drained, queued
   * ones dropped), so no monitor push runs after the caller's next step. No monitor is a no-op.
   */
  async release(wi: string): Promise<void> {
    const m = this.#take(wi);
    if (m === null) return;
    m.requestStop();
    await m.done;
  }

  /** Go: Events — the log (the station appends its own kinds through it; the watch face reads it). */
  events(): EventLog {
    return this.#log;
  }

  /** Go: Activities (view.go) — the activity of every monitored work item, by canonical id. */
  async activities(): Promise<Map<string, Activity>> {
    const out = new Map<string, Activity>();
    for (const m of [...this.#monitors.values()]) out.set(m.wi.workItem, await m.activity());
    return out;
  }

  /** Go: Progress (view.go) — the live progress of one work item's current dispatch; null = not monitored here. */
  async progress(wi: string): Promise<LiveProgress | null> {
    const m = this.lookup(wi);
    return m === null ? null : m.liveProgress();
  }

  /** Go: newMonitor — the per-WI supervisor of one adopted derivation. */
  newMonitor(at: Attach, info: WIInfo): Monitor {
    const c = this.#cfg;
    const link = c.registry !== null ? c.registry.link(info.workItem) : new Link(info.workItem);
    const mcfg: MonitorCfg = {
      pollIntervalMs: c.pollIntervalMs,
      modelErrorGraceMs: c.modelErrorGraceMs,
      driverStallMs: c.driverStallMs,
      liveLimits: c.liveLimits,
      pushRetryBackoffMs: c.pushRetryBackoffMs,
      pushBackoffMaxMs: c.pushBackoffMaxMs,
      pushBoundMs: c.pushBoundMs,
      revalidateMs: c.sessionRevalidateEveryMs,
      verify: c.sessionVerify,
      push: c.pushFunc,
      locateLive: c.locateLive,
      syncSubagents: c.syncSubagents,
      now: c.now,
    };
    const m = new Monitor(info, mcfg, this.#log, c.ob, link);
    m.attach(at);
    m.phase = 'between_steps';
    m.phaseSince = m.now();
    return m;
  }
}

/**
 * Go: New — validates the config and opens the events log. Rejects with Error("observe: the RT and OB queues and
 * the Agent resolver are required") when one is missing, or with the events directory's error.
 */
export async function newObserve(cfg: Config): Promise<Observe> {
  const log = await newEventLog(cfg.dataDir, cfg.now ?? undefined);
  if (!cfg.rt || !cfg.ob || !cfg.agent) {
    log.close();
    throw new Error('observe: the RT and OB queues and the Agent resolver are required');
  }
  return new Observe(cfg, log);
}
