// monitor.ts — Go: internal/polyforge/observe/monitor.go (polyforge#286 dev.29 D3d): the per-WI SUPERVISOR.
// ONE monitor supervises ONE work item; its only execution shape is a select loop whose cases run one at a time
// and never wait on a long operation: a push or a session verify runs as its own task and reports back through
// the loop.
//
// Input sources the loop takes in turn:
//   - the driver's FACTS (supervise Link.facts: step_started, step_waiting_human/answered, step_ended,
//     exec_committed, step_retry_wait) — an unbounded in-process queue, never dropped;
//   - the confirmed driver-exit signal (Handle.exit) → recovery;
//   - RT messages (RTRecovered rides rtQ; RTFinished is requestStop);
//   - results of the push / verify tasks;
//   - the tick (judging, push retry backoff, M4).
//
// JUDGING: per dispatch the supervisor holds the harness Tracker the translator folds the step process's records
// into and applies the supervise rules each tick; the first rule that fires becomes ONE step_dead verdict on the
// link, after which the supervisor stays silent for that spawn until step_ended. Between steps (and not waiting on
// a human) it also times the DRIVER: a driver_stalled verdict plus a recovery request.
//
// QUIET: after WINeedsRecovery is sent (driver exit / stall) the monitor neither judges nor raises recovery until
// RTRecovered adopts a new derivation; after a station-initiated close (markClosing) it stays so. Pushes go on.
// A superseded session stops the monitor (session.ts).
//
// Clocks: judging reads the link's clock (Go m.now() = Link.Clock); the push retry delay and the revalidation
// cadence read the wall clock cfg.now (Go time.Now). Both are injectable.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as capsule from '@polyforge/pf-core/capsule';
import { gotext } from '@polyforge/pf-core/config';
import { decode, go, GoTyped, type protocol } from '@polyforge/pf-core/contract';
import * as harness from '@polyforge/pf-core/harness';
import { durationString } from '@polyforge/pf-core/aihub';
import {
  isCredentialRefused,
  isLocalGitlink,
  pushFailureFacts,
  RefusedBlob,
  type commitPush,
  type Opts,
  type PushTimings,
} from '../gitops/index.ts';
import type { observe } from '../seams/index.ts';
import { copyReadonly } from '../sessionjsonl/index.ts';
import {
  CauseEndedWithoutResult,
  fillDefaults,
  judge as judgeSnapshot,
  Queue,
  WakeUp,
  type Defaults,
  type Link,
  type StepEnded,
  type StepRetryWait,
  type StepStarted,
  type Tracker,
} from '../supervise/index.ts';
import { ContextSource } from './contextusage.ts';
import {
  EvAgentRecovered,
  EvJobStarted,
  EvJobStopped,
  EvNeedsRecovery,
  EvPublished,
  EvPushBackpressure,
  EvPushFailed,
  EvPushPoisonedLocal,
  EvSessionSuperseded,
  EvSessionVerifyFailed,
  EvSupervisorPaused,
  EvTranscriptMissing,
  type EventLog,
} from './events.ts';
import { sessionFingerprint, verifyCallBound, verifyErrorBackoff, type VerifyResult } from './session.ts';
import { zeroActivity, zeroLiveProgress, type Activity, type LiveProgress } from './view.ts';

/**
 * Go: PushFunc — the injectable capsule commit+push operation (production binds gitops.commitPush). The signal
 * bounds the call (PushBound); the result's err set = the attempt failed.
 */
export type PushFunc = typeof commitPush;

/** Go: Handle — the driver face a monitor watches (K0 seam observe.Handle). */
export type Handle = observe.Handle;

/**
 * Go: Config.LocateLive — resolves the live harness transcript of a derivation (capsuleDir + spawn moment + the
 * dispatch's step harness and harness-native session id → absolute .jsonl path; "" = not found). spawnAt absent =
 * Go's zero time.
 */
export type LocateLive = (capsuleDir: string, spawnAt: Date | undefined, harness: string, session: string) => Promise<string>;

/** Go: WIInfo — the per-WI static facts a monitor needs; supplied by the runtime alongside RTStarted. */
export interface WIInfo {
  workItem: string;
  capsuleDir: string;
  git: Opts;
}

/** Go: Attach — one adopted derivation: its lifecycle message and the agent handle the monitor watches. */
export interface Attach {
  msg: protocol.RTMsg;
  handle: Handle;
}

// The common/protocol names the supervisor speaks (protocol.go:61-88; not generated into pf-core's contract).
/** protocol.RTStarted / RTRecovered / RTFinished: the Runtime→Observe lifecycle kinds. */
export const RTStarted = 'wi_started';
export const RTRecovered = 'wi_recovered';
export const RTFinished = 'wi_finished';
/** protocol.OBNeedsRecovery / OBSuperseded: the Observe→Runtime kinds. */
export const OBNeedsRecovery = 'wi_needs_recovery';
export const OBSuperseded = 'wi_superseded';
/** protocol.RecoverDeath / RecoverDriverStalled: the recovery causes WINeedsRecovery carries. */
export const RecoverDeath = 'agent_death';
export const RecoverDriverStalled = 'driver_stalled';

/** Go: DefaultDriverStall — N's documented default, ms. */
export const DefaultDriverStall = 10 * 60_000;

