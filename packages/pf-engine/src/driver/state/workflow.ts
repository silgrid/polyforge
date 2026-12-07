// workflow.ts — Go: internal/polyforge/driver/workflow.go (polyforge#286 dev.29 D2a). The driver's view of a
// lane: loadWorkflow reads it through the one lane loader (pf-core workflow, the strict parse every reader of a
// lane shares) and maps the loaded lane onto the execution graph the driver and its spawn adapter run. Also
// StepSpec.toolWindow (supervision.go:762), which reads only the spec.

import { readFile } from 'node:fs/promises';
import { join, normalize } from 'node:path';
import type { StepAccess } from '@polyforge/harness/access';
import { capsule, workflow } from '@polyforge/pf-core';
import { decode, go } from '@polyforge/pf-core/contract';
import { rewindArchive } from './driver.ts';

/** OnFail is the gate FAIL policy: the rewind target the gate's FAIL verdict rewinds to (workflow.go:172). */
export interface OnFail {
  target: string;
}

/**
 * StepSpec is one workflow step (workflow.go:43): identity and order, gate policy and the artifact surface the
 * spawn adapter assembles prompts from. Filled by the loader or a test: an absent field is Go's zero value.
 */
export interface StepSpec {
  id: string;
  gate?: boolean;
  onFail?: OnFail | null;
  /** budget.wall_minutes, T's base */
  wallMinutes?: number;
  /** budget.tool_minutes (0 = the station's global window) */
  toolMinutes?: number;
  waivable?: boolean;
  protectedStop?: boolean;
  /** the lane's wrap step: the work item wraps up from its dispatch on */
  wrap?: boolean;
  skippable?: boolean;
  /** set by withSkipped: skippable and named by the work item's skip set */
  skipped?: boolean;
  rewindOnly?: boolean;
  /** runs only when the gate right before it hands off fixup */
  fixupOnly?: boolean;
  skill?: string;
  resources?: workflow.Resources | null;
  vars?: ReadonlyMap<string, workflow.GoStr> | null;
  params?: ReadonlyMap<string, string> | null;
  hub?: string[] | null;
  hubAttrs?: string[] | null;
  wrapAttrs?: string[] | null;
  fastCheckProof?: workflow.FastCheckProof | null;
  factsProof?: workflow.FastCheckProof | null;
  /** the step's own record check (one result, no {repo}): needed before done, fixup and fail */
  recordProof?: workflow.FastCheckProof | null;
  /**
   * The step's access (polyforge#286 dev.31): the lane's `access`, defaults.access layered in by the loader (pf-core
   * workflow composeAccess; its StepAccess is harness's, held assignable both ways); undefined = no layer declares a
   * key (today's tool surface). The spawn adapter compiles it at every dispatch.
   */
  access?: StepAccess;
}

/** The fields of a Workflow (its constructor's argument; absent = Go's zero value). */
export interface WorkflowInit {
  name?: string;
  steps?: StepSpec[];
  maxRewinds?: number;
  uncountedRewinds?: workflow.UncountedRewinds | null;
  lockInterval?: workflow.LeaseInterval | null;
  ownerAsks?: boolean;
}

/**
 * Workflow is the execution graph (workflow.go:22): the step order IS the declaration order, plus the lane's
 * rewind budget. Go's nil *Workflow is `null` at the call site (`wf?.hubAllowed(id) ?? null`).
 */
export class Workflow {
  /** the lane's name (its directory's) */
  name: string;
  steps: StepSpec[];
  /** `max_rewinds`: ONE total budget across every gate→target edge (0 is valid: every FAIL parks the work item) */
  maxRewinds: number;
  /** `uncounted_rewinds`: the lane-declared class charged to no budget (null = none) */
  uncountedRewinds: workflow.UncountedRewinds | null;
  /** `landing_lock`: the lane's landing interval (null = none) */
  lockInterval: workflow.LeaseInterval | null;
  /** `owner_asks`: a step of the lane may ask the owner at run time */
  ownerAsks: boolean;

