// driver.ts — the step face tests' driver readings (polyforge#286 dev.29 E1). The station takes them from D2a
// (driver/state: loadWorkflowGraph, effectiveSkips, failRewindBudgetSpent) and D2d (driver/interact:
// ownerMessagesOfRound, roundAttempts); until those land implemented, the tests read the same records with these
// fixtures, each a transcription of the Go function it names (internal/polyforge/driver). The lane graph is read
// through pf-core's lane loader, as Go's LoadWorkflowGraph reads it; the test lanes declare no skips.

import { join, normalize } from 'node:path';
import { readFileSync } from 'node:fs';
import { capsule } from '@polyforge/pf-core';
import { decode } from '@polyforge/pf-core/contract';
import { load, type Lane } from '@polyforge/pf-core/workflow';
import { Workflow, type StepSpec } from '@polyforge/pf-engine/driver/state';
import type { DriverReadings } from '../../src/step/index.ts';

/** Go driver.workflowOf: a loaded lane mapped onto the execution graph. */
export function workflowOf(lane: Lane): Workflow {
  const steps: StepSpec[] = lane.steps.map((s) => ({
    id: s.id,
    gate: s.gate,
    onFail: s.onFailTarget !== '' ? { target: s.onFailTarget } : null,
    wallMinutes: Number(s.wallMinutes),
    toolMinutes: Number(s.toolMinutes),
    waivable: s.waivable,
    protectedStop: s.protectedStop,
    skippable: s.skippable,
    rewindOnly: s.rewindOnly,
    skill: s.skill,
    resources: s.resources,
    vars: s.vars,
    params: s.params,
    hub: s.hub,
    hubAttrs: s.hubAttrs,
    wrapAttrs: s.wrapAttrs,
    fastCheckProof: s.fastCheckProof,
    factsProof: s.factsProof,
  }));
  return new Workflow({ name: lane.name, steps, maxRewinds: Number(lane.maxRewinds), uncountedRewinds: lane.uncountedRewinds, lockInterval: lane.leaseInterval });
}

/** Go capsuleLaneGraph over Go driver.LoadWorkflowGraph (the defects of workflow.yaml itself only). */
export async function laneGraph(capsuleDir: string): Promise<Workflow | null> {
  let idn: capsule.Identity;
  try {
    idn = decode(capsule.Identity, readFileSync(join(capsuleDir, capsule.CapsuleJSON), 'utf8')) ?? {};
  } catch {
    return null;
  }
  if (!idn.bundle_name) return null;
  const dir = join(capsuleDir, capsule.DirWorkflows, idn.bundle_name);
  const { lane, errors } = load(dir);
  const front = normalize(join(dir, 'workflow.yaml'));
  if (errors.some((e) => e.file === '' || normalize(e.file) === front)) return null;
  if (lane === null || lane.steps.length === 0) return null;
  return workflowOf(lane);
}

/** Go stampAfter: a after b as RFC3339Nano instants (string order when either does not parse). */
function stampAfter(a: string, b: string): boolean {
  const ta = capsule.parseRFC3339Nano(a);
  const tb = capsule.parseRFC3339Nano(b);
  if (ta === null || tb === null) return a > b;
  return ta > tb;
}

/** Go closesRound: every archive cause but an infra failure and an intent retry closes a round. */
function closesRound(cause: string): boolean {
  return cause !== 'infra_failure' && cause !== 'intent_retry';
}

/** Go roundStart. */
function roundStart(st: capsule.Step | null): string {
  if (st === null) return '';
  const at = st.attempts ?? [];
  for (let i = at.length - 1; i >= 0; i--) {
    const a = at[i]!;
    if (!closesRound(a.cause ?? '')) continue;
    return a.archived_at || a.interrupted_at || '';
  }
  return '';
}

/** Go driver.OwnerMessagesOfRound (askLinesOf + ownerMessagesOf + roundStart). */
export function ownerMessagesOfRound(lines: readonly capsule.AskLine[], step: string, st: capsule.Step | null): capsule.AskLine[] {
  const since = roundStart(st);
  return lines.filter(
    (l) =>
      (l.kind === capsule.AskKindReply || l.kind === capsule.AskKindMessage) &&
      (l.step ?? '') !== '' &&
      l.step === step &&
      l.by !== capsule.AutoAnswerBy &&
      (since === '' || stampAfter(l.at ?? '', since)),
  );
}

/** Go driver.RoundAttempts. */
export function roundAttempts(st: capsule.Step | null): capsule.Attempt[] {
  if (st === null) return [];
  const at = st.attempts ?? [];
  let from = 0;
  for (let i = at.length - 1; i >= 0; i--) {
    if (closesRound(at[i]!.cause ?? '')) {
      from = i + 1;
      break;
    }
  }
  return at.slice(from);
}

/** Go driver.FailRewindBudgetSpent (uncountedrewind.go:62, handoff.go:587 RewindBudgetSpent). */
export function failRewindBudgetSpent(wf: Workflow | null, ex: capsule.Execution | null, reason: string): string {
  const rewinds = ex?.rewind_stats?.rewinds ?? [];
  if (wf !== null && wf.uncountedRewinds !== null && reason.includes(wf.uncountedRewinds.reasonContains)) {
    const n = rewinds.filter((r) => r.class === capsule.RewindUncounted).length;
    const max = Number(wf.uncountedRewinds.max);
    if (n >= max) {
      return `the lane's uncounted rewind budget is spent: ${n} of uncounted_rewinds.max ${max} rewinds of the declared class already landed`;
    }
    return '';
  }
  if (wf === null) return '';
  const n = rewinds.filter((r) => r.class === capsule.RewindCharged).length;
  if (n >= wf.maxRewinds) return `the lane's rewind budget is spent: ${n} of max_rewinds ${wf.maxRewinds} automatic rewinds already landed`;
  return '';
}

/** The readings the step face tests run on. */
export function testDriver(over: Partial<DriverReadings> = {}): DriverReadings {
  return { laneGraph, ownerMessagesOfRound, roundAttempts, failRewindBudgetSpent, ...over };
}
