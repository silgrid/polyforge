// watchsnap.ts — the execution.json reader the job routes share with the watch face (polyforge#286 dev.29 E2). Go:
// internal/polyforge/daemon/watchsnap.go loadExecution (:336) and readExecutionFile (:453).

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decode, type api } from '../../../contract/index.ts';
import { Execution, ExecutionJSON } from '../../../execution/src/capsule/index.ts';
import type * as capsule from '../../../execution/src/capsule/index.ts';
import type { JobsHubContext } from './deps.ts';

/**
 * Go readExecutionFile: one execution.json parsed; null when absent, unreadable or torn. The one copy: the step
 * face (step/lanegraph.ts readCapsuleExecution) reads through it too (CDEDUP).
 */
export async function readExecutionFile(path: string): Promise<capsule.Execution | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return null;
  }
  try {
    // Go json.Unmarshal into a zero Execution: a JSON null leaves the zero value
    return decode(Execution, raw) ?? {};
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
  cell: Pick<JobsHubContext, 'rt' | 'plan'>,
  wi: string,
  item: api.WorkItem | null,
  pathName: (slug: string, id: string) => string,
): Promise<[ex: capsule.Execution | null, dir: string]> {
  const candidates: string[] = [];
  const ji = cell.rt.info(wi);
  if (ji !== null && ji.capsuleDir !== '') candidates.push(ji.capsuleDir);
  const plan = cell.plan();
  if (candidates.length === 0 && item !== null && plan !== null) {
    let ws: string | null = null;
    try {
      ws = plan.workspaceFor(item.project);
    } catch {
      ws = null;
    }
    if (ws !== null) candidates.push(join(ws, 'capsules', pathName(item.slug, wi)));
  }
  for (const dir of candidates) {
    const ex = await readExecutionFile(join(dir, ExecutionJSON));
    if (ex !== null) return [ex, dir];
  }
  return [null, ''];
}