/** Go: monitorCfg — the tunables (defaults in observe.ts fill). Durations are ms. */
export interface MonitorCfg {
  pollIntervalMs: number;
  /** rule 1's grace after an error-ended turn */
  modelErrorGraceMs: number;
  /** N: the driver between steps (not waiting on a human) for longer than this is stalled; <= 0 disables */
  driverStallMs: number;
  /** answers the CURRENT supervision defaults at every tick (a live reload's T and N) */
  liveLimits: (() => Defaults) | null;
  /** the first retry delay after a failed push; doubles per failure up to pushBackoffMaxMs */
  pushRetryBackoffMs: number;
  pushBackoffMaxMs: number;
  pushBoundMs: number;
  /** the M4 session-verify cadence (<= 0 = disabled) */
  revalidateMs: number;
  /** the M4 aihub seam (null = revalidation disabled) */
  verify: observe.SessionVerifier | null;
  push: PushFunc;
  /** resolves the live harness transcript on demand (F3); null = the transcript sync is disabled */
  locateLive: LocateLive | null;
  /** copies the capsule's subagent transcripts into it beside the main one; null = not synced */
  syncSubagents: ((capsuleDir: string) => Promise<void>) | null;
  /** the wall clock (Go time.Now): the push retry delay and the revalidation cadence */
  now: () => Date;
}

/** driver phases the supervisor tracks. */
export const phaseBetween = 'between_steps';
export const phaseInStep = 'in_step';
export const phaseWaiting = 'waiting_human';
/** a station-run verification waits in the heavy-run admission queue: no process, no stall clock */
export const phaseQueued = 'verify_queued';

/**
 * Go: observationGapFactor — a tick arriving later than this many poll intervals after the previous one means the
 * SUPERVISOR was stopped (a host or station freeze), not the dispatch.
 */
export const observationGapFactor = 10;

/** Go: waitTotal — a step's folded wait-call count and summed seconds (counted and surfaced, never judged). */
export interface WaitTotal {
  calls: number;
  secs: number;
}

/** Go: dispatchState — the supervisor's per-dispatch state (created on step_started, dropped on step_ended). */
export interface DispatchState {
  spawnN: number;
  step: string;
  startedAt: Date | undefined;
  /** the dispatch's `<harness>:<model>[:<effort>]` ("" = the harness default model) */
  candidate: string;
  tracker: Tracker;
  verdicted: boolean;
  /** the dispatch asked the owner and waits with its process resident: no rule judges it */
  awaiting: boolean;
  awaitingSince: Date | undefined;
  /** the step's wait-call total over the earlier dispatches this monitor watched (fixed at creation) */
  waitsBefore: WaitTotal;
  /** reads the dispatch's step-session context usage (fixed at creation) */
  ctx: ContextSource;
}

/** Go: pushResult. */
export interface PushResult {
  version: number;
  sha: string;
  pushed: boolean;
  timings: PushTimings;
  err: Error | null;
}

/** Go: transcriptSnapshot — the transcript-sync inputs a push task receives by value. */
export interface TranscriptSnapshot {
  dst: string;
  src: string;
  spawnAt: Date | undefined;
  harness: string;
  session: string;
}

type Ev = { kind: 'rt' } | { kind: 'facts' } | { kind: 'tick' } | { kind: 'exit'; gen: number } | { kind: 'push'; res: PushResult } | { kind: 'verify'; res: VerifyResult };

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** Go: Duration.Round(time.Second).String() of a span in ms (halfway rounds away from zero). */
function roundSecondString(ms: number): string {
  const s = Math.floor((ms + 500) / 1000);
  return durationString(BigInt(s) * 1_000_000_000n);
}

/** Go: Monitor — supervises one work item. Built by the Observe hub (newMonitor) or a test. */
export class Monitor {
  readonly wi: WIInfo;
  readonly cfg: MonitorCfg;
  readonly log: EventLog;
  readonly ob: Queue<protocol.OBMsg>;
  readonly link: Link;
  /** RTRecovered attachments (Observe routes them here) */
  readonly rtQ: Queue<Attach>;
  /** settles once run has returned (Observe.release waits on it) */
  readonly done: Promise<void>;
  #resolveDone!: () => void;

  /** the derivation counter of the CURRENTLY ADOPTED derivation (from RTMsg.spawn_n at adoption) */
  spawnN = 0;
  /** the v1.5 session secret carried in-process on RTStarted/RTRecovered (M4 input); never in an event or a log */
  sessionID = '';

  // the loop
  #stopped = false;
  readonly #stopCtl = new AbortController();
  readonly #mail: Ev[] = [];
  readonly #wake = new WakeUp();
  #pending = new Set<'rt' | 'facts' | 'tick'>();
  #ticker: ReturnType<typeof setInterval> | null = null;
  /** the exit watch's generation: a settle of an older handle's exit (or one already handled) is ignored */
  #exitGen = 0;

  // supervision state (loop only; the read faces read the published act)
  cur: DispatchState | null = null;
  phase = phaseBetween;
  phaseSince: Date | undefined;
  /** the driver stall was raised for the current gap */
  stalled = false;
  /** each ended dispatch's wait calls folded into its step's total */
  stepWaits = new Map<string, WaitTotal>();
  /** the instant of the last tick (the monitor's own heartbeat) */
  lastTick: Date | undefined;

  // execution.json state, refreshed on driver facts
  /** latest Version seen that has no confirmed push */
  dirtyVersion = 0;
  pushedVersion = 0;

  /** the single in-flight push (Go's gate + pushDone) */
  #pushInFlight: Promise<PushResult> | null = null;