  constructor(init: WorkflowInit = {}) {
    this.name = init.name ?? '';
    this.steps = init.steps ?? [];
    this.maxRewinds = init.maxRewinds ?? 0;
    this.uncountedRewinds = init.uncountedRewinds ?? null;
    this.lockInterval = init.lockInterval ?? null;
    this.ownerAsks = init.ownerAsks ?? false;
  }

  /**
   * Go: HubAllowed — the `pf step hub` verbs step id may call: its hub.verbs, wrap-attrs when it declares
   * wrap_attrs, attrs when its hub.attrs names a key (null for none or an unknown step).
   */
  hubAllowed(id: string): string[] | null {
    const s = this.step(id);
    if (s === null) return null;
    const out = [...(s.hub ?? [])];
    if ((s.wrapAttrs?.length ?? 0) > 0 && !out.includes('wrap-attrs')) out.push('wrap-attrs');
    if ((s.hubAttrs?.length ?? 0) > 0) out.push('attrs');
    return out.length === 0 ? null : out;
  }

  /** Go: HubAttrs — the attrs keys step id may write (null for none or an unknown step). */
  hubAttrs(id: string): string[] | null {
    return this.step(id)?.hubAttrs ?? null;
  }

  /** Go: WrapAttrs — the wrap attrs step id's round must register before it hands off done. */
  wrapAttrs(id: string): string[] | null {
    return this.step(id)?.wrapAttrs ?? null;
  }

  /** Whether step id is the lane's wrap step. */
  isWrap(id: string): boolean {
    return this.step(id)?.wrap === true;
  }

  /** Go: ProtectedStop — whether step id declares `protected_stop: true` (polyforge#239). */
  protectedStop(id: string): boolean {
    return this.step(id)?.protectedStop === true;
  }

  /** Go: Waivable — a gate declaring `waivable: true` (contract 2). */
  waivable(id: string): boolean {
    const s = this.step(id);
    return s !== null && s.gate === true && s.waivable === true;
  }

  /** Go: IsGate. */
  isGate(id: string): boolean {
    return this.step(id)?.gate === true;
  }

  /** Go: indexOf — the step's index, null when absent (Go's ok=false). */
  indexOf(stepID: string): number | null {
    for (let i = 0; i < this.steps.length; i++) if (this.steps[i]!.id === stepID) return i;
    return null;
  }

  /** Go: step — the step spec for id (null when absent); the live element, not a copy. */
  step(id: string): StepSpec | null {
    const i = this.indexOf(id);
    return i === null ? null : this.steps[i]!;
  }

  /**
   * Go: lastAgentStep — id is the workflow's last step not skipped, the lane's wrap step aside: the step that owes
   * the delivery a waiver cannot skip (and, in a lane without a wrap step, the work item's wrap summary).
   */
  lastAgentStep(id: string): boolean {
    for (let i = this.steps.length - 1; i >= 0; i--) {
      if (this.steps[i]!.skipped !== true && this.steps[i]!.wrap !== true) return this.steps[i]!.id === id;
    }
    return false;
  }

  /** Go: skipped — whether the driver skips step id. */
  skipped(id: string): boolean {
    return this.step(id)?.skipped === true;
  }

  /** The fixup_only step right after step id (null = none): the step a fixup of gate id runs. */
  fixupFollower(id: string): StepSpec | null {
    const i = this.steps.findIndex((s) => s.id === id);
    const next = i >= 0 ? this.steps[i + 1] : undefined;
    return next !== undefined && next.fixupOnly === true ? next : null;
  }

  /** Go: rewindOnly — whether the lane declares step id rewind_only. */
  rewindOnly(id: string): boolean {
    return this.step(id)?.rewindOnly === true;
  }

