// lanegraph.ts — the two capsule readings the step face shares with the watch face (polyforge#286 dev.29 E1; Go:
// internal/polyforge/daemon/watchsnap.go:436-450 capsuleLaneGraph). readExecutionFile is E2's (jobs/watchsnap.ts):
// one copy, read here too.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as capsule from '../capsule/index.ts';
import { decode } from '../../../contract/index.ts';
import { effectiveSkips, loadWorkflowGraph, type Workflow } from '@polyforge/pf-engine/driver/state';
import { readExecutionFile } from '../../../pf-station/src/jobs/watchsnap.ts';

/** The capsule's execution record (null when absent or torn). */
export function readCapsuleExecution(capsuleDir: string): Promise<capsule.Execution | null> {
  return readExecutionFile(join(capsuleDir, capsule.ExecutionJSON));
}

/**
 * Go capsuleLaneGraph: the step graph of the capsule's lane snapshot (workflows/<capsule.json bundle_name>, through
 * driver.LoadWorkflowGraph: a broken definition of a step does not hide the graph) with the work item's effective
 * skip set applied as the driver applies it; null when capsule.json or workflow.yaml cannot be read or judged.
 */
export async function capsuleLaneGraph(capsuleDir: string): Promise<Workflow | null> {
  let idn: capsule.Identity;
  try {
    idn = decode(capsule.Identity, await readFile(join(capsuleDir, capsule.CapsuleJSON), 'utf8')) ?? {};
  } catch {
    return null;
  }
  if (!idn.bundle_name) return null;
  let wf: Workflow;
  try {
    wf = await loadWorkflowGraph(join(capsuleDir, capsule.DirWorkflows, idn.bundle_name));
  } catch {
    return null;
  }
  return wf.withSkipped(await effectiveSkips(capsuleDir));
}