  // push retry backoff
  failedPushes = 0;
  failedVersion = 0;
  backoffMs = 0;
  /** wall-clock ms; 0 = Go's zero time (no delay) */
  retryAt = 0;
  backpressured = false;

  // live-transcript sync state (F3)
  trDst = '';
  trSrc = '';
  trSpawnAt: Date | undefined;
  trHarness = '';
  trSession = '';
  transcriptWarned = false;

  /** a recovery was requested: no judging, no recovery request, no revalidation until RTRecovered */
  quiet = false;
  /** the same for good: a station-initiated close is under way */
  closing = false;
  /** the published activity copy of the current dispatch (null outside a dispatch) */
  act: DispatchState | null = null;

  // revalidation bookkeeping (M4); wall-clock ms, undefined = Go's zero time
  lastVerifyAt: number | undefined;
  verifyInFlight = false;
  #verifyTask: Promise<VerifyResult> | null = null;

  constructor(wi: WIInfo, cfg: MonitorCfg, log: EventLog, ob: Queue<protocol.OBMsg>, link: Link) {
    this.wi = wi;
    this.cfg = cfg;
    this.log = log;
    this.ob = ob;
    this.link = link;
    this.rtQ = new Queue<Attach>();
    this.done = new Promise<void>((resolve) => {
      this.#resolveDone = resolve;
    });
  }

  execPath(): string {
    return join(this.wi.capsuleDir, capsule.ExecutionJSON);
  }

  /** Go: now — the link's clock (judging time). */
  now(): Date {
    return this.link.clock();
  }

