// Shared fixtures of the driver/prompt tests (polyforge#286 dev.29 D2b) — the TS side of the Go test helpers the
// spawn tests use: spawn_test.go's captureSpawner / fakeAgent / spawnEnv, workflow_test.go's writeExtLane / extDef
// and the probe step header.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workflow } from '@polyforge/pf-core';
import { Workflow, loadWorkflow, type StepSpec } from '../../src/driver/state/index.ts';
import { newStepSpawnAdapter, type StepSpawnAdapter } from '../../src/driver/prompt/index.ts';
import { piSubagents, type Capability, type Handle, type Params, type Spawner } from '../../src/spawn/index.ts';
import * as stepcall from '../../src/stepcall/index.ts';

/** The repository root (the Go testdata lives under it). */
export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
/** dev.28's Go driver testdata (conformance/corpus/dev28/go-testdata/driver/testdata): the R11 inputs and the Go snapshots. */
export const goDriverTestdata = join(repoRoot, 'conformance', 'corpus', 'dev28', 'go-testdata', 'driver', 'testdata');

export interface Cleanup {
  after(fn: () => Promise<void> | void): void;
}

export async function tempDir(t: Cleanup, prefix = 'pf-d2b-'): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(d, { recursive: true, force: true }));
  return d;
}

export async function writeCapsuleFile(capDir: string, rel: string, content: string | Uint8Array): Promise<void> {
  const p = join(capDir, ...rel.split('/'));
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, content);
}

// ---------------------------------------------------------------------------
// Fakes: a spawn.Spawner that records every Params and hands back a controllable handle.

export class FakeAgent implements Handle {
  #done = false;
  #term = false;
  pid(): number {
    return 4242;
  }
  startedAt(): string {
    return '2026-10-06T00:00:00Z';
  }
  alive(): boolean {
    return !this.#done;
  }
  done(): boolean {
    return this.#done;
  }
  async terminate(): Promise<void> {
    this.#done = true;
    this.#term = true;
  }
  setDone(): void {
    this.#done = true;
  }
  terminated(): boolean {
    return this.#term;
  }
}

export class CaptureSpawner implements Spawner {
  readonly params: Params[] = [];
  readonly handles: FakeAgent[] = [];
  /**
   * The verified capability the fake runtime hands a dispatch's finalPrompt callback; null derives it from the
   * params (the param-only shape), as Go's captureSpawner does.
   */
  capability: Capability | null = null;
  /** A spawn failure to answer instead of a handle (null = none). */
  failWith: Error | null = null;

  async spawn(_signal: AbortSignal, p: Params): Promise<Handle> {
    if (this.failWith !== null) throw this.failWith;
    const q: Params = { ...p };
    if (q.finalPrompt) {
      const capability = this.capability ?? { piSubagents: piSubagents(q.params ?? null) };
      q.initialPrompt = await q.finalPrompt(capability);
      q.finalPrompt = null;
    }
    const h = new FakeAgent();
    this.params.push(q);
    this.handles.push(h);
    return h;
  }

  last(): [Params, FakeAgent] {
    return [this.params[this.params.length - 1]!, this.handles[this.handles.length - 1]!];
  }
}

// ---------------------------------------------------------------------------
// The workflow: D2a's loadWorkflow, or — until D2a's implementation lands on this branch — the same graph mapped
// from pf-core's lane loader onto a Workflow whose step lookup the test supplies.

class LaneWorkflow extends Workflow {
  override step(id: string): StepSpec | null {
    return this.steps.find((s) => s.id === id) ?? null;
  }
  override lastAgentStep(id: string): boolean {
    let last = '';
    for (const s of this.steps) if (!s.skipped) last = s.id;
    return last === id;
  }
}

export async function laneWorkflow(bundleDir: string): Promise<Workflow> {
  try {
    return await loadWorkflow(bundleDir);
  } catch (e) {
    if (!(e instanceof Error) || !e.message.startsWith('unimplemented: ')) throw e;
  }
  const { lane, errors } = workflow.load(bundleDir);
  if (errors.length > 0 || lane === null) throw new Error(`lane ${bundleDir}: ${errors.map((x) => x.message).join('; ')}`);
  return new LaneWorkflow({
    name: lane.name,
    maxRewinds: Number(lane.maxRewinds),
    steps: lane.steps.map((s) => ({
      id: s.id,
      gate: s.gate,
      onFail: s.onFailTarget !== '' ? { target: s.onFailTarget } : null,
      waivable: s.waivable,
      skippable: s.skippable,
      rewindOnly: s.rewindOnly,
      protectedStop: s.protectedStop,
      skill: s.skill,
      vars: s.vars,
      params: s.params,
      toolMinutes: Number(s.toolMinutes),
      wallMinutes: Number(s.wallMinutes),
    })),
  });
}

// ---------------------------------------------------------------------------
// The probe lane (workflow_test.go): autopilot-x with grill, fix and the verification gate.

