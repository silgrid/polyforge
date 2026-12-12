// fake.ts — the observe test doubles (polyforge#286 dev.29 D3d), the TS counterpart of Go's
// internal/polyforge/observe/fake_test.go (and the tick-driven monitor of supervisor_pause_repro_test.go): the
// supervisor consumes the driver's facts and the harness Tracker (fed here directly through the standard signals);
// the record-level translation is pinned in package supervise.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { protocol } from '../../../contract/index.ts';
import type { CommitPushResult, Opts } from '../../../execution/src/gitops/index.ts';
import { Link, Queue, type Thresholds, type Tracker, type Verdict } from '../../src/supervise/index.ts';
import { EvPublished, newEventLog, type EventLog } from '../../src/observe/events.ts';
import { Monitor, RTStarted, phaseBetween, type Handle, type MonitorCfg, type PushFunc, type WIInfo } from '../../src/observe/monitor.ts';

export const MS = 1;
export const SEC = 1_000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;

/** Every test case's bound (S9/S11: each case carries a timeout). */
export const T = { timeout: 30_000 };

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A git Opts no push ever reads (the fake PushFunc ignores it). */
export function fakeGit(wi = 'wi_test'): Opts {
  return { workItemID: wi, capsuleDir: '', gitDir: '', remoteURL: '', username: '', secret: '' } as Opts;
}

/** A PushFunc result. */
export function pushed(sha: string, ok = true, err: Error | null = null): CommitPushResult {
  return { sha, pushed: ok, timings: { commitMs: 0, pushMs: 0 }, err };
}

/** Go: fakeHandle — one fake driver handle; die() is the confirmed death signal. */
export class FakeHandle implements Handle {
  readonly #exit: Promise<void>;
  #resolve!: () => void;
  readonly label: string;
  constructor(label = '') {
    this.label = label;
    this.#exit = new Promise<void>((resolve) => (this.#resolve = resolve));
  }
  exit(): Promise<void> {
    return this.#exit;
  }
  die(): void {
    this.#resolve();
  }
}

/** Go: agentTable — a fake Config.agent resolver: wi → live handle + capsule. */
export class AgentTable {
  readonly #m = new Map<string, { h: Handle; dir: string }>();
  set(wi: string, h: Handle, capsuleDir: string): void {
    this.#m.set(wi, { h, dir: capsuleDir });
  }
  lookup = (wi: string): [handle: Handle | null, info: WIInfo] | null => {
    const e = this.#m.get(wi);
    if (e === undefined) return null;
    return [e.h, { workItem: wi, capsuleDir: e.dir, git: fakeGit(wi) }];
  };
}

/** Go: testCfg. */
export function testCfg(): MonitorCfg {
  return {
    pollIntervalMs: 5,
    modelErrorGraceMs: 40,
    driverStallMs: HOUR, // inert unless a test shrinks it
    liveLimits: null,
    pushRetryBackoffMs: 2,
    pushBackoffMaxMs: 20,
    pushBoundMs: SEC,
    revalidateMs: 0,
    verify: null,
    push: (async () => pushed('sha_default')) as PushFunc,
    locateLive: null,
    syncSubagents: null,
    now: () => new Date(),
  };
}

export interface TestCtx {
  after(fn: () => void | Promise<void>): void;
}

const cleanups = new WeakMap<TestCtx, (() => void | Promise<void>)[]>();

/**
 * Go: t.Cleanup — `fn` runs when the test ends, the last registered first, so a temp directory goes only after the
 * monitor or observe loop writing into it stopped. node:test runs t.after hooks in registration order (a directory
 * made first went while its loop still appended events: ENOTEMPTY), so one t.after hook per test unwinds this stack.
 * Every fn runs; the first failure is rethrown.
 */
