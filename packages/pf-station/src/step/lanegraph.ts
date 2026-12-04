// lanegraph.ts — the two capsule readings the step face shares with the watch face (polyforge#286 dev.29 E1; Go:
// internal/polyforge/daemon/watchsnap.go:436-464 capsuleLaneGraph, readExecutionFile). E3's watchsnap imports them
// from here rather than keeping a second copy.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capsule } from '@polyforge/pf-core';
import { decode } from '@polyforge/pf-core/contract';
import { effectiveSkips, loadWorkflowGraph, type Workflow } from '@polyforge/pf-engine/driver/state';

/** Go readExecutionFile: one execution.json parsed; null when absent, unreadable or torn. */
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
