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
// lands after it.

import type { AnalysisPorts, AnalysisTasks, TaskHooks } from './deps.ts';

/** One Cell's analysis face (see the file header). */
export class AnalysisFace {
  readonly ports: AnalysisPorts;

  constructor(ports: AnalysisPorts) {
    this.ports = ports;
  }

  /**
   * Go newAnalysisQueue + load: reads the previous run's <dataDir>/analysis-queue.json (missing = none; an unparsable
   * copy is set aside as .corrupt and logged, never fatal). Once, before the face serves.
   */
  load(): Promise<void> {
    throw new Error('unimplemented: AnalysisFace.load');
  }

  /** Binds the Cell's task manager (newTaskManager does it; a test may bind another). Once. */
  bindTasks(tasks: AnalysisTasks): void {
    void tasks;
    throw new Error('unimplemented: AnalysisFace.bindTasks');
  }

  /** The manager hooks this face owns: workDir (Go taskWorkDir), admit/done (Go admitTask/taskDone), onTerminal, promptFor. */
  taskHooks(): TaskHooks {
    throw new Error('unimplemented: AnalysisFace.taskHooks');
  }

  /**
   * Go dispatchAnalysis: one walk of the pending-analysis queue — the dispatch tick (E6 calls it on every tick), a
   * freed task slot and the enqueue route. Skipped while another walk runs (Go TryLock); resolves when this walk ends.
   */
  dispatch(): Promise<void> {
    throw new Error('unimplemented: AnalysisFace.dispatch');
  }

  /**
   * Go analysisRedoBlocks: whether the local auto-pull wave must leave wi alone now — a redo request waits or is
   * being prepared, or the wave's snapshot (its updated_at) predates the redo's own CAS. Synchronous: the wave calls it
   * in the same step as its drain check (Go: under drainGate).
   */
  redoBlocks(wi: string, snapshotStamp: string): boolean {
    void wi, snapshotStamp;
    throw new Error('unimplemented: AnalysisFace.redoBlocks');
  }

  /** Go d.tasksHeld.Load(): the admitted one-off tasks not yet done (the drain switch's safe-idle reads it). */
  tasksHeld(): number {
    throw new Error('unimplemented: AnalysisFace.tasksHeld');
  }

  /**
   * W72 (see the file header): from its call on no analysis spawns; then the bound manager's close(), then every
   * in-flight walk and route write; afterwards the queue refuses every write. Idempotent. E6's shutdown calls it right
   * after setting the station's latch (its steps 2 and 3).
   */
  close(): Promise<void> {
    throw new Error('unimplemented: AnalysisFace.close');
  }
}