export function cleanup(t: TestCtx, fn: () => void | Promise<void>): void {
  let fns = cleanups.get(t);
  if (fns === undefined) {
    const stack: (() => void | Promise<void>)[] = [];
    cleanups.set(t, stack);
    t.after(async () => {
      const failures: unknown[] = [];
      while (stack.length > 0) {
        try {
          await stack.pop()!();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw failures[0];
    });
    fns = stack;
  }
  fns.push(fn);
}

/** A temp dir removed when the test ends, after everything registered later (cleanup). */
export function tempDir(t: TestCtx, prefix = 'd3d-observe-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanup(t, () => rmSync(d, { recursive: true, force: true }));
  return d;
}

export interface TestMonitor {
  m: Monitor;
  ob: Queue<protocol.OBMsg>;
  log: EventLog;
  dir: string;
}

/** Builds a monitor wired to a temp capsule + events log (no loop yet). */
export async function buildMonitor(t: TestCtx, h: Handle, mod?: (c: MonitorCfg) => void, link?: Link): Promise<TestMonitor> {
  const dir = tempDir(t);
  const log = await newEventLog(dir);
  const capsuleDir = join(dir, 'capsule');
  mkdirSync(join(capsuleDir, 'runtime-state'), { recursive: true });
  const ob = new Queue<protocol.OBMsg>();
  const cfg = testCfg();
  mod?.(cfg);
  const m = new Monitor({ workItem: 'wi_test', capsuleDir, git: fakeGit() }, cfg, log, ob, link ?? new Link('wi_test'));
  m.attach({ msg: { kind: RTStarted, work_item: 'wi_test', spawn_n: 1 }, handle: h });
  m.phase = phaseBetween;
  m.phaseSince = m.now();
  return { m, ob, log, dir };
}

/** Go: newTestMonitor — builds a monitor and runs its loop; the test's end stops it. */
export async function newTestMonitor(t: TestCtx, h: Handle, mod?: (c: MonitorCfg) => void): Promise<TestMonitor> {
  const tm = await buildMonitor(t, h, mod);
  await tm.m.announceStart();
  const loop = tm.m.run();
  cleanup(t, async () => {
    tm.m.requestStop();
    await loop;
    tm.log.close();
  });
  return tm;
}

/** Go: pauseClock — the injectable clock (Link.now). */
export class FakeClock {
  #ms: number;
  constructor(start: Date | number) {
    this.#ms = typeof start === 'number' ? start : start.getTime();
  }
  now = (): Date => new Date(this.#ms);
  advance(ms: number): Date {
    this.#ms += ms;
    return new Date(this.#ms);
  }
}

/**
 * Go: newTickDrivenMonitor — a monitor whose ticks the TEST drives (onTick is the only path the loop uses for
 * judging, so no loop runs and the tick spacing is exact). poll is the declared tick cadence; the link's clock and
 * the wall clock are both clk.
 */
export async function newTickDrivenMonitor(t: TestCtx, clk: FakeClock, poll: number, mod?: (c: MonitorCfg) => void): Promise<TestMonitor> {
  const link = new Link('wi_test');
  link.now = clk.now; // fixed before the first tick
  const tm = await buildMonitor(
    t,
    new FakeHandle('att_1'),
    (c) => {
      c.pollIntervalMs = poll;
      c.now = clk.now;
      mod?.(c);
    },
    link,
  );
  cleanup(t, () => tm.log.close());
  return tm;
}

/** Go: startDispatch — announces one dispatch through the link (the driver's step_started) and returns its tracker. */
export function startDispatch(m: Monitor, spawn: number, step: string, th: Thresholds): Tracker {
  m.link.fact({ kind: 'step_started', step, spawnN: spawn, model: 'm', harness: 'pi', startedAt: m.link.clock(), thresholds: th });
  return m.link.tracker(spawn);
}

/** Go: soon — polls cond until it holds or fails after the bound. */
export async function soon(bound: number, what: string, cond: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + bound;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await sleep(2);
  }
  assert.fail(`condition not met in time: ${what}`);
}

/** Go: nextVerdict — waits for one verdict on the link. */
export async function nextVerdict(m: Monitor, what: string): Promise<Verdict> {
  const deadline = Date.now() + 2 * SEC;
  while (Date.now() < deadline) {
    const vs = m.link.verdicts.drain();
    if (vs.length > 0) {
      assert.equal(vs.length, 1, `${what}: more than one verdict at once: ${JSON.stringify(vs)}`);
      return vs[0]!;
    }
    await sleep(2);
  }
  assert.fail(`timed out waiting for verdict ${what}`);
}

/** Go: expectNoVerdict — the supervisor stays silent for d. */
export async function expectNoVerdict(m: Monitor, d: number, what: string): Promise<void> {
  await sleep(d);
  const vs = m.link.verdicts.drain();
  assert.equal(vs.length, 0, `unexpected verdict (${what}): ${JSON.stringify(vs)}`);
}

/** Go: noVerdict (tick-driven) — fails when the supervisor raised anything, naming its evidence. */
export function noVerdict(m: Monitor, what: string): void {
  const vs = m.link.verdicts.drain();
  assert.equal(vs.length, 0, `${what}: unexpected verdict ${JSON.stringify(vs)}`);
}

/** Go: waitOB — reads one OB message or fails on timeout. */
export async function waitOB(ob: Queue<protocol.OBMsg>, what: string): Promise<protocol.OBMsg> {
  const deadline = Date.now() + 2 * SEC;
  for (;;) {
    const msg = ob.pop();
    if (msg !== undefined) return msg;
    const left = deadline - Date.now();
    if (left <= 0) assert.fail(`timed out waiting for OB message ${what}`);
    await Promise.race([ob.notified(), sleep(Math.min(left, 20))]);
  }
}

/** Go: expectNoOB — no OB message arrives within d. */
export async function expectNoOB(ob: Queue<protocol.OBMsg>, d: number, what: string): Promise<void> {
  const deadline = Date.now() + d;
  for (;;) {
    const msg = ob.pop();
    if (msg !== undefined) assert.fail(`unexpected OB message ${what}: ${JSON.stringify(msg)}`);
    const left = deadline - Date.now();
    if (left <= 0) return;
    await Promise.race([ob.notified(), sleep(Math.min(left, 20))]);
  }
}

/** Go: eventsOf — the monitor's work item's events, filtered by kind. */
export async function eventsOf(m: Monitor, kind: string): Promise<protocol.EventEntry[]> {
  return (await m.log.sinceAfter(m.wi.workItem, 0)).filter((e) => e.kind === kind);
}

/** The decoded body of an event (its GoRawJSON text). */
export function bodyOf(e: protocol.EventEntry): any {
  const b = e.body as { text?: string } | undefined;
  return b?.text === undefined ? undefined : JSON.parse(b.text);
}

function execPath(m: Monitor): string {
  return join(m.wi.capsuleDir, 'runtime-state', 'execution.json');
}

/** Go: (*Monitor).writeExec — writes execution.json (tmp+rename) and sends the commit-boundary fact. */
export function writeExec(m: Monitor, version: number, currentStep: string): void {
  const exec = {
    capsule_id: 'cap_wi_test',
    work_item_id: 'wi_test',
    generation: 1,
    current_step: currentStep,
    workflow_status: 'running',
    steps: { [currentStep]: { status: 'in_progress', attempts: [], answers: [], budget_consumed: { usd: 0.1 } } },
    review_rounds: {},
    updated_at: new Date().toISOString(),
    version,
  };
  const p = execPath(m);
  writeFileSync(p + '.tmp', JSON.stringify(exec));
  const now = new Date();
  utimesSync(p + '.tmp', now, now);
  renameSync(p + '.tmp', p);
  m.link.fact({ kind: 'exec_committed', version, step: currentStep });
}

/**
 * Go: writePendingQuestion(At) — seeds an open pending question the way the driver does (execution.json Version
 * bumped) and waits until that commit boundary published.
 */
export async function writePendingQuestion(m: Monitor, qid: string, question: string, step: string, askedAt = new Date().toISOString()): Promise<void> {
  const p = execPath(m);
  let version = 1;
  let prev = 0;
  try {
    version = JSON.parse(readFileSync(p, 'utf8')).version + 1;
    prev = statSync(p).mtimeMs;
  } catch {
    // first write
  }
  const exec = {
    capsule_id: 'cap_wi_test',
    work_item_id: 'wi_test',
    generation: 1,
    current_step: step,
    workflow_status: 'running',
    steps: { [step]: { status: 'in_progress', attempts: [], answers: [], pending_question: { id: qid, step, question, asked_at: askedAt } } },
    review_rounds: {},
    updated_at: new Date().toISOString(),
    version,
  };
  writeFileSync(p + '.tmp', JSON.stringify(exec));
  const mt = new Date(Math.max(Date.now(), prev + 1));
  utimesSync(p + '.tmp', mt, mt);
  renameSync(p + '.tmp', p);
  m.link.fact({ kind: 'exec_committed', version, step });
  await soon(2 * SEC, `the commit boundary carrying ${qid} published`, async () =>
    (await eventsOf(m, EvPublished)).some((e) => bodyOf(e)?.version === version),
  );
}

/** Go: rawWrite — rewrites execution.json WITHOUT the commit-boundary fact. */
export function rawWrite(m: Monitor, version: number, step: string): void {
  const exec = {
    capsule_id: 'cap_wi_test',
    work_item_id: 'wi_test',
    current_step: step,
    workflow_status: 'running',
    version,
    steps: { [step]: { status: 'in_progress', attempts: [], answers: [] } },
  };
  writeFileSync(execPath(m), JSON.stringify(exec));
}
