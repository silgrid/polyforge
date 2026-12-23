// face.ts — one Cell's analysis face: the shutdown gate of the routes that write and the task manager's admission hooks.

import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ERROR_CODES, answerError, type EngineResponse } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import type { AnalysisPorts, AnalysisTasks, TaskHooks } from './deps.ts';
import { taskWorkDir } from './tasks.ts';

/** The files under the Cell's data dir that nothing reads any more; removed at startup. */
const retiredFiles = ['analysis-queue.json', 'analysis-leases.json'];
const shuttingDownText = 'daemon is shutting down (DAEMON-410)';

/** One Cell's analysis face (see the file header). */
export class AnalysisFace {
  readonly ports: AnalysisPorts;
  #tasks: AnalysisTasks | null = null;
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
  }

  /** Startup: removes the retired files. */
  async load(): Promise<void> {
    await Promise.all(retiredFiles.map(name => rm(join(this.ports.dataDir, name), { force: true })));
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
        if (this.stopping()) throw new PfError(ERROR_CODES.ErrDaemonGone, shuttingDownText);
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

  /** One request of a route that writes: run while the face accepts work, tracked so close() waits for it. */
  serve(run: () => Promise<EngineResponse>): Promise<EngineResponse> {
    if (!this.#accepting) return Promise.resolve(answerError(ERROR_CODES.ErrDaemonGone, shuttingDownText));
    return this.#track(run());
  }

  /**
   * W72: from its call on no analysis spawns; then the bound manager's close() and every in-flight route write.
   * Idempotent. E6's shutdown calls it right after setting the station's latch.
   */
  close(): Promise<void> {
    this.#closed ??= (async () => {
      this.#closing = true;
      try {
        if (this.#tasks !== null) await this.#tasks.close();
      } finally {
        this.#accepting = false;
        while (this.#inflight.size > 0) await Promise.allSettled([...this.#inflight]);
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
