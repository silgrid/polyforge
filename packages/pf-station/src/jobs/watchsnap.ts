// watchsnap.ts — the execution.json reader the job routes share with the watch face (polyforge#286 dev.29 E2). Go:
// internal/polyforge/daemon/watchsnap.go loadExecution (:336) and readExecutionFile (:453).

import { readFile } from 'node:fs/promises';
import { capsule } from '@polyforge/pf-core';
import { decode, type api } from '@polyforge/pf-core/contract';
import type { JobsCell } from './deps.ts';

/**
 * Go readExecutionFile: one execution.json parsed; null when absent, unreadable or torn. The one copy: the step
 * face (step/lanegraph.ts readCapsuleExecution) reads through it too (CDEDUP, from E1's implementation).
 */
export async function readExecutionFile(path: string): Promise<capsule.Execution | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return null;
  }
  try {
    return decode(capsule.Execution, raw) ?? {};
  } catch {
    return null;
  }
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
