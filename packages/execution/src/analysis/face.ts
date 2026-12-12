// face.ts — one Cell's analysis state (polyforge#286 dev.29 E7). Go: the *Daemon fields analysis_queue.go,
// analysis_redo.go and tasks.go keep — analysisQ, analysisDispatch, analysisSweptAt, analysisRedoStale,
// analysisRedoPreparing, tasksHeld — and the entry points the rest of the station calls: the dispatch tick, the
// auto-pull wave's redo check, the drain switch's held count, the manager hooks and the shutdown.
//
// Shutdown (W72, GATE-3C batch3c/report.md:22): Go checked ShuttingDown once, at the walk's entry, and spawned later
// (analysis_queue.go:395 → :477); its Spawn never refused a stopping daemon. Here no analysis spawns once the station's
// latch (AnalysisPorts.shuttingDown) is set or close() began: the walk and both routes re-check right before the
// spawn, and the manager's own close() refuses every later spawn (ErrClosed, retryable: the entry stays queued). A
// request that arrives while the station stops is persisted, never spawned — the restarted station replays it, the
// same outcome Go reached through a spawned-then-interrupted task. close() resolves after the manager's close (its
// interrupted analyses' comments and re-queues included) and every in-flight walk and route write; no queue write
// lands after it, and a request arriving after it is refused DAEMON-410.

import { join } from 'node:path';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { AnalysisQueue, ErrStopping, analysisPromptFor, analysisQueueFile, closedAnswer, continueRound, onAnalysisTaskTerminal, walkAnalysis } from './analysis_queue.ts';
import { analysisRedoBlocks, runningAnalysisTask, startRedo } from './analysis_redo.ts';
import { ModeReplan } from './prep.ts';
import type { AnalysisPorts, AnalysisTasks, TaskHooks } from './deps.ts';
import { AnalysisRounds, analysisRoundsJournalFile } from './rounds.ts';
import { taskWorkDir } from './tasks.ts';

/** One Cell's analysis face (see the file header). */
export class AnalysisFace {
  readonly ports: AnalysisPorts;
  /** Go d.analysisQ */
  readonly queue: AnalysisQueue;
  /** the Cell's analysis rounds (one per ticket across machines) */
  readonly rounds: AnalysisRounds;
  /** Go d.analysisSweptAt (ms; −∞ = never: the first blocked walk reads) */
  sweptAt = Number.NEGATIVE_INFINITY;
  /** Go d.analysisRedoStale: a redone ticket → the updated_at its redo replaced (memory only) */
  readonly redoStale = new Map<string, string>();
  /** Go d.analysisRedoPreparing: a ticket → the redo request a route is preparing (memory only) */
  readonly redoPreparingMap = new Map<string, string>();
  /** the rounds (`<wi> <request id>`) whose analysis already ended once without a report (memory only) */
  readonly emptyRetried = new Set<string>();
  #tasks: AnalysisTasks | null = null;
  /** Go d.tasksHeld */
  #held = 0;
  /** Go d.analysisDispatch: the running walk (null = none) */
  #walk: Promise<void> | null = null;
  /** no analysis spawns any more (close() began) */
  #closing = false;
  /** a new route write or walk may start (false once the manager closed) */
  #accepting = true;
  #closed: Promise<void> | null = null;
  readonly #inflight = new Set<Promise<unknown>>();

  constructor(ports: AnalysisPorts) {
    this.ports = ports;
    this.queue = new AnalysisQueue(join(ports.dataDir, analysisQueueFile), (line) => ports.log(line));
    this.rounds = new AnalysisRounds(ports.roundHub, join(ports.dataDir, analysisRoundsJournalFile), {
      log: (line) => ports.log(line),
      // a round lives while its ticket has a request queued, a redo being prepared or an analysis task running here;
      // the synchronous checks run after the one await so a re-queue made meanwhile is seen
      needed: async (wi) => {
        const running = await runningAnalysisTask(this, wi);
        return running !== '' || this.queue.has(wi) || this.redoPreparingMap.has(wi);
      },
      renewEveryMs: ports.roundRenewEveryMs ?? null,
    });
  }

  /**
   * Go newAnalysisQueue + load: reads the previous run's <dataDir>/analysis-queue.json (missing = none; an unparsable
   * copy is set aside as .corrupt and logged, never fatal), then starts the analysis rounds, whose first tick releases
   * what the previous run journaled. Once, before the face serves; a loaded face is closed (close() waits for that
   * tick), or its journal may still be written.
   */
  async load(): Promise<void> {
    await this.queue.load();
    this.rounds.start();
  }

