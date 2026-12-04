// driver.ts — Go: internal/polyforge/driver/driver.go, the part the execution.json state machine owns
// (polyforge#286 dev.29 D2a; interface.md §2): the clock and stamp, the loop wake-up, the rewind-ledger
// predicates, the routed output and gate verdict, and execution.json's load and skeleton. New, Run, the plan
// pass and the dispatch are D2c's (driver/loop).

import { readFile } from 'node:fs/promises';
import { capsule, config } from '@polyforge/pf-core';
import { decode, go, type GoRawJSON } from '@polyforge/pf-core/contract';
import type { driver } from '../../seams/index.ts';
import { hasStep, setStep, type DriverCore } from './core.ts';
import { CauseGateFailRewind, CauseSupersededByRewind, StatusRunning, type GateVerdict } from './transition.ts';
import type { StepResult } from './result.ts';
import type { Workflow } from './workflow.ts';

/** Go: (*Driver).now — cfg.now, else the real clock. */
export function now(d: DriverCore): Date {
  return d.cfg.now ? d.cfg.now() : new Date();
}

/** Go: (*Driver).stamp — now as time.RFC3339Nano in UTC. */
export function stamp(d: DriverCore): string {
  return capsule.formatRFC3339NanoUTC(BigInt(now(d).getTime()) * 1_000_000n);
}

/** Go: wakeLoopLocked — nudges a parked Run loop; coalescing by design. */
export function wakeLoopLocked(d: DriverCore): void {
  d.wake.notify();
}

/**
 * Go: rewindTargetCause — an attempt is a rewind archive's target record (the step a gate FAIL reset), as opposed
 * to the collateral superseded_by_rewind records or an infra_failure.
 */
export function rewindTargetCause(cause: string | undefined): boolean {
  return cause === CauseGateFailRewind;
}

/** Go: rewindArchive — the attempt cause is a rewind archive (the target/superseded rollback records). */
export function rewindArchive(cause: string | undefined): boolean {
  return cause === CauseGateFailRewind || cause === CauseSupersededByRewind;
}

/**
 * Go: rewindActivated — the step's own attempts carry a rewind archive: a rewind has covered the step, so a
 * rewind_only step has its first round behind it and runs.
 */
export function rewindActivated(st: capsule.Step | null): boolean {
  if (st === null) return false;
  return (st.attempts ?? []).some((a) => rewindArchive(a.cause));
}

/**
 * Go: parseOutput — a routed result's output (StepResult.output) as a JSON object; an absent payload (and JSON
 * null) is an empty object. Throws when the payload is not a JSON object.
 */
export function parseOutput(raw: GoRawJSON | null): Record<string, unknown> {
  if (raw === null || raw.text.length === 0) return {};
  let out: Record<string, unknown> | null;
  try {
    out = decode(go.map(go.any), raw.text) as Record<string, unknown> | null;
  } catch (e) {
    throw new Error('output is not a JSON object: ' + (e as Error).message, { cause: e });
  }
  return out ?? {};
}

/**
 * Go: verdictFor — the gate FAIL policy the transition applies: the workflow's on_fail rewind target (absent = no
 * rewind edge, the workflow fails on the gate) and whether the fail cites the owner.
 */
export function verdictFor(d: DriverCore, stepID: string, res: StepResult): GateVerdict {
  const h = handoffView(res.handoff);
  const v: GateVerdict = { gateStepID: stepID, targetStep: '', perOwner: h !== null && (h.per_owner ?? '') !== '', failReason: '' };
  const spec = d.workflow.step(stepID);
  if (spec?.onFail) v.targetStep = spec.onFail.target;
  return v;
}

/**
 * The stepcall.Handoff fields the state machine reads. The seam's StepcallHandoff is K0's placeholder until D3a's
 * F9 merges (its Handoff keeps the JSON names: reason, per_owner); then this view becomes that import.
 */
export interface HandoffView {
  reason?: string;
  per_owner?: string;
}

/** The hand-off as the fields the state machine reads (null = none). */
export function handoffView(h: driver.StepcallHandoff | null | undefined): HandoffView | null {
  return (h ?? null) as HandoffView | null;
}

/** Go: capsuleIDFor. */
export function capsuleIDFor(wi: string): string {
  return 'cap_' + wi;
}

/** Go: skeletonExecution — a fresh execution: identity, running, every workflow step pending. */
export function skeletonExecution(wi: driver.WIInfo, wf: Workflow): capsule.Execution {
  const exec: capsule.Execution = {
    capsule_id: capsuleIDFor(wi.id ?? ''),
    work_item_id: wi.id ?? '',
    workflow_status: StatusRunning,
    steps: {},
  };
  for (const spec of wf.steps) setStep(exec, spec.id, { status: capsule.StepPending });
  return exec;
}

/**
 * Go: loadExecution — reads execution.json; a missing file yields a fresh skeleton (existed = false: the init
 * transition persists it). A torn file rejects (never guess execution state). Recorded steps outside the workflow
 * are refused (the bundle digest pins the graph); missing step records are ensured pending.
 */
export async function loadExecution(path: string, wi: driver.WIInfo, wf: Workflow): Promise<[exec: capsule.Execution, existed: boolean]> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [skeletonExecution(wi, wf), false];
    throw e;
  }
  let exec: capsule.Execution;
  try {
    exec = decode(capsule.Execution, raw);
  } catch (e) {
    throw new Error('driver: execution.json unparsable: ' + (e as Error).message, { cause: e });
  }
  exec.steps ??= {};
  const removed: string[] = [];
  for (const id of Object.keys(exec.steps)) {
    if (wf.indexOf(id) === null) removed.push(config.gotext.goQuote(id));
  }
  if (removed.length > 0) {
    removed.sort(config.gotext.compareGo);
    throw new Error(
      `driver: execution.json records step(s) ${removed.join(', ')} that workflow bundle ${config.gotext.goQuote(wi.bundleName ?? '')} no longer has — the bundle changed under this in-flight work item (a step was removed or renamed); it cannot continue on the current bundle: cancel it and re-file`,
    );
  }
  for (const spec of wf.steps) {
    if (!hasStep(exec, spec.id)) setStep(exec, spec.id, { status: capsule.StepPending });
  }
  return [exec, true];
}

/**
 * Go: effectiveCandidates — the step's candidate list of the current dispatch (each `<harness>:<model>`): the
 * list Config.compose answered for it; null without a bound composition.
 */
export function effectiveCandidates(d: DriverCore, stepID: string): string[] | null {
  return d.cands?.get(stepID) ?? null;
}
