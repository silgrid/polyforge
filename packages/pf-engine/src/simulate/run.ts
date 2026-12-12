// Go: internal/polyforge/simulate/run.go — one scenario's run (polyforge#286 dev.29 D2e): the lane staged into a
// temporary capsule, the real driver (newDriver + run) over the stub step agent below, and the timeline its events
// and the stub's hand-offs make.

import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import { decode, go, marshal, type GoType } from '../../../contract/index.ts';
import { SharedDir, type Lane } from '@polyforge/pf-core/workflow';
import type { driver } from '../seams/index.ts';
import {
  agentRewindCount, loadWorkflow, stepOf, type DriverCore, type Outcome as RoutedOutcome, type Workflow,
} from '../driver/state/index.ts';
import { newDriver, run as runDriver, snapshot } from '../driver/loop/index.ts';
import { EvLeaseGranted, EvLeaseReleased } from '../driver/interact/index.ts';
import { ParkHumanGate, StatusBlocked, StatusCancel, StatusDone, StatusFail, StatusFixup, StatusWaive, type Handoff } from '../stepcall/index.ts';
import {
  FinalBlocked, FinalCancelled, FinalCompleted, FinalFailedGate, FinalLimit, OutcomeBlocked, OutcomeFixup,
  OutcomeDone, OutcomeFail, validate, type Expect, type Outcome, type Scenario,
} from './scenario.ts';
import { errorText } from '@polyforge/kernel';

// The bounds of one run (Options' zero values).
export const DefaultMaxDispatches = 200;
export const DefaultTimeoutMs = 30_000;

/** Options bound a run. */
export interface Options {
  /** caps the step dispatches (0 = DefaultMaxDispatches) */
  maxDispatches?: number;
  /** caps the wall time (0 = DefaultTimeoutMs) */
  timeoutMs?: number;
}

/** Event is one timeline entry (JSON keys as Go's tags). */
export interface Event {
  seq: number;
  kind: string;
  step: string;
  round?: number;
  resume?: boolean | null;
  status?: string;
  summary?: string;
  per_owner?: boolean;
  target?: string;
  count?: number | null;
  max?: number | null;
  class?: string;
  park?: string;
  action?: string;
  reason?: string;
}

/** Result is one scenario's run (`pf workflows simulate`'s scenario entry). */
export interface Result {
  name: string;
  file: string;
  auto: string;
  ok: boolean;
  error: string;
  final: string;
  steps: string[];
  rewinds: number;
  timeline: Event[];
  expect: Expect | null;
  mismatches: string[];
}

export const ExpectT: GoType<Expect> = go.struct<Expect>('simulate.Expect', () => [
  go.field('steps', go.slice(go.string), 'omitempty'),
  go.field('final', go.string, 'omitempty'),
  go.field('rewinds', go.ptr(go.int), 'omitempty'),
]);

export const EventT: GoType<Event> = go.struct<Event>('simulate.Event', () => [
  go.field('seq', go.int),
  go.field('kind', go.string),
  go.field('step', go.string),
  go.field('round', go.int, 'omitempty'),
  go.field('resume', go.ptr(go.bool), 'omitempty'),
  go.field('status', go.string, 'omitempty'),
  go.field('summary', go.string, 'omitempty'),
  go.field('per_owner', go.bool, 'omitempty'),
  go.field('target', go.string, 'omitempty'),
  go.field('count', go.ptr(go.int), 'omitempty'),
  go.field('max', go.ptr(go.int), 'omitempty'),
  go.field('class', go.string, 'omitempty'),
  go.field('park', go.string, 'omitempty'),
  go.field('action', go.string, 'omitempty'),
  go.field('reason', go.string, 'omitempty'),
]);

export const ResultT: GoType<Result> = go.struct<Result>('simulate.Result', () => [
  go.field('name', go.string),
  go.field('file', go.string),
  go.field('auto', go.string),
  go.field('ok', go.bool),
  go.field('error', go.string),
  go.field('final', go.string),
  go.field('steps', go.slice(go.string)),
  go.field('rewinds', go.int),
  go.field('timeline', go.slice(EventT)),
  go.field('expect', go.ptr(ExpectT)),
  go.field('mismatches', go.slice(go.string)),
]);

// The park of a step a person does (`by: human`): the step hands its work to that person.
const humanReason = "this step's work is done by a person (by: human)";

/** simWI is the temporary capsule's work item id. */
const simWI = 'wi_simulate';