  /** Binds the Cell's task manager (newTaskManager does it; a test may bind another). Once. */
  bindTasks(tasks: AnalysisTasks): void {
    if (this.#tasks !== null) throw new Error('analysis face: a task manager is already bound');
    this.#tasks = tasks;
  }

  /** The bound task manager (throws when none is bound: an assembly error). */
  boundTasks(): AnalysisTasks {
    if (this.#tasks === null) throw new Error('analysis face: no task manager is bound (newTaskManager binds it)');
    return this.#tasks;
  }

  /** The manager hooks this face owns: workDir (Go taskWorkDir), admit/done (Go admitTask/taskDone), onTerminal, promptFor. */
  taskHooks(): TaskHooks {
    return {
      workDir: async (project) => taskWorkDir(this, project),
      // Go admitTask: refused while the station stops (W72), the plane is closed or a rotation drains; else one
      // more held task (the drain switch's safe-idle waits for it). The check and the count are one step.
      admit: () => {
        if (this.stopping()) throw new ErrStopping();
        const disabled = this.ports.execDisabledRefusal();
        if (disabled !== null) throw disabled;
        const drain = this.ports.drainRefusal();
        if (drain !== null) throw drain;
        this.#held++;
      },
      // Go taskDone: the admission returned; a slot freed is Host-wide, so this Cell's queue is tried at once
      done: () => {
        this.#held--;
        void this.dispatch();
      },
      // Go taskTerminal: the analysis half (the decision feed's record is cut, D1)
      onTerminal: async (t) => {
        const wi = t.spec.analysis_of ?? '';
        const round = wi === '' ? '' : this.rounds.requestID(wi);
        await onAnalysisTaskTerminal(this, t);
        // the round ends with its task, unless the task was re-queued and the round carries on with the request
        if (round !== '' && !this.queue.has(wi) && (await runningAnalysisTask(this, wi)) === '') await this.rounds.release(wi, round);
      },
      promptFor: (t) => analysisPromptFor(this, t),
    };
  }

  /**
   * A run this station closed back to draft (its goal or acceptance moved): a replan round over the work item's
   * analysis. Refusals (no lane that needs one, a round held elsewhere) are logged, never thrown.
   */
  async replan(wi: string): Promise<void> {
    const res = await startRedo(this, wi, ModeReplan);
    if (res.status !== 200) this.ports.log(`daemon: replan analysis of ${wi}: ${Buffer.from(res.body).toString('utf8')}`);
  }

  /** The round's next task (a plan review or an update analysis): spawned now or queued. */
  continueRound(wi: string, project: string, mode: string, round: number): Promise<void> {
    return continueRound(this, wi, project, mode, round);
  }

  /**
   * Go dispatchAnalysis: one walk of the pending-analysis queue — the dispatch tick (E6 calls it on every tick), a
   * freed task slot and the enqueue route. Skipped while another walk runs (Go TryLock); resolves when this walk ends.
   */
  dispatch(): Promise<void> {
    if (!this.#accepting || this.#walk !== null) return Promise.resolve();
    return this.#track(this.#startWalk());
  }

  /** Go dispatchAnalysisNow: the redo route's walk — waits for a running walk instead of skipping it. */
  async dispatchNow(): Promise<void> {
    while (this.#walk !== null) await this.#walk;
    await this.#track(this.#startWalk());
  }

  #startWalk(): Promise<void> {
    const p = (async () => {
      try {
        await walkAnalysis(this);
      } catch (err) {
        this.ports.log(`daemon: analysis queue walk: ${(err as Error).message}`);
      } finally {
        this.#walk = null;
      }
    })();
    this.#walk = p;
    return p;
  }

  /**
   * Go analysisRedoBlocks: whether the local auto-pull wave must leave wi alone now — a redo request waits or is
   * being prepared, or the wave's snapshot (its updated_at) predates the redo's own CAS. Synchronous: the wave calls it
   * in the same step as its drain check (Go: under drainGate).
   */
  redoBlocks(wi: string, snapshotStamp: string): boolean {
    return analysisRedoBlocks(this, wi, snapshotStamp);
  }

  /** Go d.tasksHeld.Load(): the admitted one-off tasks not yet done (the drain switch's safe-idle reads it). */
  tasksHeld(): number {
    return this.#held;
  }

  /** Whether no analysis may spawn now: the station's latch, or close() began (W72). */
  stopping(): boolean {
    return this.#closing || this.ports.shuttingDown();
  }

  /** The clock. */
  now(): Date {
    return this.ports.now?.() ?? new Date();
  }

  /** Go beginRedoPrepare: one in-memory redo round registered before its persist and CAS. */
  beginRedoPrepare(wi: string, requestID: string): void {
    this.redoPreparingMap.set(wi, requestID);
  }

  /** Go clearRedoPrepare: drops the registration — only the named round's. */
  clearRedoPrepare(wi: string, requestID: string): void {
    if (this.redoPreparingMap.get(wi) === requestID) this.redoPreparingMap.delete(wi);
  }

  /** Go redoPreparing: whether wi's named round (requestID "" = any) is still being prepared by a route. */
  redoPreparing(wi: string, requestID: string): boolean {
    const id = this.redoPreparingMap.get(wi);
    return id !== undefined && (requestID === '' || id === requestID);
  }

  /** Go recordAnalysisRedoStamp: the ticket version the redo replaced (a snapshot still carrying it is stale). */
  recordRedoStamp(wi: string, staleStamp: string): void {
    this.redoStale.set(wi, staleStamp);
  }

  /**
   * One request of a route that writes the queue (enqueue, redo): run while the face accepts work, tracked so close()
   * waits for its write; refused DAEMON-410 once the face no longer accepts (W72).
   */
  serve(path: string, run: () => Promise<EngineResponse>): Promise<EngineResponse> {
    if (!this.#accepting) return Promise.resolve(closedAnswer(path));
    return this.#track(run());
  }

  /**
   * W72 (see the file header): from its call on no analysis spawns; then the bound manager's close(), then every
   * in-flight walk and route write; afterwards the queue refuses every write. Idempotent. E6's shutdown calls it right
   * after setting the station's latch (its steps 2 and 3).
   */
  close(): Promise<void> {
    this.#closed ??= (async () => {
      this.#closing = true;
      try {
        if (this.#tasks !== null) await this.#tasks.close();
      } finally {
        this.#accepting = false;
        while (this.#inflight.size > 0) await Promise.allSettled([...this.#inflight]);
        await this.queue.close();
        await this.rounds.stop();
      }
    })();
    return this.#closed;
  }

  #track<T>(p: Promise<T>): Promise<T> {
    this.#inflight.add(p);
    const drop = () => this.#inflight.delete(p);
    p.then(drop, drop);
    return p;
  }
}