  /** Appends one event of this work item; a failure is a degradation only (Go `_ = m.log.Append`). */
  async #event(kind: string, body: Record<string, unknown>): Promise<void> {
    await this.log.append(this.wi.workItem, kind, body).catch(() => {});
  }

  // -------------------------------------------------------------------------
  // main loop

  /**
   * Go: announceStart — appends job_started. The attaching side awaits it before launching run(), so no event
   * another writer appends after the attach can precede it in the log.
   */
  async announceStart(): Promise<void> {
    await this.#event(EvJobStarted, { spawn_n: this.spawnN });
  }

  /** Go: run — the loop; settles (done too) once stopped and job_stopped is written. */
  async run(): Promise<void> {
    try {
      // the seed read: a restarted supervisor learns the capsule's state before any fact arrives
      await this.refreshExec(0);
      this.#startSources();
      for (;;) {
        const ev = await this.#next();
        if (ev === null) {
          await this.awaitPushInFlight();
          return;
        }
        switch (ev.kind) {
          case 'rt':
            for (let at = this.rtQ.pop(); at !== undefined; at = this.rtQ.pop()) await this.onRecovered(at);
            break;
          case 'exit':
            if (ev.gen === this.#exitGen) await this.onExit();
            break;
          case 'facts':
            await this.drainFacts();
            break;
          case 'tick':
            await this.onTick();
            break;
          case 'push':
            await this.onPushResult(ev.res);
            break;
          case 'verify':
            await this.onVerifyResult(ev.res);
            break;
        }
      }
    } finally {
      this.#stopSources();
      await this.#event(EvJobStopped, { spawn_n: this.currentSpawn() });
      this.#resolveDone();
    }
  }

  /** The next event, or null once stopped (a stop is taken before anything still queued). */
  async #next(): Promise<Ev | null> {
    for (;;) {
      if (this.#stopped) return null;
      const ev = this.#mail.shift();
      if (ev !== undefined) {
        if (ev.kind === 'rt' || ev.kind === 'facts' || ev.kind === 'tick') this.#pending.delete(ev.kind);
        return ev;
      }
      await this.#wake.wait();
    }
  }

  /** Queues one event for the loop; rt/facts/tick coalesce (Go: a wake-up channel, a ticker's one-slot buffer). */
  #post(ev: Ev): void {
    if (this.#stopped) return;
    if (ev.kind === 'rt' || ev.kind === 'facts' || ev.kind === 'tick') {
      if (this.#pending.has(ev.kind)) return;
      this.#pending.add(ev.kind);
    }
    this.#mail.push(ev);
    this.#wake.notify();
  }

  #startSources(): void {
    const signal = this.#stopCtl.signal;
    const pump = async (q: { notified(signal?: AbortSignal): Promise<boolean> }, kind: 'rt' | 'facts'): Promise<void> => {
      while (!this.#stopped) {
        if (!(await q.notified(signal))) return;
        this.#post({ kind });
      }
    };
    void pump(this.rtQ, 'rt');
    void pump(this.link.facts, 'facts');
    if (!this.#stopped && this.cfg.pollIntervalMs > 0) {
      this.#ticker = setInterval(() => this.#post({ kind: 'tick' }), this.cfg.pollIntervalMs);
      this.#ticker.unref();
    }
  }

  #stopSources(): void {
    if (this.#ticker !== null) clearInterval(this.#ticker);
    this.#ticker = null;
    this.#stopCtl.abort();
  }

  /** Watches h's exit (Go: m.exitCh = h.Exit()); an older handle's exit is ignored from here on. */
  #watchExit(h: Handle): void {
    const gen = ++this.#exitGen;
    const fire = (): void => this.#post({ kind: 'exit', gen });
    h.exit().then(fire, fire);
  }

  /**
   * Go: awaitPushInFlight — holds the monitor's exit until a still-running commit+push task finished (bounded by
   * its own PushBound): "the monitor is gone" means no writer of the WI's git repositories is left behind it.
   */
  async awaitPushInFlight(): Promise<void> {
    const p = this.#pushInFlight;
    if (p === null) return;
    const bound = (this.cfg.pushBoundMs > 0 ? this.cfg.pushBoundMs : 60_000) + 5_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([p.then(() => {}), new Promise<void>((resolve) => (timer = setTimeout(resolve, bound)))]);
    clearTimeout(timer);
  }

  /** Go: requestStop — asks the loop to exit (idempotent). */
  requestStop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#ticker !== null) clearInterval(this.#ticker);
    this.#ticker = null;
    this.#stopCtl.abort();
    this.#wake.notify();
  }

  /** The loop was told to stop. */
  get stopping(): boolean {
    return this.#stopped;
  }

  /** Go: onTick — the heartbeat: judge the dispatch (or the driver), retry a push whose delay elapsed, M4. */
  async onTick(): Promise<void> {
    await this.drainFacts(); // belt and braces: a wake-up can coalesce
    await this.observeGap();
    await this.judge();
    this.schedulePush();
    this.checkRevalidate();
  }

  /**
   * Go: observeGap — removes the supervisor's own observation gap from everything it judges. A tick far later than
   * the declared cadence means the monitor (and usually the host) was stopped: every instant stamped at or before
   * the pause is moved forward, one supervisor_paused event per gap names its length.
   */
  async observeGap(): Promise<void> {
    const now = this.now();
    const last = this.lastTick;
    this.lastTick = now;
    if (last === undefined) {
      this.cur?.tracker.observeTick(undefined, 0);
      return;
    }
    const poll = this.cfg.pollIntervalMs;
    const gap = now.getTime() - last.getTime();
    if (gap <= observationGapFactor * poll) {
      this.cur?.tracker.observeTick(undefined, 0);
      return;
    }
    const shift = gap - poll;
    const cutoff = new Date(last.getTime() + poll);
    this.cur?.tracker.observeTick(cutoff, shift);
    if (this.phaseSince !== undefined && this.phaseSince.getTime() <= cutoff.getTime()) {
      this.phaseSince = new Date(this.phaseSince.getTime() + shift);
    } else if (this.phaseSince === undefined || this.phaseSince.getTime() < now.getTime()) {
      // the clock started inside the unobserved span (a declared retry wait that ran out during the pause): N starts now
      this.phaseSince = now;
    }
    await this.#event(EvSupervisorPaused, { paused_ms: gap, poll_interval_ms: poll, spawn_n: this.currentSpawn() });
  }

  /** Go: isQuiet. */
  isQuiet(): boolean {
    return this.quiet || this.closing;
  }

  // -------------------------------------------------------------------------
  // facts in

  /**
   * Go: drainFacts — consumes every queued driver fact, in order. A monitor told to stop consumes nothing more:
   * the link is the work item's, and its facts may already be the next derivation's.
   */
  async drainFacts(): Promise<void> {
    if (this.#stopped) return;
    const facts = this.link.facts.drain();
    if (facts.length === 0) return;
    for (const f of facts) {
      switch (f.kind) {
        case 'step_started':
          this.onStepStarted(f);
          break;
        case 'step_ended':
          this.onStepEnded(f);
          break;
        case 'step_waiting_human':
          this.setPhase(phaseWaiting);
          await this.refreshExec(0);
          break;
        case 'step_owner_wait':
          if (this.cur !== null && this.cur.spawnN === f.spawnN) this.ownerWait(f.waiting);
          break;
        case 'step_queued':
          this.setPhase(phaseQueued);
          await this.refreshExec(0);
          break;
        case 'exec_committed':
          await this.refreshExec(f.version);
          break;
        case 'step_retry_wait':
          this.onRetryWait(f);
          break;
      }
    }
    this.schedulePush(); // event-triggered: do not wait for the next tick
  }

  setPhase(p: string): void {
    this.phase = p;
    this.phaseSince = this.now();
    this.stalled = false;
  }

  /** Go: onStepStarted — creates the per-dispatch state (a still-open older one is dropped). */
  onStepStarted(f: StepStarted): void {
    if (this.cur !== null && this.cur.spawnN < f.spawnN) {
      this.foldWaits(this.cur);
      this.link.release(this.cur.spawnN);
    }
    this.link.release(f.spawnN - 1); // fence every older ordinal
    const tr = this.link.tracker(f.spawnN);
    tr.begin(f);
    const harnessName = f.harness === '' ? harness.Pi : f.harness; // Go harness.Of
    const d: DispatchState = {
      spawnN: f.spawnN,
      step: f.step,
      startedAt: f.startedAt,
      candidate: f.model ? harness.candidateString({ harness: harnessName, model: f.model, effort: f.effort ?? '' }) : '',
      tracker: tr,
      verdicted: false,
      awaiting: false,
      awaitingSince: undefined,
      waitsBefore: this.stepWaits.get(f.step) ?? { calls: 0, secs: 0 },
      ctx: new ContextSource(this.wi.capsuleDir, f, this.cfg.locateLive),
    };
    if (d.startedAt === undefined) d.startedAt = this.now();
    this.cur = d;
    this.setPhase(phaseInStep);
    // F3: the transcript sync sources from the latest step_started
    this.trDst = f.transcriptPath ?? '';
    this.trSpawnAt = f.startedAt;
    this.trHarness = f.harness;
    this.trSession = f.harnessSession ?? '';
    // a claude dispatch's native session lives outside the capsule even when resumed: it is always copied
    this.trSrc = f.resumed && f.harness !== 'claude' ? (f.transcriptPath ?? '') : '';
    this.transcriptWarned = false;
    this.act = d;
  }

  /** Go: onStepEnded — drops the dispatch's state; the supervisor is silent for that spawn from here on. */
  onStepEnded(f: StepEnded): void {
    this.link.release(f.spawnN);
    if (this.cur !== null && this.cur.spawnN <= f.spawnN) {
      this.foldWaits(this.cur);
      this.cur = null;
      this.act = null;
    }
    this.setPhase(phaseBetween);
  }

  /** Go: foldWaits — adds an ending dispatch's wait calls to its step's total. */
  foldWaits(d: DispatchState): void {
    const snap = d.tracker.snapshot(this.now());
    if (snap.waitCalls === 0) return;
    const w = this.stepWaits.get(d.step) ?? { calls: 0, secs: 0 };
    this.stepWaits.set(d.step, { calls: w.calls + snap.waitCalls, secs: w.secs + snap.waitSeconds });
  }

  /**
   * Go: onRetryWait — moves the between-steps stall clock to the end of a backoff the driver declared. A
   * declaration that ends earlier than the clock already starts (or arrives outside the between-steps phase)
   * changes nothing.
   */
  onRetryWait(f: StepRetryWait): void {
    if (this.phase !== phaseBetween || f.until === undefined) return;
    if (this.phaseSince !== undefined && f.until.getTime() <= this.phaseSince.getTime()) return;
    this.phaseSince = f.until;
    this.stalled = false;
  }

  /** Go: refreshExec — the event-triggered read of the authoritative file: the Version to publish. */
  async refreshExec(version: number): Promise<void> {
    if (version > this.dirtyVersion) this.dirtyVersion = version;
    let text: string;
    try {
      text = await readFile(this.execPath(), 'utf8');
    } catch {
      return;
    }
    let ex: capsule.Execution;
    try {
      ex = decode(capsule.Execution, text);
    } catch {
      return; // torn/partial write: the next fact retries
    }
    const v = Number(ex.version ?? 0);
    if (v > this.dirtyVersion) this.dirtyVersion = v;
  }

  /**
   * Go: ownerWait — moves the current dispatch in or out of the awaiting-owner state. Leaving declares the whole
   * wait an observation gap of the dispatch's tracker anchored at the wait's START (a stamp the resumed turn wrote
   * after the wait began stays where it is).
   */
  ownerWait(waiting: boolean): void {
    const d = this.cur!;
    if (waiting && !d.awaiting) {
      d.awaiting = true;
      d.awaitingSince = this.now();
    } else if (!waiting && d.awaiting) {
      const gap = this.now().getTime() - (d.awaitingSince?.getTime() ?? 0);
      if (gap > 0) d.tracker.observeTick(d.awaitingSince, gap);
      d.awaiting = false;
      d.awaitingSince = undefined;
    }
  }

  /** Go: openAsk — the capsule's asks.jsonl holds an open ask of the dispatch (read only before a rule-1b verdict). */
  async openAsk(d: DispatchState): Promise<boolean> {
    if (this.wi.capsuleDir === '') return false;
    let lines: capsule.AskLine[];
    try {
      lines = await capsule.readAsks(this.wi.capsuleDir);
    } catch {
      return false;
    }
    return capsule.openAsk(lines, d.step, d.spawnN) !== null;
  }

  // -------------------------------------------------------------------------
  // judging

  /** Go: judge — applies the rules to the current dispatch (one verdict, then silence) or times the driver. */
  async judge(): Promise<void> {
    if (this.isQuiet()) return;
    const now = this.now();
    const live = this.cfg.liveLimits !== null ? this.cfg.liveLimits() : null;
    if (this.cur !== null) {
      const d = this.cur;
      if (d.verdicted || d.awaiting) return; // nothing is judged while the owner is asked
      const snap = d.tracker.snapshot(now);
      if (live !== null) {
        // a live step_timeout reaches an in-flight dispatch: T = max(the live global, the step's own floor)
        const global = fillDefaults({ stepTimeoutMs: live.stepTimeoutMs }).stepTimeoutMs;
        // polyforge#51: the slow-model bounds are global, so the live values replace the announced ones whole
        const slow = fillDefaults({ slowModelMedianLatencyMs: live.slowModelMedianLatencyMs, slowModelP90LatencyMs: live.slowModelP90LatencyMs });
        snap.thresholds = {
          ...snap.thresholds,
          stepTimeoutMs: Math.max(global, snap.thresholds.stepTimeoutFloorMs ?? 0),
          slowModelMedianLatencyMs: slow.slowModelMedianLatencyMs,
          slowModelP90LatencyMs: slow.slowModelP90LatencyMs,
        };
      }
      const v = judgeSnapshot(snap, now, this.cfg.modelErrorGraceMs);
      if (v === null) return;
      if (v.cause === CauseEndedWithoutResult && (await this.openAsk(d))) {
        // the turn-end re-check (workflow contract v2 §2.2): a turn that ended with an OPEN ask is the step
        // waiting for the owner, never rule 1b
        this.ownerWait(true);
        return;
      }
      d.verdicted = true;
      this.link.verdict(v); // the driver records it: step_dead + step_failed
      return;
    }
    let stall = this.cfg.driverStallMs;
    if (live !== null) {
      // 0 = unset: the documented default; a negative value disables
      stall = live.driverStallMs !== undefined && live.driverStallMs !== 0 ? live.driverStallMs : DefaultDriverStall;
    }
    if (this.phase === phaseBetween && !this.stalled && stall > 0) {
      const gap = this.phaseSince === undefined ? Number.MAX_SAFE_INTEGER : now.getTime() - this.phaseSince.getTime();
      if (gap >= stall) {
        this.stalled = true;
        this.link.verdict({ kind: 'driver_stalled', durationMs: gap, phase: phaseBetween });
        // a driver that cannot consume its verdict is the point: the recovery engine kills its tree and relaunches it
        await this.needRecovery(RecoverDriverStalled, `driver stalled between steps for ${roundSecondString(gap)}`);
      }
    }
  }

  /** Go: activity — the ops-status face: when the current dispatch began and when its harness last did real work. */
  async activity(): Promise<Activity> {
    const d = this.act;
    if (d === null) return zeroActivity();
    const snap = d.tracker.snapshot(this.now());
    return {
      step: d.step,
      spawnN: d.spawnN,
      stepStartedAt: d.startedAt,
      lastWorkAt: snap.lastWork,
      inDispatch: true,
      candidate: d.candidate,
      waitCalls: d.waitsBefore.calls + snap.waitCalls,
      waitSeconds: d.waitsBefore.secs + snap.waitSeconds,
      context: await d.ctx.read(snap.contextWindows),
    };
  }

  /** Go: liveProgress — the watch face's per-dispatch reading. */
  async liveProgress(): Promise<LiveProgress> {
    const d = this.act;
    if (d === null) return zeroLiveProgress();
    const now = this.now();
    const snap = d.tracker.snapshot(now);
    const p: LiveProgress = {
      inDispatch: true,
      step: d.step,
      command: '',
      commandAgeSec: 0,
      recentFiles: snap.recentFiles,
      toolCalls: snap.toolCalls,
      waitCalls: d.waitsBefore.calls + snap.waitCalls,
      waitSeconds: d.waitsBefore.secs + snap.waitSeconds,
      context: await d.ctx.read(snap.contextWindows),
    };
    const n = snap.tools.length;
    if (n > 0) {
      const tool = snap.tools[n - 1]!; // oldest first: the last is the newest
      p.command = tool.summary;
      p.commandAgeSec = Math.trunc((now.getTime() - tool.since.getTime()) / 1000);
    }
    return p;
  }

  // -------------------------------------------------------------------------
  // detection: driver death

  /**
   * Go: onExit — the CONFIRMED driver-exit signal. An expected exit (a station-initiated close, or a recovery
   * already requested) is silent. A driver that exits over a settled workflow_status (completed, failed_gate,
   * blocked) finished: the request still goes to the runtime's close door, but no needs_recovery is recorded.
   */
  async onExit(): Promise<void> {
    this.#exitGen++; // fires once per handle
    await this.drainFacts(); // the driver's final commit-boundary facts may still be queued
    await this.signalRecovery(RecoverDeath, 'agent process exited', !(await this.workflowSettled()));
  }

  /** Go: workflowSettled — execution.json carries a workflow_status the driver stops on (unreadable/torn: no). */
  async workflowSettled(): Promise<boolean> {
    let ex: capsule.Execution;
    try {
      ex = decode(capsule.Execution, await readFile(this.execPath(), 'utf8'));
    } catch {
      return false;
    }
    switch (ex.workflow_status) {
      case capsule.WorkflowStatusCompleted:
      case capsule.WorkflowStatusFailedGate:
      case capsule.WorkflowStatusBlocked:
        return true;
    }
    return false;
  }

  /** Go: needRecovery — sends the derivation's one WINeedsRecovery and turns the monitor quiet until RTRecovered. */
  async needRecovery(reason: string, detail: string): Promise<void> {
    await this.signalRecovery(reason, detail, true);
  }

  /** Go: signalRecovery — record=false sends the request without the needs_recovery event. */
  async signalRecovery(reason: string, detail: string, record: boolean): Promise<void> {
    if (this.quiet || this.closing) return;
    this.quiet = true;
    if (record) await this.#event(EvNeedsRecovery, { reason, detail, spawn_n: this.currentSpawn() });
    this.sendOB({ kind: OBNeedsRecovery, spawn_n: this.currentSpawn(), work_item: this.wi.workItem, reason, detail });
  }

  /** Go: sendOB — the queue is unbounded: the monitor never blocks and a recovery request is never dropped. */
  sendOB(msg: protocol.OBMsg): void {
    this.ob.push(msg);
  }

  // -------------------------------------------------------------------------
  // recovery lifecycle

  /**
   * Go: attach — binds the first handle of a monitor's life (onRecovered does the same for successors).
   */
  attach(at: Attach): void {
    this.#watchExit(at.handle);
    this.spawnN = at.msg.spawn_n;
    this.sessionID = at.msg.session_id ?? '';
  }

  /**
   * Go: onRecovered — adopts the new handle the runtime derived (RTRecovered): leaves RECOVERING and drops every
   * per-dispatch state; the relaunched driver announces its own dispatches.
   */
  async onRecovered(at: Attach): Promise<void> {
    if (!at.handle || at.msg.spawn_n <= 0) return; // malformed attachment: never adopted
    this.#watchExit(at.handle);
    if (this.cur !== null) {
      this.foldWaits(this.cur); // the dropped dispatch's wait calls stay in its step's total
      this.link.release(this.cur.spawnN);
    }
    this.cur = null;
    this.act = null;
    this.setPhase(phaseBetween);
    // nothing is synced until the successor's first step_started names its transcript
    this.trDst = '';
    this.trSrc = '';
    this.trSpawnAt = undefined;
    this.trHarness = '';
    this.trSession = '';
    this.transcriptWarned = false;
    this.quiet = false;
    this.spawnN = at.msg.spawn_n;
    this.sessionID = at.msg.session_id ?? '';
    await this.#event(EvAgentRecovered, { spawn_n: at.msg.spawn_n });
  }

  // -------------------------------------------------------------------------
  // async commit/push

  /** Go: transcriptSnapshot — the current derivation's transcript-sync inputs, by value. */
  transcriptSnapshot(): TranscriptSnapshot {
    return { dst: this.trDst, src: this.trSrc, spawnAt: this.trSpawnAt, harness: this.trHarness, session: this.trSession };
  }

  /** Go: claimTranscriptWarning — true exactly once per derivation. */
  claimTranscriptWarning(): boolean {
    if (this.transcriptWarned) return false;
    this.transcriptWarned = true;
    return true;
  }

  /**
   * Go: syncTranscript — the F3 commit-boundary transcript sync: copies the current derivation's live harness
   * transcript onto the capsule's declared session path (read-only w.r.t. the source), so it rides the commit the
   * push task is about to make. A missing source is the advisory transcript_missing (once per attempt), never an
   * error.
   */
  async syncTranscript(s: TranscriptSnapshot): Promise<void> {
    if (s.dst === '') return; // no declared session path: nothing to sync onto
    let src = s.src;
    if (src === '' && this.cfg.locateLive !== null) {
      src = await this.cfg.locateLive(this.wi.capsuleDir, s.spawnAt, s.harness, s.session).catch(() => '');
    }
    if (src === '') {
      if (this.claimTranscriptWarning()) {
        await this.#event(EvTranscriptMissing, {
          detail: 'live harness transcript not found at the commit boundary; committing without it',
          spawn_n: this.currentSpawn(),
        });
      }
      return;
    }
    if (src === s.dst) return; // a resumed derivation already writes into the capsule
    try {
      await copyReadonly(src, s.dst);
    } catch (err) {
      if (this.claimTranscriptWarning()) {
        await this.#event(EvTranscriptMissing, { detail: `transcript sync failed: ${toError(err).message}`, spawn_n: this.currentSpawn() });
      }
    }
  }

  /**
   * Go: schedulePush — starts one async commit+push task when a newer execution Version exists, no push is in
   * flight and — for the Version that just failed — the retry delay has elapsed.
   */
  schedulePush(): void {
    if (this.dirtyVersion <= this.pushedVersion) return;
    const newer = this.dirtyVersion > this.failedVersion;
    if (!newer && this.cfg.now().getTime() < this.retryAt) return;
    if (this.#pushInFlight !== null) return; // one already in flight; the next tick retries
    const version = this.dirtyVersion;
    const tr = this.transcriptSnapshot(); // captured before the task starts
    const task = (async (): Promise<PushResult> => {
      // the transcript sync rides the commit pipeline (F3): the copy precedes the push in this task
      await this.syncTranscript(tr);
      if (this.cfg.syncSubagents !== null) await this.cfg.syncSubagents(this.wi.capsuleDir).catch(() => {});
      const signal = AbortSignal.timeout(this.cfg.pushBoundMs > 0 ? this.cfg.pushBoundMs : 60_000);
      try {
        const r = await this.cfg.push(signal, this.wi.git, `observe: execution v${version}`);
        return { version, sha: r.sha, pushed: r.pushed, timings: r.timings, err: r.err };
      } catch (err) {
        return { version, sha: '', pushed: false, timings: { commitMs: 0, pushMs: 0 }, err: toError(err) };
      }
    })();
    this.#pushInFlight = task;
    void task.then((res) => this.#post({ kind: 'push', res }));
  }

  /**
   * The running push task, null when none (Go: len(m.gate) == 1). A test that drives the ticks itself (no loop)
   * settles it with `m.onPushResult(await m.pushTask)`.
   */
  get pushTask(): Promise<PushResult> | null {
    return this.#pushInFlight;
  }

  /** Go: onPushResult — settles one push: published, or the exponential retry with its degradation event. */
  async onPushResult(res: PushResult): Promise<void> {
    this.#pushInFlight = null; // release the single-in-flight slot
    // an honest result is either (pushed, null) or an error; (null, not pushed) is classified retry-worthy
    if (res.err === null && !res.pushed) res.err = new Error(`push reported success without pushing (sha=${gotext.goQuote(res.sha)})`);
    if (res.err === null) {
      if (res.version > this.pushedVersion) this.pushedVersion = res.version;
      this.failedPushes = 0;
      this.backoffMs = 0;
      this.retryAt = 0;
      this.backpressured = false;
      await this.#event(EvPublished, {
        version: res.version,
        local_commit: res.sha,
        pushed: res.pushed,
        commit_ms: res.timings.commitMs,
        push_ms: res.timings.pushMs,
      });
      return;
    }
    const err = res.err;
    this.failedPushes++;
    this.failedVersion = res.version;
    this.backoffMs = Math.min(Math.max(2 * this.backoffMs, this.cfg.pushRetryBackoffMs), this.cfg.pushBackoffMaxMs);
    this.retryAt = this.cfg.now().getTime() + this.backoffMs;
    if (isLocalGitlink(err)) {
      // V8: the LOCAL gitlink precheck refused to create the commit — its own kind, retried like any failure
      await this.#event(EvPushPoisonedLocal, {
        version: res.version,
        error: err.message,
        detail:
          'local gitlink precheck refused to create the commit (GIT-412 LOCAL_GITLINK_DETECTED); ' +
          'not an occurred boundary-sync failure — excluded from push_failed and the M8 read-through by design',
      });
    } else {
      const body: Record<string, unknown> = { version: res.version, error: err.message };
      // a size refusal also names the unpushed range and the refused paths as fields
      for (const [k, v] of Object.entries(pushFailureFacts(err) ?? {})) {
        // []gitops.RefusedBlob keeps its struct field order (Go encodes the typed slice, not a map)
        body[k] = k === 'oversize' && Array.isArray(v) ? new GoTyped(go.slice(RefusedBlob), v) : v;
      }
      await this.#event(EvPushFailed, body);
    }
    if (this.backoffMs >= this.cfg.pushBackoffMaxMs && !this.backpressured) {
      // §九 degradation: never kills the agent — local commits keep accumulating, the next success ends it
      this.backpressured = true;
      await this.#event(EvPushBackpressure, {
        failed_pushes: this.failedPushes,
        error: err.message,
        note: 'push retries reached their longest delay; agent continues, commits accumulate locally',
      });
    }
    if (isCredentialRefused(err)) {
      // the git face refused the session credential: revalidate at the next tick, not the next interval
      this.lastVerifyAt = undefined;
    }
  }

  // -------------------------------------------------------------------------
  // M4 session revalidation (Go session.go)

  /**
   * Go: checkRevalidate — the M4 tick rider: at most one verify in flight, never while quiet, only when the
   * attachment carried a session id and the config bound a verifier. The call runs as its own task.
   */
  checkRevalidate(): void {
    if (this.cfg.verify === null || this.cfg.revalidateMs <= 0 || this.verifyInFlight) return;
    if (this.sessionID === '') return; // the attachment carries no session: nothing to verify
    if (this.isQuiet()) return;
    const now = this.cfg.now().getTime();
    if (this.lastVerifyAt !== undefined && now - this.lastVerifyAt < this.cfg.revalidateMs) return;
    this.verifyInFlight = true;
    this.lastVerifyAt = now;
    const verify = this.cfg.verify;
    const wi = this.wi.workItem;
    const sid = this.sessionID;
    const task = (async (): Promise<VerifyResult> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const bound = new Promise<VerifyResult>((resolve) => {
        timer = setTimeout(() => resolve({ matches: false, currentFingerprint: '', err: new Error('session verify timed out') }), verifyCallBound);
        timer.unref();
      });
      const call = verify.sessionVerify(wi, sid).then(
        (v): VerifyResult => ({ matches: v.matches, currentFingerprint: v.current_fingerprint ?? '', err: null }),
        (err): VerifyResult => ({ matches: false, currentFingerprint: '', err: toError(err) }),
      );
      try {
        return await Promise.race([call, bound]);
      } finally {
        clearTimeout(timer);
      }
    })();
    this.#verifyTask = task;
    void task.then((res) => this.#post({ kind: 'verify', res }));
  }

  /** The running verify task, null when none (a tick-driven test settles it with onVerifyResult). */
  get verifyTask(): Promise<VerifyResult> | null {
    return this.#verifyTask;
  }

  /** Go: onVerifyResult — settles one revalidation attempt. */
  async onVerifyResult(res: VerifyResult): Promise<void> {
    this.verifyInFlight = false;
    this.#verifyTask = null;
    if (res.err !== null) {
      // transport-class failure: log and retry after the bounded backoff — never act on a network error
      const backoff = Math.min(verifyErrorBackoff, this.cfg.revalidateMs);
      this.lastVerifyAt = this.cfg.now().getTime() + backoff - this.cfg.revalidateMs;
      await this.#event(EvSessionVerifyFailed, {
        error: res.err.message,
        detail: 'session revalidation could not reach aihub; no action taken (transport error); retrying',
        spawn_n: this.currentSpawn(), // the audit handle; the session SECRET never reaches an event body
      });
      return;
    }
    if (res.matches) return; // still the holder
    // superseded: hand the kill+quarantine+release to the runtime and stop (no hub transition)
    await this.#event(EvSessionSuperseded, {
      current_fingerprint: res.currentFingerprint,
      detail:
        'session revalidation learned this session no longer holds the work item (force-ended or claimed elsewhere); ' +
        'local supervision stopped, runtime notified (no hub transition — superseded is not terminal)',
      spawn_n: this.currentSpawn(),
    });
    this.sendOB({
      kind: OBSuperseded,
      spawn_n: this.currentSpawn(),
      work_item: this.wi.workItem,
      reason: 'session_superseded',
      detail: 'periodic session-verify answered matches=false; the current holder fingerprint is ' + res.currentFingerprint,
      // NEW-1: the SUPERSEDED session's public fingerprint, so the runtime never kills a successor job with it
      session_fp: this.sessionFingerprint(),
    });
    this.requestStop();
  }

  /** Go: sessionFingerprint — the PUBLIC handle of this monitor's session secret ("" without one). */
  sessionFingerprint(): string {
    return this.sessionID === '' ? '' : sessionFingerprint(this.sessionID);
  }

  // -------------------------------------------------------------------------
  // state read face

  /** Go: currentSpawn — the derivation counter the monitor has ADOPTED. */
  currentSpawn(): number {
    return this.spawnN;
  }

  /** Go: markClosing — quiet for good for a station-initiated close. */
  markClosing(): void {
    this.closing = true;
  }
}
