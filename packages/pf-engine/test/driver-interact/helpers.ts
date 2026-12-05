// helpers.ts — the driver-interact tests' fixtures (polyforge#286 dev.29 D2d): the Go tests' testEnv (a DriverCore
// over a temp capsule with a programmatic workflow, a counting event log and a 1 s clock), the transition shortcuts
// the Go tests share (mustInit, mustStart, secondRound, settleResult), and the probes that skip a test while a
// lane it needs (D2b driver/prompt, D2c driver/loop) is still a frozen stub on the integration branch.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { capsule, gostd } from '@polyforge/pf-core';
import { GoRawJSON, decode, go, marshal } from '@polyforge/pf-core/contract';
import type { TestContext } from 'node:test';
import type { driver } from '../../src/seams/index.ts';
import { Link } from '../../src/supervise/index.ts';
import { currentSpawnN } from '../../src/driver/loop/index.ts';
import { markerKeys } from '../../src/driver/prompt/index.ts';
import {
  loadExecution,
  newDriverCore,
  transition,
  Workflow,
  type DriverCore,
  type StepResult,
  type StepSpec,
} from '../../src/driver/state/index.ts';
import { ownerMessageAt } from '../../src/driver/interact/index.ts';

// ---------------------------------------------------------------------------
// Probes: a lane whose module is still its freeze answers 'unimplemented: …'.

function stubbed(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch (e) {
    return /unimplemented/.test(e instanceof Error ? e.message : String(e));
  }
}

const lanePending: Record<'D2b' | 'D2c', boolean> = {
  D2b: stubbed(() => markerKeys('')),
  D2c: stubbed(() => currentSpawnN({ spawnN: 1 } as DriverCore)),
};

/**
 * The skip reason for a test that needs lanes still stubbed on the integration branch (false = all present): the
 * test turns itself on in the merge that brings their implementation in.
 */
export function needs(...lanes: ('D2b' | 'D2c')[]): string | false {
  const missing = lanes.filter((l) => lanePending[l]);
  if (missing.length === 0) return false;
  return `waiting for ${missing.map((l) => (l === 'D2b' ? 'D2b driver/prompt' : 'D2c driver/loop')).join(' and ')} (still a frozen stub on the integration branch)`;
}

// ---------------------------------------------------------------------------
// Temp capsules.

/** A fresh temp directory removed when the test ends (Go: t.TempDir). */
export async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'd2d-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------
// The Go tests' testEnv (transition_test.go:76): wi_t1 in a temp capsule, max_rewinds 4, a 1 s clock from
// 2026-09-20T08:00:00Z, a counting event log.

export interface LoggedEvent {
  kind: string;
  body: Record<string, unknown>;
}

/** Go: eventLog — the events in order, with count and kinds. */
export class EventLog {
  readonly events: LoggedEvent[] = [];
  readonly logger: driver.EventLogger = {
    append: async (_wi, kind, body) => {
      this.events.push({ kind, body: body as Record<string, unknown> });
    },
  };
  count(kind: string): number {
    return this.events.filter((e) => e.kind === kind).length;
  }
  kinds(): string[] {
    return this.events.map((e) => e.kind);
  }
  of(kind: string): LoggedEvent[] {
    return this.events.filter((e) => e.kind === kind);
  }
  /** An event's body as Go's json.Marshal of the map writes it. */
  static json(e: LoggedEvent): string {
    return marshal(go.any, e.body);
  }
}

/** A clock that advances stepMs at every call (Go: the tests' clock). */
export function stepClock(start: string, stepMs: number): () => Date {
  let t = Date.parse(start);
  return () => {
    t += stepMs;
    return new Date(t);
  };
}

/** A StepSpawner the interaction tests never call. */
export const noSpawner: driver.StepSpawner = {
  spawnStep: () => Promise.reject(new Error('the interaction tests spawn nothing')),
};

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

/** Go: deliverStepID (ids_test.go). */
export const deliverStepID = 'deliver';

export interface TestEnv {
  d: DriverCore;
  log: EventLog;
  dir: string;
  execPath: string;
}

/**
 * Go: testEnv — the driver's New as far as these tests need it (execution.json loaded or a skeleton, the
 * programmatic workflow) over capsuleDir (a fresh temp directory when omitted).
 */
