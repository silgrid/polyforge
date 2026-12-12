// helpers.ts — the driver-state tests' fixtures (polyforge#286 dev.29 D2a): the Go tests' testEnv (a DriverCore over
// a temp capsule with a programmatic workflow, a counting event log and a 1 s clock), the vector scenarios' decoding,
// and the New the station's D2c builds (here only its loads: skips, execution.json, the spawn seed).

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import * as workflow from '@polyforge/pf-core/workflow';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { go, marshal } from '../../../contract/index.ts';
import type { driver } from '../../src/seams/index.ts';
import {
  effectiveSkips,
  loadExecution,
  newDriverCore,
  stepOf,
  transition,
  Workflow,
  type DriverCore,
  type StepResult,
  type StepSpec,
  type TransitionRequest,
} from '../../src/driver/state/index.ts';

// ---------------------------------------------------------------------------
// The vector file's shapes (internal/polyforge/driver/d2a_vectors_test.go).

export interface VecStep {
  id: string;
  gate?: boolean;
  on_fail?: string;
  wall_minutes?: number;
  tool_minutes?: number;
  waivable?: boolean;
  skippable?: boolean;
  rewind_only?: boolean;
  wrap_attrs?: string[];
}

export interface VecWorkflow {
  max_rewinds?: number;
  uncounted?: { reason_contains: string; max: number };
  lock_interval?: { enter: string; exit: string };
  steps: VecStep[];
}

export interface VecFailure {
  cause?: string;
  detail?: string;
  exit_code?: number;
  classified_by?: string;
  error_text?: string;
  wall_ms?: number;
  backoff_ms?: number;
  tree_hash?: string;
}

export interface VecReq {
  kind: string;
  step?: string;
  model?: string;
  effort?: string;
  candidate?: string;
  status?: string;
  reason?: string;
  params?: Record<string, string>;
  wall_ms?: number;
  book_wall?: boolean;
  tree_hash?: string;
  lease_reentry?: string;
  spawn_n: number;
  start_heads?: Record<string, string>;
  result?: {
    wi_id?: string;
    step_id?: string;
    spawn_n: number;
    outcome: string;
    output?: string;
    blocker?: Record<string, unknown>;
    intent?: { kind: string; reply_at?: string; to?: string; reason?: string };
    handoff?: { reason?: string; per_owner?: string };
  };
  failure?: VecFailure;
  owner_message?: capsule.AskLine;
  owner_rewind?: { to: string; reason?: string; by?: string };
}

export interface VecOp {
  op: string;
  req?: VecReq;
  cands?: Record<string, string[]>;
}

export interface VecScenario {
  name: string;
  workflow: VecWorkflow;
  skips?: string[];
  initial_exec?: string;
  spawn_n?: number;
  max_step_failures?: number;
  tool_ms?: number;
  step_timeout_ms?: number;
  ops: VecOp[];
}

/** The scenario's workflow graph (Go: d2aWorkflow.graph). */
export function vecGraph(w: VecWorkflow): Workflow {
  return new Workflow({
    name: 'd2a',
    maxRewinds: w.max_rewinds ?? 0,
    uncountedRewinds: w.uncounted ? { reasonContains: w.uncounted.reason_contains, max: w.uncounted.max } : null,
    lockInterval: w.lock_interval ? { enter: w.lock_interval.enter, exit: w.lock_interval.exit } : null,
    steps: w.steps.map(
      (s): StepSpec => ({
        id: s.id,
        gate: s.gate ?? false,
        onFail: s.on_fail ? { target: s.on_fail } : null,
        wallMinutes: s.wall_minutes ?? 0,
        toolMinutes: s.tool_minutes ?? 0,
        waivable: s.waivable ?? false,
        skippable: s.skippable ?? false,
        rewindOnly: s.rewind_only ?? false,
        wrapAttrs: s.wrap_attrs ?? null,
      }),
    ),
  });
}

