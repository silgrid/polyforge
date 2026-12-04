// watchsnap.ts — the execution.json reader the job routes share with the watch face (polyforge#286 dev.29 E2). Go:
// internal/polyforge/daemon/watchsnap.go loadExecution (:336) and readExecutionFile (:453).

import type { api } from '@polyforge/pf-core/contract';
import type { capsule } from '@polyforge/pf-core';
import type { JobsCell } from './deps.ts';

/** Go readExecutionFile: one execution.json parsed; null when absent or torn. */
export async function readExecutionFile(path: string): Promise<capsule.Execution | null> {
  void path;
  throw new Error('unimplemented: readExecutionFile');
}

/**
 * Go loadExecution: wi's execution.json, from its job's capsule or, for a work item the Cell no longer holds, from
 * capsules/<path name> under the project's mapped workspace (item null = no record to fall back on); answers the
 * capsule dir it read it from too ("" with a null execution).
 */
export async function loadExecution(
  cell: JobsCell,
  wi: string,
  item: api.WorkItem | null,
  pathName: (slug: string, id: string) => string,
): Promise<[ex: capsule.Execution | null, dir: string]> {
  void cell, wi, item, pathName;
  throw new Error('unimplemented: loadExecution');
}
