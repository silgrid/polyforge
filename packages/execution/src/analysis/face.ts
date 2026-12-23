// face.ts — one Cell's analysis face: the analysis rounds and the task manager's admission hooks.

import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { EngineResponse } from '@polyforge/contract/host';
import { ErrStopping, closedAnswer } from './analysis_queue.ts';
import type { AnalysisPorts, AnalysisTasks, TaskHooks } from './deps.ts';
import { AnalysisRounds, analysisRoundsJournalFile } from './rounds.ts';
import { taskWorkDir } from './tasks.ts';

/** The retired persisted queue's name under the Cell's data dir; removed at startup. */
const retiredAnalysisQueueFile = 'analysis-queue.json';

/** One Cell's analysis face (see the file header). */
export class AnalysisFace {
  readonly ports: AnalysisPorts;
  /** the Cell's analysis rounds (one per ticket across machines) */
  readonly rounds: AnalysisRounds;
  #tasks: AnalysisTasks | null = null;
  /** tickets whose hand-written decision holds their round right now */
  readonly #deciding = new Set<string>();
  /** Go d.tasksHeld */
  #held = 0;
  /** no analysis spawns any more (close() began) */
  #closing = false;
  /** a new route write may start (false once the manager closed) */
  #accepting = true;
  #closed: Promise<void> | null = null;
  readonly #inflight = new Set<Promise<unknown>>();

  constructor(ports: AnalysisPorts) {
    this.ports = ports;
    this.rounds = new AnalysisRounds(ports.roundHub, join(ports.dataDir, analysisRoundsJournalFile), {
      log: (line) => ports.log(line),
      needed: async (wi) => this.#deciding.has(wi),
      renewEveryMs: ports.roundRenewEveryMs ?? null,
    });
  }

  /**
   * Startup: removes the retired analysis queue file and starts the analysis rounds, whose first tick releases what
   * the previous run journaled. Once, before the face serves; a loaded face is closed (close() waits for that tick).
   */
  async load(): Promise<void> {
    await rm(join(this.ports.dataDir, retiredAnalysisQueueFile), { force: true });
    this.rounds.start();
  }

  /** Marks wi's round as used by a decision in flight (the renewal tick keeps it while so). */
  deciding(wi: string): void {
    this.#deciding.add(wi);
  }

  /** Ends the decision's use of wi's round. */
  decided(wi: string): void {
    this.#deciding.delete(wi);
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

  /** The manager hooks this face owns: workDir and the Host's admission reservation. */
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
      // Go taskDone: the admission returned
      done: () => {
        this.#held--;
      },
    };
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

  /** One request of a route that writes (enqueue, redo): run while the face accepts work, tracked so close() waits for it. */
  serve(path: string, run: () => Promise<EngineResponse>): Promise<EngineResponse> {
    if (!this.#accepting) return Promise.resolve(closedAnswer(path));
    return this.#track(run());
  }

  /**
   * W72: from its call on no analysis spawns; then the bound manager's close() and every in-flight route write;
   * afterwards the rounds stop. Idempotent. E6's shutdown calls it right after setting the station's latch.
   */
  close(): Promise<void> {
    this.#closed ??= (async () => {
      this.#closing = true;
      try {
        if (this.#tasks !== null) await this.#tasks.close();
      } finally {
        this.#accepting = false;
        while (this.#inflight.size > 0) await Promise.allSettled([...this.#inflight]);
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