/** The vector's request as the driver receives it (Go: d2aReq.request). */
export function request(r: VecReq): TransitionRequest {
  const req: TransitionRequest = {
    kind: r.kind as TransitionRequest['kind'],
    stepID: r.step ?? '',
    model: r.model ?? '',
    effort: r.effort ?? '',
    candidate: r.candidate ?? '',
    status: r.status ?? '',
    reason: r.reason ?? '',
    params: r.params ? new Map(Object.entries(r.params)) : null,
    wallMs: r.wall_ms ?? 0,
    bookWall: r.book_wall ?? false,
    treeHash: r.tree_hash ?? '',
    leaseReentry: r.lease_reentry ?? '',
    spawnN: r.spawn_n,
    startHeads: r.start_heads ? new Map(Object.entries(r.start_heads)) : null,
    ownerMessage: r.owner_message ?? null,
    ownerRewind: r.owner_rewind ? { to: r.owner_rewind.to, reason: r.owner_rewind.reason ?? '', by: r.owner_rewind.by ?? '' } : null,
  };
  const x = r.result;
  if (x) {
    const res: StepResult = {
      wiID: x.wi_id ?? '',
      stepID: x.step_id ?? '',
      spawnN: x.spawn_n,
      outcome: x.outcome as StepResult['outcome'],
      output: x.output ? new GoRawJSON(x.output) : null,
      blocker: x.blocker ?? null,
      intent: x.intent ? { kind: x.intent.kind, replyAt: x.intent.reply_at ?? '', to: x.intent.to ?? '', reason: x.intent.reason ?? '' } : null,
      submittedAt: null,
      handoff: x.handoff ? { status: 'fail', reason: x.handoff.reason ?? '', per_owner: x.handoff.per_owner ?? '' } : null,
      handoffCall: 0,
    };
    req.result = res;
  }
  const f = r.failure;
  if (f) {
    req.failure = {
      cause: f.cause ?? '',
      detail: f.detail ?? '',
      exitCode: f.exit_code ?? 0,
      classifiedBy: f.classified_by ?? '',
      errorText: f.error_text ?? '',
      wallMs: f.wall_ms ?? 0,
      treeHash: f.tree_hash ?? '',
    };
  }
  return req;
}

/** A StepSpawner the state-machine tests never call (Go's fakeSpawner with no runs expected). */
export const noSpawner: driver.StepSpawner = {
  spawnStep: () => Promise.reject(new Error('the state-machine tests spawn nothing')),
};

/** The station's New as far as the state machine needs it: skips, execution.json, the spawn seed. */
export async function openDriver(opts: {
  wiID: string;
  capsuleDir: string;
  lane: Workflow;
  cfg: Omit<driver.Config, 'spawner'>;
  execPath?: string;
}): Promise<DriverCore> {
  const execPath = opts.execPath ?? join(opts.capsuleDir, capsule.ExecutionJSON);
  const wi: driver.WIInfo = { id: opts.wiID, capsuleDir: opts.capsuleDir, bundleName: 'd2a' };
  const skips = await effectiveSkips(opts.capsuleDir);
  const workflow = opts.lane.withSkipped(skips);
  const [exec, existed] = await loadExecution(execPath, wi, workflow);
  let spawnN = opts.cfg.spawnN ?? 0;
  const cur = stepOf(exec, exec.current_step ?? '');
  if (cur !== null && Number(cur.dispatch ?? 0) > spawnN) spawnN = Number(cur.dispatch);
  return newDriverCore({
    wi,
    workflow,
    lane: opts.lane,
    skips,
    exec,
    execPath,
    spawnN,
    initialized: existed,
    cfg: { ...opts.cfg, spawner: noSpawner },
  });
}

/** A clock that advances stepMs at every call (Go: the tests' clock). */
export function stepClock(start: string, stepMs: number): () => Date {
  let t = Date.parse(start);
  return () => {
    t += stepMs;
    return new Date(t);
  };
}

/** An EventLogger that records each event's kind and its body as Go's json.Marshal writes it. */
export function recordingLog(into: { kind: string; body: string }[]): driver.EventLogger {
  return {
    append: async (_wi, kind, body) => {
      into.push({ kind, body: marshal(go.any, body) });
    },
  };
}

/** One vector scenario's driver (Go: d2aScenario.run up to New). */
export async function newVectorDriver(
  sc: VecScenario,
  dir: string,
  file: { clock_start: string; clock_step_ms: number; wi: string },
  events: { kind: string; body: string }[],
): Promise<DriverCore> {
  const execPath = join(dir, capsule.ExecutionJSON);
  await mkdir(dirname(execPath), { recursive: true });
  if (sc.skips) await writeFile(join(dir, capsule.SkippedStepsJSON), JSON.stringify(sc.skips));
  if (sc.initial_exec) await writeFile(execPath, sc.initial_exec);
  return openDriver({
    wiID: file.wi,
    capsuleDir: dir,
    lane: vecGraph(sc.workflow),
    execPath,
    cfg: {
      log: recordingLog(events),
      now: stepClock(file.clock_start, file.clock_step_ms),
      spawnN: sc.spawn_n ?? 0,
      maxStepFailures: sc.max_step_failures ?? 0,
      limits: { toolMs: sc.tool_ms ?? 0, stepTimeoutMs: sc.step_timeout_ms ?? 0 },
    },
  });
}