export async function testEnv(
  t: TestContext,
  steps: StepSpec[],
  extra: Partial<driver.Config> = {},
  opts: { dir?: string; workflow?: Workflow; wiID?: string; claimRepos?: string[] | null } = {},
): Promise<TestEnv> {
  const dir = opts.dir ?? (await tempDir(t));
  const log = new EventLog();
  const execPath = join(dir, capsule.ExecutionJSON);
  const wi: driver.WIInfo = { id: opts.wiID ?? 'wi_t1', capsuleDir: dir, bundleName: 'b' };
  const workflow = opts.workflow ?? testLane(4, ...steps);
  const [exec, existed] = await loadExecution(execPath, wi, workflow);
  let spawnN = extra.spawnN ?? 0;
  const cur = exec.current_step ? exec.steps?.[exec.current_step] : null;
  if (cur && Number(cur.dispatch ?? 0) > spawnN) spawnN = Number(cur.dispatch);
  const d = newDriverCore({
    wi,
    workflow,
    exec,
    execPath,
    spawnN,
    initialized: existed,
    claimRepos: opts.claimRepos ?? null,
    cfg: { log: log.logger, now: stepClock('2026-09-20T08:00:00Z', 1000), ...extra, spawner: noSpawner },
  });
  return { d, log, dir, execPath };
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

/** Go: intentResult. */
export function intentResult(step: string, n: number, kind: string, replyAt: string, to: string, reason: string): StepResult {
  return { ...completedResult(step, n), outcome: 'intent', output: null, intent: { kind, replyAt, to, reason } };
}

/** Go: secondRound — build done under n, the gate started under n+1; answers n+1. */
export async function secondRound(d: DriverCore, gate: string, n: number): Promise<number> {
  await mustStart(d, 'build', n);
  await transition(d, { kind: 'step_result', stepID: 'build', spawnN: n, result: completedResult('build', n) });
  await mustStart(d, gate, n + 1);
  return n + 1;
}

/** Go: settleResult — the step_result transition of res, its intent resting on the round's owner message. */
export async function settleResult(d: DriverCore, res: StepResult): Promise<void> {
  let msg: capsule.AskLine | null = null;
  if (res.intent !== null) {
    msg = await ownerMessageAt(d, res.stepID, res.intent.replyAt);
    if (msg === null) throw new Error(`the owner message ${res.intent.replyAt} is no message of step ${res.stepID}'s round`);
  }
  await transition(d, { kind: 'step_result', stepID: res.stepID, spawnN: res.spawnN, result: res, ownerMessage: msg });
}

/** Go: readExec — execution.json as written. */
export async function readExec(path: string): Promise<capsule.Execution> {
  return decode(capsule.Execution, await readFile(path, 'utf8'));
}

/** Go: capsule.ReadAsks of the env's capsule. */
export function asks(dir: string): Promise<capsule.AskLine[]> {
  return capsule.readAsks(dir);
}

// ---------------------------------------------------------------------------
// The ask tests' fixtures (ask_test.go, autoanswer_commit_test.go).

/** Go: autoAnswerClock — a clock standing still until advanced. */
export class FixedClock {
  #at: number;
  constructor(at: string) {
    this.#at = Date.parse(at);
  }
  readonly now = (): Date => new Date(this.#at);
  advance(ms: number): void {
    this.#at += ms;
  }
}

/** Go: ownerWaits — every cfg.ownerWait call in order. */
export class OwnerWaits {
  readonly calls: boolean[] = [];
  readonly set = (w: boolean): void => {
    this.calls.push(w);
  };
  last(): boolean | null {
    return this.calls.length === 0 ? null : this.calls[this.calls.length - 1]!;
  }
}

/** Go: waitUntil — polls cond every 2 ms for up to 5 s. */
export async function waitUntil(what: string, cond: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Go: autoAnswerCardTwoRows. */
export const autoAnswerCardTwoRows =
  '| 问题 | 推荐选项 | 理由 | 重点关注程度 |\n' +
  '|---|---|---|---|\n' +
  '| 1. 格式 | A：JSON | 可审计 | ★ |\n' +
  '| 2. 重试 | B：两次 | 有界 | ★★ |\n';

/** Go: writeAutoAnswerWorkItem — runtime-state/work-item.json with content. */
export async function writeWorkItem(dir: string, content: string, extra: Partial<capsule.WorkItemDoc> = {}): Promise<void> {
  const doc: capsule.WorkItemDoc = { id: 'wi_run', project: 'proj', goal: 'g', content, ...extra };
  const path = join(dir, capsule.WorkItemJSON);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, marshal(capsule.WorkItemDoc, doc));
}

/** Go: seedAutoAnswerCapsule — the work item, an execution with step in progress under n, its ask (base-1m) and, withAwaiting, its T0 line at base. */
export async function seedAutoAnswerCapsule(
  dir: string,
  step: string,
  n: number,
  base: string,
  withAwaiting: boolean,
  content = 'ordinary ticket',
): Promise<capsule.AskLine> {
  await writeWorkItem(dir, content);
  const ex: capsule.Execution = {
    work_item_id: 'wi_run',
    current_step: step,
    workflow_status: capsule.WorkflowStatusRunning,
    steps: { [step]: { status: capsule.StepInProgress, dispatch: n } },
  };
  const path = join(dir, capsule.ExecutionJSON);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, marshal(capsule.Execution, ex));
  const b = Date.parse(base);
  const ask: capsule.AskLine = { at: rfc(b - 60_000), step, spawn: n, kind: capsule.AskKindAsk, text: autoAnswerCardTwoRows };
  await capsule.appendAsk(dir, ask);
  if (withAwaiting) await capsule.appendAsk(dir, { at: rfc(b), step, spawn: n, kind: capsule.AskKindAwaiting, ask_at: ask.at });
  return ask;
}

/** time.Time.UTC().Format(time.RFC3339Nano) of epoch milliseconds. */
export function rfc(ms: number): string {
  return gostd.formatRFC3339NanoUTC(BigInt(ms) * 1_000_000n);
}

/** Go: autoReplies — the automatic replies to askAt. */
export function autoReplies(lines: readonly capsule.AskLine[], askAt: string): capsule.AskLine[] {
  return lines.filter((l) => l.kind === capsule.AskKindReply && l.ask_at === askAt && l.by === capsule.AutoAnswerBy);
}

export interface AskEnv extends TestEnv {
  ow: OwnerWaits;
  link: Link;
}

/** Go: askEnv — wi_run over dir, lane [fix, review], a link, the warm window, a 5 ms ask poll and an owner-wait recorder. */
export async function askEnv(t: TestContext, dir: string, warmMs: number, extra: Partial<driver.Config> = {}): Promise<AskEnv> {
  const ow = new OwnerWaits();
  const link = new Link('wi_run');
  const e = await testEnv(
    t,
    [spec('fix'), spec('review')],
    { link, limits: { askWarmWindowMs: warmMs }, askPollMs: 5, ownerWait: ow.set, ...extra },
    { dir, wiID: 'wi_run' },
  );
  return { ...e, ow, link };
}