// The timeline's event kinds.
export const KindStepStart = 'step_start';
export const KindHandoff = 'handoff';
export const KindRewind = 'rewind';
export const KindLandingLock = 'landing_lock';
export const KindSkipped = 'skipped';
export const KindWrap = 'wrap';
export const KindStop = 'stop';

/**
 * Go: Run — runs the scenario sc on the loaded lane (one the loader accepted, read over its shared tree
 * lane.shared): it validates the scenario, then stages the lane into a temporary directory removed when it returns.
 * `signal` is the run's parent (Go's ctx).
 */
export async function run(signal: AbortSignal, lane: Lane, sc: Scenario, opt: Options = {}): Promise<Result> {
  const res: Result = {
    name: sc.name, file: sc.file, auto: sc.auto, ok: false, error: '', final: '', steps: [], rewinds: 0, timeline: [],
    expect: sc.expect, mismatches: [],
  };
  const problems = validate(sc, lane);
  if (problems.length > 0) {
    res.error = 'the scenario is invalid: ' + problems.join('; ');
    return res;
  }
  const maxDispatches = (opt.maxDispatches ?? 0) > 0 ? opt.maxDispatches! : DefaultMaxDispatches;
  const timeoutMs = (opt.timeoutMs ?? 0) > 0 ? opt.timeoutMs! : DefaultTimeoutMs;
  let tmp: string;
  try {
    tmp = await mkdtemp(join(tmpdir(), 'pf-simulate-'));
  } catch (e) {
    res.error = 'the temporary capsule cannot be made: ' + errorText(e);
    return res;
  }
  try {
    let r: SimRun;
    try {
      r = await stage(tmp, lane, sc);
    } catch (e) {
      res.error = 'the lane cannot be staged: ' + errorText(e);
      return res;
    }
    r.max = maxDispatches;
    await r.run(signal, timeoutMs);
    res.timeline = r.events;
    res.timeline.forEach((ev, i) => {
      ev.seq = i + 1;
      switch (ev.kind) {
        case KindStepStart:
          res.steps.push(ev.step);
          break;
        case KindRewind:
          res.rewinds++;
          break;
      }
    });
    res.final = r.final;
    res.error = r.err;
    if (res.error === '') res.mismatches = judge(sc.expect, res);
    res.ok = res.error === '' && res.mismatches.length === 0 && res.final !== FinalLimit;
    if (res.final === FinalLimit && res.error === '') res.error = r.finalReason;
    return res;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Go: judge — every way the run differs from what sc expects. */
function judge(e: Expect | null, res: Result): string[] {
  const out: string[] = [];
  if (e === null) return out;
  if (e.steps !== null && e.steps.join(',') !== res.steps.join(',')) out.push(`steps: want [${e.steps.join(' ')}], got [${res.steps.join(' ')}]`);
  if (e.final !== '' && e.final !== res.final) out.push(`final: want ${e.final}, got ${res.final}`);
  if (e.rewinds !== null && Number(e.rewinds) !== res.rewinds) out.push(`rewinds: want ${e.rewinds}, got ${res.rewinds}`);
  return out;
}

/**
 * SimRun is one scenario's run state (Go: run): the temporary capsule, the driver, the stub's script cursors and
 * the timeline. Go guards it with a mutex across the driver's and the stub's goroutines; here every section between
 * two awaits is already exclusive (one event loop).
 */
class SimRun {
  lane: Lane;
  wf: Workflow;
  sc: Scenario;
  capsule: string;
  bundle: string;
  max = 0;

  d: DriverCore | null = null;
  ac: AbortController | null = null;

  events: Event[] = [];
  cursor = new Map<string, number>();
  humanParked = new Set<string>();
  rewindsSeen = 0;
  wrap: Event | null = null;
  dispatches = 0;
  final = '';
  finalStep = '';
  finalReason = '';
  err = '';

  constructor(lane: Lane, wf: Workflow, sc: Scenario, capsuleDir: string, bundle: string) {
    this.lane = lane;
    this.wf = wf;
    this.sc = sc;
    this.capsule = capsuleDir;
    this.bundle = bundle;
  }

  /** this step's project switches (Go's zero ProjectStep when the scenario names none) */
  projectStep(id: string): { skip: boolean; by: string; params: Map<string, string> | null } {
    return this.sc.project.steps?.get(id) ?? { skip: false, by: '', params: null };
  }

  /**
   * Go: (*run).run — drives the workflow to a stop: a terminal or blocked workflow (run resolves) or a bound.
   */
  async run(parent: AbortSignal, timeoutMs: number): Promise<void> {
    const ac = new AbortController();
    this.ac = ac;
    let deadline = false;
    const timer = setTimeout(() => {
      if (ac.signal.aborted) return;
      deadline = true;
      ac.abort(new Error('context deadline exceeded'));
    }, timeoutMs);
    const onParent = (): void => ac.abort(parent.reason);
    if (parent.aborted) ac.abort(parent.reason);
    else parent.addEventListener('abort', onParent, { once: true });
    try {
      await this.drive(ac.signal, timeoutMs, () => deadline);
    } finally {
      clearTimeout(timer);
      parent.removeEventListener('abort', onParent);
      ac.abort();
    }
  }

  private async drive(signal: AbortSignal, timeoutMs: number, deadlineExceeded: () => boolean): Promise<void> {
    const params = new Map<string, Map<string, string>>();
    for (const s of this.lane.steps) {
      if (s.params === null || s.params.size === 0) continue;
      const m = new Map(s.params);
      for (const [k, v] of this.projectStep(s.id).params ?? []) m.set(k, v);
      params.set(s.id, m);
    }
    let d: DriverCore;
    try {
      d = await newDriver({
        wi: { id: simWI, capsuleDir: this.capsule, bundleName: this.lane.name },
        bundleDir: this.bundle,
        spawner: { spawnStep: (sig, sp) => this.spawnStep(sig, sp) },
        log: { append: (wi, kind, body) => this.append(wi, kind, body) },
        relayPollMs: 2,
        intervalLeases: leases,
        forge,
        params: async () => params,
      });
    } catch (e) {
      this.err = 'the driver cannot start: ' + errorText(e);
      return;
    }
    this.d = d;
    let runErr: unknown = null;
    try {
      await runDriver(d, signal);
    } catch (e) {
      runErr = e ?? new Error('driver: stopped with an empty error');
    }
    if (this.err !== '') return; // the run could not go on (its own record failed)
    if (this.final === '' && deadlineExceeded()) {
      this.final = FinalLimit;
      this.finalReason = `the run did not stop within ${gostd.formatDuration(BigInt(timeoutMs) * 1_000_000n)}`;
    }
    if (this.final !== '') {
      this.events.push({ seq: 0, kind: KindStop, step: this.finalStep, status: this.final, reason: this.finalReason });
      return;
    }
    if (this.wrap !== null) this.events.push(this.wrap);
    const ex = snapshot(d);
    const status = ex.workflow_status ?? '';
    if (status === capsule.WorkflowStatusCompleted) {
      this.final = FinalCompleted;
    } else if (status === capsule.WorkflowStatusFailedGate) {
      this.final = FinalFailedGate;
    } else if (status === capsule.WorkflowStatusBlocked && (ex.cancel_requested ?? null) !== null) {
      // the station's blocked close ends such a work item canceled
      this.final = FinalCancelled;
      this.events.push({ seq: 0, kind: KindWrap, step: '', status: FinalCancelled, reason: ex.blocked_reason ?? '' });
    } else if (status === capsule.WorkflowStatusBlocked) {
      this.final = FinalBlocked;
      this.events.push({ seq: 0, kind: KindStop, step: ex.current_step ?? '', status: FinalBlocked, reason: ex.blocked_reason ?? '' });
    } else {
      this.err = `the driver stopped with the workflow ${status} at step ${ex.current_step ?? ''}: ${runErr === null ? '<nil>' : errorText(runErr)}`;
    }
  }

  /** Go: stopLocked — records the run's stop at a bound and cancels it. */
  stopLocked(final: string, step: string, reason: string): void {
    if (this.final === '') {
      this.final = final;
      this.finalStep = step;
      this.finalReason = reason;
    }
    this.ac?.abort();
  }

  /**
   * Go: execution — the capsule's execution.json as the driver last persisted it (the recorder runs inside the
   * driver's write, after the rename, so the file is the write's own state); null when unreadable.
   */
  async execution(): Promise<capsule.Execution | null> {
    try {
      return decode(capsule.Execution, await readFile(join(this.capsule, capsule.ExecutionJSON), 'utf8'));
    } catch {
      return null;
    }
  }

  /** Go: recorder.Append — maps the driver's events onto the timeline. */
  async append(_wi: string, kind: string, body: unknown): Promise<void> {
    const b = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const str = (k: string): string => (typeof b[k] === 'string' ? (b[k] as string) : '');
    switch (kind) {
      case 'step_started': {
        const ev: Event = { seq: 0, kind: KindStepStart, step: str('step'), resume: b['resume'] === true };
        const ex = await this.execution();
        if (ex !== null) {
          this.reentries(ex);
          const st = stepOf(ex, ev.step);
          if (st !== null) ev.round = Number(st.round ?? 0);
        }
        this.events.push(ev);
        break;
      }
      case 'step_skipped': {
        const id = str('step');
        let reason = 'skip';
        const s = this.lane.step(id);
        if (s !== null && s.rewindOnly && !this.projectStep(id).skip) reason = 'rewind_only';
        this.events.push({ seq: 0, kind: KindSkipped, step: id, reason });
        break;
      }
      case 'rewind': {
        const ev: Event = { seq: 0, kind: KindRewind, step: str('gate'), target: str('target'), max: this.wf.maxRewinds };
        const ex = await this.execution();
        if (ex !== null) {
          const recs = ex.rewind_stats?.rewinds ?? [];
          ev.count = agentRewindCount(recs);
          if (recs.length > 0) ev.class = recs[recs.length - 1]!.class ?? '';
          this.rewindsSeen = recs.length;
        }
        this.events.push(ev);
        break;
      }
      case EvLeaseGranted: {
        const ex = await this.execution();
        if (ex !== null) this.reentries(ex); // a re-entry lands before the interval's lock is taken again
        this.events.push({ seq: 0, kind: KindLandingLock, step: str('step'), action: 'enter' });
        break;
      }
      case EvLeaseReleased: {
        const ex = await this.execution();
        this.events.push({ seq: 0, kind: KindLandingLock, step: ex?.current_step ?? '', action: 'exit', reason: str('reason') });
        break;
      }
      case 'terminal':
        // held until the run ends: the driver releases the landing lock after a gate's terminal verdict, and the
        // wrap stays the last event
        this.wrap = { seq: 0, kind: KindWrap, step: '', status: str('status') };
        break;
    }
  }

  /**
   * Go: reentries — adds the rewinds ex records that no driver event announced (a landing-lock re-entry: the
   * interval re-run from its enter step, charged to no budget) before
   * the lock grant or step start that follows them. A gate FAIL's rewind is announced by the driver's own rewind
   * event, which lands in the same write as the record, before either.
   */
  reentries(ex: capsule.Execution): void {
    const recs = ex.rewind_stats?.rewinds ?? [];
    const seen = this.rewindsSeen;
    this.rewindsSeen = recs.length;
    for (let i = seen; i < recs.length; i++) {
      const rec = recs[i]!;
      this.events.push({
        seq: 0, kind: KindRewind, step: '', target: rec.to_step ?? '', count: agentRewindCount(recs.slice(0, i + 1)), max: this.wf.maxRewinds,
        class: rec.class ?? '', reason: rec.reason ?? '',
      });
    }
  }

  /**
   * Go: stubSpawner.SpawnStep — the in-process stub step agent: each dispatch takes the step's next scripted
   * outcome (done past the list), or — the first dispatch of a step a person does — parks it for that person.
   */
  async spawnStep(_signal: AbortSignal, sp: driver.StepSpawn): Promise<driver.StepRun> {
    const id = sp.stepID ?? '';
    this.dispatches++;
    if (this.dispatches > this.max) {
      // the refused dispatch never runs: its step start (the driver's write just before this spawn) leaves the timeline
      const last = this.events[this.events.length - 1];
      if (last !== undefined && last.kind === KindStepStart && last.step === id) this.events.pop();
      this.stopLocked(FinalLimit, id, `the run reached ${this.max} dispatches without a stop`);
      throw new Error('simulate: the dispatch bound is reached');
    }
    if (this.projectStep(id).by === 'human' && !this.humanParked.has(id)) {
      this.humanParked.add(id);
      return new StubRun(sp, { kind: OutcomeBlocked, text: humanReason }, this, ParkHumanGate);
    }
    let o: Outcome = { kind: OutcomeDone, text: '' };
    const list = this.sc.script?.get(id) ?? [];
    const at = this.cursor.get(id) ?? 0;
    if (at < list.length) {
      o = list[at]!;
      this.cursor.set(id, at + 1);
    }
    return new StubRun(sp, o, this, '');
  }
}

/** Go: stubRun — one stub dispatch. */
class StubRun implements driver.StepRun {
  readonly #sp: driver.StepSpawn;
  readonly #o: Outcome;
  readonly #r: SimRun;
  /** the park kind a blocked hand-off names ("" = the default) */
  readonly #park: string;

  constructor(sp: driver.StepSpawn, o: Outcome, r: SimRun, park: string) {
    this.#sp = sp;
    this.#o = o;
    this.#r = r;
    this.#park = park;
  }

  async wait(_signal: AbortSignal): Promise<driver.StepResult> {
    const o = this.#o;
    switch (o.kind) {
      case OutcomeFail:
        return this.#handoff({ status: StatusFail, reason: o.text });
      case OutcomeFixup:
        return this.#handoff({ status: StatusFixup, reason: o.text });
      case OutcomeBlocked:
        return this.#handoff(this.#park === '' ? { status: StatusBlocked, reason: o.text } : { status: StatusBlocked, reason: o.text, park: this.#park });
    }
    return this.#handoff({ status: StatusDone, reason: o.text });
  }

  /** Go: handoff — records the dispatch's hand-off and answers it as the call ledger's accepted hand-off would reach the driver. */
  #handoff(h: Handoff): driver.StepResult {
    const stepID = this.#sp.stepID ?? '';
    const ev: Event = { seq: 0, kind: KindHandoff, step: stepID, status: h.status, summary: h.reason ?? '', per_owner: (h.per_owner ?? '') !== '' };
    if ((h.park ?? '') !== '') ev.park = h.park;
    this.#r.events.push(ev);
    return {
      wiID: simWI, stepID, spawnN: this.#sp.spawnN ?? 0, outcome: '' as RoutedOutcome, output: null, blocker: null, intent: null,
      submittedAt: new Date(), handoff: h, handoffCall: 0,
    };
  }

  async terminate(_boundMs: number): Promise<void> {}
}

/** Go: leases — the landing-lock manager of the temporary capsule: every hold is granted at once and never lost (no server, no repository). */
const leases: driver.IntervalLeases = {
  async hold(): Promise<driver.IntervalLease> {
    return { err: () => null, check: async () => {}, release: () => {} };
  },
};

/** Go: forge — the forge binding of the temporary capsule: it has no task repository, so a merge lock names no key and is free at once. */
const forge: driver.Forge = {
  commandEnv: () => [],
  lockRepo: async () => () => {},
};

/**
 * Go: stage — lays the temporary capsule out under tmp (the lane copied to workflows/<lane> beside a read-only link
 * to its shared tree — the claim's snapshot layout — and runtime-state/ holding the scenario's work item, skipped
 * steps and step modes) and answers the run over it.
 */
async function stage(tmp: string, lane: Lane, sc: Scenario): Promise<SimRun> {
  const wfDir = join(tmp, capsule.DirWorkflows);
  const bundle = join(wfDir, lane.name);
  await copyLane(lane.dir, bundle);
  await symlink(resolve(lane.shared), join(wfDir, SharedDir));
  const capsuleDir = join(tmp, 'capsule');
  await mkdir(join(capsuleDir, capsule.DirRuntimeState), { recursive: true, mode: 0o755 });
  const attrs = sc.workItem.attrs === null ? null : Object.fromEntries(sc.workItem.attrs);
  const doc: capsule.WorkItemDoc = {
    id: simWI, project: 'simulate', goal: sc.workItem.goal, content: sc.workItem.body, labels: [], priority: 'normal', bundle_name: lane.name, attrs,
  };
  const skips: string[] = [];
  const modes = new Map<string, string>();
  for (const s of lane.steps) {
    const ps = sc.project.steps?.get(s.id);
    if (ps?.skip) skips.push(s.id);
    if (ps !== undefined && ps.by !== '') modes.set(s.id, ps.by);
  }
  const files: [string, string][] = [
    [capsule.WorkItemJSON, marshal(capsule.WorkItemDoc, doc)],
    [capsule.SkippedStepsJSON, marshal(go.slice(go.string), skips)],
    [capsule.StepModesJSON, marshal(go.map(go.string), modes)],
  ];
  for (const [rel, blob] of files) await writeFile(join(capsuleDir, rel), blob, { mode: 0o644 });
  const wf = await loadWorkflow(bundle);
  return new SimRun(lane, wf, sc, capsuleDir, bundle);
}

/** Go: copyLane — copies the regular files of the lane directory src to dst (a symlink is never followed nor copied; filepath.Walk's lexical order). */
async function copyLane(src: string, dst: string): Promise<void> {
  const walk = async (p: string): Promise<void> => {
    const info = await lstat(p);
    const target = join(dst, relative(src, p));
    if (info.isDirectory()) {
      await mkdir(target, { recursive: true, mode: 0o755 });
      for (const n of (await readdir(p)).sort()) await walk(join(p, n));
      return;
    }
    if (!info.isFile()) return;
    await writeFile(target, await readFile(p));
  };
  await walk(src);
}