/** runtime-state/ becomes a file: every later write of execution.json fails. */
export async function breakPersist(execPath: string): Promise<void> {
  const rs = dirname(execPath);
  await rename(rs, rs + '.moved');
  await writeFile(rs, 'not a directory\n');
}

// ---------------------------------------------------------------------------
// The Go tests' testEnv (transition_test.go:76): wi_t1 in a temp capsule, max_rewinds 4, a 1 s clock from
// 2026-09-20T08:00:00Z, a counting event log.

export interface LoggedEvent {
  kind: string;
  body: Record<string, unknown>;
}

export interface TestEnv {
  d: DriverCore;
  log: LoggedEvent[];
  execPath: string;
  dir: string;
}

/** Go: testLane — the programmatic workflow (max_rewinds given). */
export function testLane(maxRewinds: number, ...steps: StepSpec[]): Workflow {
  return new Workflow({ name: 'test', steps, maxRewinds });
}

/** Go: spec(id). */
export function spec(id: string): StepSpec {
  return { id };
}

/** Go: gateSpec(id, target). */
export function gateSpec(id: string, target: string): StepSpec {
  return { id, gate: true, onFail: { target } };
}

/** Go: testEnv — a DriverCore over a temp capsule (the caller removes dir). */
export async function testEnv(dir: string, steps: StepSpec[], extra: Partial<driver.Config> = {}): Promise<TestEnv> {
  const log: LoggedEvent[] = [];
  const d = await openDriver({
    wiID: 'wi_t1',
    capsuleDir: dir,
    lane: testLane(4, ...steps),
    cfg: {
      log: { append: async (_wi, kind, body) => void log.push({ kind, body: body as Record<string, unknown> }) },
      now: stepClock('2026-09-20T08:00:00Z', 1000),
      ...extra,
    },
  });
  return { d, log, execPath: d.execPath, dir };
}

/** Go: mustInit. */
export async function mustInit(d: DriverCore): Promise<void> {
  await transition(d, { kind: 'init', spawnN: 0 });
}

/** Go: mustStart — starts a step as derivation n under model prov/m1. */
export async function mustStart(d: DriverCore, stepID: string, n: number): Promise<void> {
  await transition(d, { kind: 'step_start', stepID, model: 'prov/m1', spawnN: n });
}

/** Go: completedResult. */
export function completedResult(stepID: string, n: number, output = '{}'): StepResult {
  return {
    wiID: 'wi_t1',
    stepID,
    spawnN: n,
    outcome: 'completed',
    output: new GoRawJSON(output),
    blocker: null,
    intent: null,
    submittedAt: null,
    handoff: null,
    handoffCall: 0,
  };
}

/** A routed result of the given outcome (the rest zero). */
export function result(stepID: string, n: number, outcome: StepResult['outcome'], extra: Partial<StepResult> = {}): StepResult {
  return { ...completedResult(stepID, n), outcome, ...extra };
}

/** workflowtest.WriteLane: header + front, every missing definition filled, then contract-valid. */
export function writeLane(root: string, name: string, front: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, workflow.WorkflowFile), `contract: ${workflow.ContractVersion}\nname: ${name}\ndescription: test lane ${name}\n` + front);
  const { lane, errors } = workflow.load(dir);
  for (const e of errors) {
    if (e.code !== workflow.CodeDefinitionMissing) continue;
    const id = e.file.slice(e.file.lastIndexOf('/') + 1).replace(/\.md$/, '');
    const vars = [...(lane?.step(id)?.vars?.keys() ?? [])].sort();
    let body = `---\nname: ${id}\ndescription: test definition ${id}\n---\n\nRun ${id}.\n`;
    for (const v of vars) body += `{{${v}}}\n`;
    mkdirSync(dirname(e.file), { recursive: true });
    writeFileSync(e.file, body);
  }
  assert.deepEqual(workflow.load(dir).errors, [], `workflowtest: lane ${dir} is not contract-valid`);
  return dir;
}