  /**
   * Go: WithSkipped — the workflow with the steps of ids that it declares skippable marked skipped. The wrap
   * attrs of the skipped steps at the lane's tail move to the last running step. This is never changed: a copy is
   * answered when a step is marked, else this.
   */
  withSkipped(ids: readonly string[] | null): Workflow {
    if (ids === null || ids.length === 0) return this;
    const listed = new Set(ids);
    let out: Workflow | null = null;
    for (let i = 0; i < this.steps.length; i++) {
      const s = this.steps[i]!;
      if (s.skippable !== true || s.skipped === true || !listed.has(s.id)) continue;
      out ??= new Workflow({
        name: this.name,
        steps: this.steps.map((x) => ({ ...x })),
        maxRewinds: this.maxRewinds,
        uncountedRewinds: this.uncountedRewinds,
        lockInterval: this.lockInterval,
        ownerAsks: this.ownerAsks,
      });
      out.steps[i]!.skipped = true;
    }
    if (out === null) return this;
    // the lane's wrap step runs after the delivery whatever is skipped: the tail is the steps before it
    let end = out.steps.length;
    if (end > 0 && out.steps[end - 1]!.wrap === true) end--;
    let last = end - 1;
    while (last >= 0 && out.steps[last]!.skipped === true) last--;
    if (last < 0) return out;
    const lastSpec = out.steps[last]!;
    const moved = [...(lastSpec.wrapAttrs ?? [])];
    const has = new Set(moved);
    for (const s of out.steps.slice(last + 1, end)) {
      for (const name of s.wrapAttrs ?? []) {
        if (!has.has(name)) {
          has.add(name);
          moved.push(name);
        }
      }
    }
    if (moved.length > (lastSpec.wrapAttrs?.length ?? 0)) lastSpec.wrapAttrs = moved;
    return out;
  }

  /**
   * Go: FutureDispatchable (polyforge#270) — whether step can be dispatched again from the execution record's
   * current position: a later step that still runs counts; a step that already ran counts only when a still
   * reachable gate can rewind to it, rewind-only steps count where a rewind covers them, and a step the
   * effective skip set switches off never counts. The rewind budget is not consulted.
   */
  futureDispatchable(step: string, exec: capsule.Execution | null, skips: readonly string[] | null): boolean {
    const steps = this.steps;
    if (steps.length === 0) return false;
    const target = this.indexOf(step);
    if (target === null) return false;
    const listed = new Set(skips ?? []);
    const skipped = steps.map((s) => s.skippable === true && listed.has(s.id));
    const recordOf = (id: string): capsule.Step | null => {
      const all = exec?.steps;
      if (!all || !Object.hasOwn(all, id)) return null;
      return all[id] ?? null;
    };
    const statusOf = (id: string): string => recordOf(id)?.status ?? '';
    const activated = (i: number): boolean => {
      const st = recordOf(steps[i]!.id);
      if (st === null) return false;
      return (st.attempts ?? []).some((a) => rewindArchive(a.cause));
    };
    let current = 0;
    while (current < steps.length) {
      const st = statusOf(steps[current]!.id);
      if (st !== capsule.StepDone && st !== capsule.StepSkipped) break;
      current++;
    }
    if (current >= steps.length) return false;
    const reachable: boolean[] = steps.map(() => false);
    const mark = (from: number, to: number, rewound: boolean): void => {
      for (let i = from; i < to; i++) {
        if (skipped[i]) continue;
        if (steps[i]!.rewindOnly === true && !rewound && !activated(i)) continue;
        reachable[i] = true;
      }
    };
    mark(current, steps.length, false);
    for (;;) {
      const before = reachable.filter(Boolean).length;
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i]!;
        if (!reachable[i] || s.gate !== true || !s.onFail) continue;
        const t = this.indexOf(s.onFail.target);
        if (t === null) continue;
        mark(t, i, true);
      }
      if (reachable.filter(Boolean).length === before) break;
    }
    return reachable[target]!;
  }
}

/** Go: (*StepSpec).toolWindow (supervision.go:762) — the declared tool window in ms (0 = none). */
export function toolWindowMs(s: StepSpec | null): number {
  if (s === null || (s.toolMinutes ?? 0) <= 0) return 0;
  return s.toolMinutes! * 60_000;
}

