import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ERROR_CODES, answerError, type EngineResponse } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import type { AnalysisPorts, AnalysisTasks, TaskHooks } from './deps.ts';
import { taskWorkDir } from './tasks.ts';

/** The files under the Cell's data dir that nothing reads any more; removed at startup. */
const retiredFiles = ['analysis-queue.json', 'analysis-leases.json'];
const shuttingDownText = 'daemon is shutting down (DAEMON-410)';

export class CellTaskFace {
  readonly ports: AnalysisPorts;
  #tasks: AnalysisTasks | null = null;
  #held = 0;
  /** close() began: no analysis spawns any more */
  #closing = false;
  /** false once the manager closed: no new route write may start */
  #accepting = true;
  #closed: Promise<void> | null = null;
  readonly #inflight = new Set<Promise<unknown>>();

  constructor(ports: AnalysisPorts) {
    this.ports = ports;
  }

  async load(): Promise<void> {
    await Promise.all(retiredFiles.map(name => rm(join(this.ports.dataDir, name), { force: true })));
  }

  /** Once; newTaskManager does it. */
  bindTasks(tasks: AnalysisTasks): void {
    if (this.#tasks !== null) throw new Error('analysis face: a task manager is already bound');
    this.#tasks = tasks;
  }

  boundTasks(): AnalysisTasks {
    if (this.#tasks === null) throw new Error('analysis face: no task manager is bound (newTaskManager binds it)');
    return this.#tasks;
  }

  taskHooks(): TaskHooks {
    return {
      workDir: async (project) => taskWorkDir(this, project),
      // Refused while the station stops, the plane is closed or a rotation drains. The check and the count are one step:
      // the drain switch waits until no admitted task is left.
      admit: () => {
        if (this.stopping()) throw new PfError(ERROR_CODES.ErrDaemonGone, shuttingDownText);
        const disabled = this.ports.execDisabledRefusal();
        if (disabled !== null) throw disabled;
        const drain = this.ports.drainRefusal();
        if (drain !== null) throw drain;
        this.#held++;
      },
      done: () => {
        this.#held--;
      },
    };
  }

  /** The admitted one-off tasks not yet done. */
  tasksHeld(): number {
    return this.#held;
  }

  /** The station's latch is set, or close() began. */
  stopping(): boolean {
    return this.#closing || this.ports.shuttingDown();
  }

  now(): Date {
    return this.ports.now?.() ?? new Date();
  }

  /** Runs a route's write while the face accepts work, tracked so close() waits for it. */
  serve(run: () => Promise<EngineResponse>): Promise<EngineResponse> {
    if (!this.#accepting) return Promise.resolve(answerError(ERROR_CODES.ErrDaemonGone, shuttingDownText));
    return this.#track(run());
  }

  /** From its call on no analysis spawns; then it waits for the bound manager and every write in flight. Idempotent. */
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