export const extExample =
  'contract: 1\nname: autopilot-x\ndescription: probe lane of the spawn tests\nmax_rewinds: 3\ndefaults:\n  model_candidates: [pi:prov/a, pi:prov/b]\nsteps:\n  - id: grill\n  - id: fix\n  - id: verification\n    gate: true\n    on_fail: { target: fix }\n';

export const probeStepHeader = '# How a step runs (probe)\n\nRead artifacts/handoff.md first; end with one `pf step handoff`.';
export const probeHandoffBody =
  '# The hand-off body (probe)\n\n### 结论\n### 这一步要回答什么\n### 做了什么\n### 关键决定和理由\n### 验证\n### 发现的问题和风险\n### 给下游与未决';

export function extDef(id: string, body: string): string {
  return '---\nname: ' + id + '\ndescription: probe step ' + id + '\n---\n\n' + body;
}

export async function writeStepHeader(workflowsDir: string): Promise<void> {
  await mkdir(join(workflowsDir, '_shared'), { recursive: true });
  await writeFile(join(workflowsDir, '_shared', 'step-header.md'), probeStepHeader + '\n');
  await writeFile(join(workflowsDir, '_shared', 'handoff.md'), probeHandoffBody + '\n');
}

export async function writeExtLane(capDir: string, bodies: Record<string, string>): Promise<void> {
  await writeCapsuleFile(capDir, 'workflows/autopilot-x/workflow.yaml', extExample);
  await writeStepHeader(join(capDir, 'workflows'));
  for (const id of ['grill', 'fix', 'verification']) {
    await writeCapsuleFile(capDir, `workflows/autopilot-x/steps/${id}.md`, extDef(id, bodies[id] ?? id));
  }
}

export interface SpawnEnv {
  ad: StepSpawnAdapter;
  sp: CaptureSpawner;
  capDir: string;
}

/** Go: spawnEnv — a capsule with the probe lane materialized and an adapter over a capturing spawner. */
export async function spawnEnv(t: Cleanup): Promise<SpawnEnv> {
  const capDir = await tempDir(t);
  await writeExtLane(capDir, {
    grill: 'grill: ask the sharp questions',
    fix: 'fix: implement the micro-spec',
    verification: 'verification: build, lint, test',
  });
  const sp = new CaptureSpawner();
  const ad = await newStepSpawnAdapter({
    wi: { id: 'wi_sp', capsuleDir: capDir, bundleName: 'autopilot-x', sessionHandle: 'ab12cd34' },
    workflow: await laneWorkflow(join(capDir, 'workflows', 'autopilot-x')),
    spawner: sp,
    pollIntervalMs: 2,
  });
  return { ad, sp, capDir };
}

/** Reloads the adapter's workflow after the test edited the lane (Go: ad.Workflow = LoadWorkflow(...)). */
export async function reloadWorkflow(env: SpawnEnv): Promise<void> {
  env.ad.workflow = await laneWorkflow(join(env.capDir, 'workflows', 'autopilot-x'));
}

/**
 * Go: appendLedgerHandoff — a dispatch's accepted `pf step handoff` on the capsule's call ledger as the station
 * records it: the call line, then its ok result line carrying the hand-off.
 */
export async function appendLedgerHandoff(capDir: string, step: string, spawn: number, status: string): Promise<void> {
  const call = await stepcall.append(capDir, { kind: stepcall.KindCall, step, round: 1, spawn, verb: stepcall.VerbHandoff });
  await stepcall.append(capDir, {
    kind: stepcall.KindResult,
    step,
    round: 1,
    spawn,
    verb: stepcall.VerbHandoff,
    call: call.seq,
    outcome: stepcall.OutcomeOK,
    handoff: { status },
  });
}

/** Writes a file at an absolute path, its directories created (Go tests' writeCapsuleFile over an absolute path). */
export async function writeAt(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

export async function readText(path: string): Promise<string> {
  return readFile(path, 'utf8');
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// The shipped lanes (shared_steps_test.go): workflows/<lane> beside workflows/_shared.

/** The repository's shipped workflows tree. */
export const shippedWorkflowsDir = join(repoRoot, 'workflows');

/** Go: shippedBundleDirs — every workflows/ child with a workflow.yaml (_shared is not one). */
export async function shippedBundleDirs(): Promise<string[]> {
  const { readdir, stat } = await import('node:fs/promises');
  const out: string[] = [];
  for (const name of (await readdir(shippedWorkflowsDir)).sort()) {
    try {
      await stat(join(shippedWorkflowsDir, name, 'workflow.yaml'));
      out.push(join(shippedWorkflowsDir, name));
    } catch {
      // not a lane
    }
  }
  return out;
}

/** Go: capsuleWithShippedBundle — a capsule carrying the shipped bundle and the whole shared tree. */
export async function capsuleWithShippedBundle(t: Cleanup, bundle: string): Promise<string> {
  const { cp } = await import('node:fs/promises');
  const capDir = await tempDir(t);
  for (const tree of [bundle, '_shared']) {
    await cp(join(shippedWorkflowsDir, tree), join(capDir, 'workflows', tree), { recursive: true });
  }
  return capDir;
}