/**
 * Go: ReadSkippedSteps — the work item's skipped-step set the station fixed in the capsule at the first claim
 * (capsule SkippedStepsJSON); a capsule without one (or with an unreadable one) skips nothing (null).
 */
export async function readSkippedSteps(capsuleDir: string): Promise<string[] | null> {
  let raw: string;
  try {
    raw = await readFile(join(capsuleDir, capsule.SkippedStepsJSON), 'utf8');
  } catch {
    return null;
  }
  try {
    return decode(go.slice(go.string), raw);
  } catch {
    return null;
  }
}

/**
 * Go: EffectiveSkips — the skip set the driver honors before every step (polyforge#25): the claim-fixed set UNION
 * the steps whose overlay sets the skip switch. A torn overlay record contributes nothing.
 */
export async function effectiveSkips(capsuleDir: string): Promise<string[] | null> {
  let set = await readSkippedSteps(capsuleDir);
  let ov: capsule.StepOverrides;
  try {
    ov = await capsule.readStepOverrides(capsuleDir);
  } catch {
    return set;
  }
  for (const id of capsule.overlaySkips(ov)) {
    if (!(set ?? []).includes(id)) set = [...(set ?? []), id];
  }
  return set;
}

/**
 * Go: LoadWorkflow — the lane at bundleDir through the one lane loader; a lane with any contract defect rejects
 * with every defect (workflow.LoadError). (The pf-core loader reads synchronously; the signature is async so an
 * async loader can replace it without touching callers.)
 */
export async function loadWorkflow(bundleDir: string): Promise<Workflow> {
  return workflowOf(workflow.loadStrict(bundleDir));
}

/**
 * Go: LoadWorkflowGraph — a lane's step graph even when a step definition, a skill or a fragment it renders is
 * defective; it fails only when workflow.yaml itself carries a defect (or cannot be read).
 */
export async function loadWorkflowGraph(bundleDir: string): Promise<Workflow> {
  const { lane, errors } = workflow.load(bundleDir);
  const front = normalize(join(bundleDir, workflow.WorkflowFile));
  const own = errors.filter((e) => e.file === '' || normalize(e.file) === front);
  const err = workflow.asLoadError(bundleDir, own);
  if (err !== null) throw err;
  if (lane === null || lane.steps.length === 0) throw new Error(`driver: lane ${bundleDir} has no step graph`);
  return workflowOf(lane);
}

/** Go: workflowOf — a loaded lane mapped onto the execution graph. */
export function workflowOf(lane: workflow.Lane): Workflow {
  return new Workflow({
    name: lane.name,
    maxRewinds: Number(lane.maxRewinds),
    uncountedRewinds: lane.uncountedRewinds,
    lockInterval: lane.leaseInterval,
    ownerAsks: lane.ownerAsks,
    steps: lane.steps.map((s): StepSpec => {
      const step: StepSpec = {
        id: s.id,
        gate: s.gate,
        wallMinutes: Number(s.wallMinutes),
        toolMinutes: Number(s.toolMinutes),
        waivable: s.waivable,
        protectedStop: s.protectedStop,
        wrap: s.wrap,
        skippable: s.skippable,
        rewindOnly: s.rewindOnly,
        fixupOnly: s.fixupOnly,
        skill: s.skill,
        resources: s.resources,
        vars: s.vars,
        params: s.params,
        hub: s.hub,
        hubAttrs: s.hubAttrs,
        wrapAttrs: s.wrapAttrs,
        fastCheckProof: s.fastCheckProof,
        factsProof: s.factsProof,
        recordProof: s.recordProof,
      };
      if (s.onFailTarget !== '') step.onFail = { target: s.onFailTarget };
      // the composed access (the step's own keys over defaults.access; polyforge#286 dev.31): compiled at dispatch
      if (s.access !== undefined) step.access = s.access;
      return step;
    }),
  });
}
