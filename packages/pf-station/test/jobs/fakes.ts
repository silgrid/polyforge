// fakes.ts — the job routes' test bench (polyforge#286 dev.29 E2): a fake RuntimeFacade, AIHub, queue and observe
// lane behind a real Router with registerJobs, and a working JobsEngine stand-in until D1d/D2d/D2b deliver theirs.
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { basename, dirname } from 'node:path';
import { readStepOverrides } from '../../../execution/src/capsule/index.ts';
import * as wfLane from '@polyforge/pf-core/workflow';
import { applyAspectAt, mutateOverlay } from '../../../workspace/index.ts';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import type { api, protocol } from '../../../contract/index.ts';
import type * as capsule from '../../../execution/src/capsule/index.ts';
import { appendAsk } from '../../../execution/src/capsule/index.ts';
import { PfError, asPfError } from '@polyforge/kernel';
import { AihubError } from '@polyforge/hub';
import type { runtime } from '@polyforge/pf-engine/seams';
import type { Wake } from '@polyforge/pf-engine/driver/interact';
import { TokenRegistry, type Claims } from '../../../identity/src/index.ts';
import { DEFAULT_PROFILE, Router, type Hub, type Identity } from '../../../../apps/station/src/routes/index.ts';
import { identify } from '../../../../apps/station/src/guard/index.ts';
import {
  registerJobs,
  type JobsHubContext,
  type JobsDeps,
  type JobsEngine,
  type JobsQueue,
  type QueueEntry,
  type SubmitWait,
} from '../../src/jobs/index.ts';

export const T = { timeout: 10_000 };

export const dec = (b: Uint8Array): string => Buffer.from(b).toString('utf8');
export const json = (r: EngineResponse): any => JSON.parse(dec(r.body));

/** A JobInfo with Go's zero values but the fields given. */
export function jobInfo(init: Partial<runtime.JobInfo> & { workItem: string }): runtime.JobInfo {
  return {
    project: '',
    slug: '',
    sessionFingerprint: '',
    state: 'running',
    stopReason: '',
    capsuleDir: '',
    git: {} as runtime.JobInfo['git'],
    sessionID: '',
    spawnN: 0,
    transcript: '',
    bundleName: '',
    agent: null,
    agentPID: 0,
    agentStartedAt: '',
    origin: null,
    pauseSettled: false,
    ...init,
  };
}

/** A RuntimeFacade whose answers the test sets; every call is recorded. */
export class FakeRuntime implements runtime.RuntimeFacade {
  jobs = new Map<string, runtime.JobInfo>();
  aliases = new Map<string, string>();
  busySet = new Set<string>();
  calls: { name: string; args: unknown[] }[] = [];
  startImpl: (wi: string, opts: runtime.StartOpts) => Promise<runtime.StartOutcome | void> = async () => {};
  settledImpl: (wi: string) => Promise<void> = async () => {};
  stopImpl: (wi: string, reason: string) => Promise<void> = async () => {};
  resumePausedImpl: (wi: string) => Promise<string> = async () => 'attached';
  stageAdoptImpl: (item: api.WorkItem, bundle: string) => Promise<runtime.AdoptInfo> = async () => {
    throw new Error('stageAdopt not set');
  };
  loadWorkspaceImpl: (project: string) => Promise<import('../../../workspace/src/index.ts').WorkspaceConfig | null> = async () => null;
  checkBundleImpl: (wi: string, project: string, bundle: string) => Promise<void> = async () => {};
  applyImpl: (wi: string, ch: runtime.OverrideChange) => Promise<runtime.OverrideOutcome> = async () => {
    throw new Error('applyStepOverride not set');
  };
  answerHandles = new Map<string, runtime.DriverAnswerFace>();
  pending = new Map<string, Map<string, capsule.StepOverride>>();
  manual = new Map<string, string[]>();
  catalog: Map<string, string[]> | null = null;

  #note(name: string, ...args: unknown[]): void {
    this.calls.push({ name, args });
  }
  called(name: string): unknown[][] {
    return this.calls.filter((c) => c.name === name).map((c) => c.args);
  }
  info(wi: string): runtime.JobInfo | null {
    return this.jobs.get(wi) ?? null;
  }
  list(): runtime.JobInfo[] {
    return [...this.jobs.values()];
  }
  async persist(): Promise<void> {}
  async taskModels(): Promise<[string[], string]> {
    return [[], ''];
  }
  stageAdopt(_signal: AbortSignal, item: api.WorkItem, bundle: string): Promise<runtime.AdoptInfo> {
    this.#note('stageAdopt', item, bundle);
    return this.stageAdoptImpl(item, bundle);
  }
  async drain(): Promise<void> {}
  idle(): boolean {
    return this.busySet.size === 0;
  }
  busy(wi: string): boolean {
    return this.busySet.has(wi);
  }
  async run(): Promise<void> {}
  close(): void {}
  noteAlias(alias: string, canonical: string): void {
    this.#note('noteAlias', alias, canonical);
    if (alias !== canonical) this.aliases.set(alias, canonical);
  }
  resolve(id: string): string {
    if (this.jobs.has(id)) return id;
    return this.aliases.get(id) ?? '';
  }
  canonicalID(wi: string): string {
    return this.resolve(wi) || wi;
  }
  async start(signal: AbortSignal, wi: string, opts: runtime.StartOpts): Promise<runtime.StartOutcome> {
    this.#note('start', signal, wi, opts);
    return (await this.startImpl(wi, opts)) ?? 'claimed';
  }
  settled(signal: AbortSignal, wi: string): Promise<void> {
    this.#note('settled', signal, wi);
    return this.settledImpl(wi);
  }
  loadWorkspace(project: string) {
    this.#note('loadWorkspace', project);
    return this.loadWorkspaceImpl(project);
  }
  checkBundle(wi: string, project: string, bundle: string): Promise<void> {
    this.#note('checkBundle', wi, project, bundle);
    return this.checkBundleImpl(wi, project, bundle);
  }
  async refusedBundles(): Promise<Map<string, Error>> {
    return new Map();
  }
  stop(_signal: AbortSignal, wi: string, reason: string): Promise<void> {
    this.#note('stop', wi, reason);
    return this.stopImpl(wi, reason);
  }
  driverAnswerHandle(wi: string): runtime.DriverAnswerFace | null {
    return this.answerHandles.get(wi) ?? null;
  }
  async saveTaskWIP(): Promise<void> {}
  async restart(): Promise<void> {}
  resumePaused(signal: AbortSignal, wi: string): Promise<string> {
    this.#note('resumePaused', signal, wi);
    return this.resumePausedImpl(wi);
  }
  async reverifyHeld(): Promise<number> {
    return 0;
  }
  applyStepOverride(_signal: AbortSignal, wi: string, ch: runtime.OverrideChange): Promise<runtime.OverrideOutcome> {
    this.#note('applyStepOverride', wi, ch);
    return this.applyImpl(wi, ch);
  }
  async pendingStepOverrides(wi: string): Promise<Map<string, capsule.StepOverride> | null> {
    return this.pending.get(wi) ?? null;
  }
  async manualModels(wi: string): Promise<string[] | null> {
    return this.manual.get(wi) ?? null;
  }
  stepTiersCatalog(): Map<string, string[]> | null {
    return this.catalog;
  }
}

/** The AIHub face: work items by id or slug, raw GETs by path, attrs writes recorded. */
export class FakeHub {
  items = new Map<string, api.WorkItem>();
  raw = new Map<string, unknown>();
  /** getWorkItem answers this error for every id (a transport loss or a typed refusal) */
  failWith: Error | null = null;
  attrsWrites: { id: string; req: api.AttrsWriteRequest }[] = [];
  /** the status writeAttrs answers (default: the item's) */
  attrsAnswerStatus: string | null = null;
  gets: string[] = [];

  put(item: Partial<api.WorkItem> & { id: string }): api.WorkItem {
    const w = { project: '', status: 'ready', bundle_name: null, attrs: null, ...item } as api.WorkItem;
    this.items.set(w.id, w);
    return w;
  }
  async getWorkItem(idOrSlug: string): Promise<api.WorkItem> {
    this.gets.push(idOrSlug);
    if (this.failWith) throw this.failWith;
    for (const w of this.items.values()) if (w.id === idOrSlug || (w.slug && w.slug === idOrSlug)) return structuredClone(w);
    throw new AihubError('CORE-404', `work item ${idOrSlug} not found`);
  }
  async writeAttrs(id: string, req: api.AttrsWriteRequest): Promise<api.WorkItem> {
    this.attrsWrites.push({ id, req });
    const w = this.items.get(id);
    if (!w) throw new AihubError('CORE-404', `work item ${id} not found`);
    const attrs = { ...((w.attrs as Record<string, unknown> | null | undefined) ?? {}) };
    const text = req.value instanceof Object && 'text' in (req.value as object) ? (req.value as { text: string }).text : JSON.stringify(req.value);
    const v = JSON.parse(text);
    if (v === null) delete attrs[req.key];
    else attrs[req.key] = v;
    w.attrs = attrs as api.WorkItem['attrs'];
    const out = structuredClone(w);
    if (this.attrsAnswerStatus !== null) out.status = this.attrsAnswerStatus;
    return out;
  }
  async doRaw(method: string, path: string): Promise<Buffer | null> {
    if (method !== 'GET' || !this.raw.has(path)) throw new AihubError('CORE-404', `no ${method} ${path}`);
    return Buffer.from(JSON.stringify(this.raw.get(path)));
  }
}

/** A submit queue whose dispatch the test scripts: by default it takes nothing (entries stay pending). */
export class FakeQueue implements JobsQueue {
  pending: QueueEntry[] = [];
  enqueued: QueueEntry[] = [];
  waits = new Map<string, { w: SubmitWait; settle: (v: unknown) => void; abandoned: boolean }>();
  enqueueErr: Error | null = null;
  /** what dispatch does with each pending entry: 'keep' leaves it, else it is taken and settled with the value */
  onDispatch: (e: QueueEntry) => 'keep' | { outcome: unknown } | 'hold' = () => 'keep';

  isPending(wi: string): boolean {
    return this.pending.some((e) => e.workItemID === wi);
  }
  async enqueue(e: QueueEntry): Promise<void> {
    if (this.enqueueErr) throw this.enqueueErr;
    this.enqueued.push(e);
    this.pending.push(e);
  }
  armSubmitWait(wi: string): SubmitWait | null {
    if (this.waits.has(wi)) return null;
    let settle!: (v: unknown) => void;
    const outcome = new Promise<unknown>((r) => (settle = r));
    const rec = { w: { outcome, abandon: () => void (rec.abandoned = true) } as SubmitWait, settle, abandoned: false };
    this.waits.set(wi, rec);
    return rec.w;
  }
  dropSubmitWait(wi: string, w: SubmitWait): boolean {
    const rec = this.waits.get(wi);
    if (!rec || rec.w !== w) return false;
    this.waits.delete(wi);
    return true;
  }
  dispatch(): void {
    const keep: QueueEntry[] = [];
    for (const e of this.pending) {
      const what = this.onDispatch(e);
      if (what === 'keep') {
        keep.push(e);
        continue;
      }
      const rec = this.waits.get(e.workItemID);
      this.waits.delete(e.workItemID);
      if (what !== 'hold' && rec) queueMicrotask(() => rec.settle(what.outcome));
    }
    this.pending = keep;
  }
}

/** The observe lane: closes marked and events appended. */
export class FakeObserve {
  closing: string[] = [];
  appended: { wi: string; kind: string; body: unknown }[] = [];
  markClosing(wi: string): void {
    this.closing.push(wi);
  }
  events() {
    return {
      append: async (wi: string, kind: string, body?: unknown) => {
        this.appended.push({ wi, kind, body });
      },
    };
  }
}

/** Go api.PathName. */
function pathName(slug: string, id: string): string {
  return /^[a-z0-9][a-z0-9_-]{0,39}#[0-9]+$/.test(slug) ? slug.replace('#', '-') : id;
}

/** A working JobsEngine until the real one is merged: the parts each test needs, the rest scriptable. */
export function fakeEngine(over: Partial<JobsEngine> = {}): JobsEngine & { wakes: Map<string, Wake>; parked: Error; invalid: Error } {
  const wakes = new Map<string, Wake>();
  const invalid = new Error('invalid owner message');
  const parked = new Error('the workflow is parked');
  const onChain = (err: unknown, s: Error) => {
    for (let e = err; e instanceof Error; e = e.cause) if (e === s) return true;
    return false;
  };
  return {
    wakes,
    parked,
    invalid,
    validateOwnerMessage(text: string) {
      if (text.trim() === '') throw new Error('driver: the message is empty', { cause: invalid });
    },
    isInvalidOwnerMessage: (err) => onChain(err, invalid),
    isParked: (err) => onChain(err, parked),
    async wakeOf(dir) {
      return wakes.get(dir) ?? { kind: 'step', step: 'build', spawn: 1, why: '' };
    },
    async parkedDispatch() {
      return 2;
    },
    cannotStartRefusal: (wi, w) => `${wi} cannot start: ${w.why} — pf answer ${wi} or pf cancel ${wi}`,
    contractBlocked: (reason) => reason.startsWith('contract: '),
    ownerMessageLine: (step, n, text, by, at) => ({ at, kind: 'message', step, spawn: n, text, by: by || 'owner' }) as unknown as capsule.AskLine,
    ownerMessageEvent: (line) => ({ at: line.at, kind: line.kind, step: line.step, text: (line as unknown as { text: string }).text }),
    isClaimDeferred: (err) => asPfError(err)?.code === 'DAEMON-410',
    pathName,
    ...over,
  };
}

/** One Cell of the bench. */
export interface BenchCell extends JobsHubContext {
  rt: FakeRuntime;
  hub: FakeHub & JobsHubContext['hub'];
  queue: FakeQueue;
  obs: FakeObserve;
  state: { shuttingDown: boolean; drain: Error | null; disabled: Error | null; admitting: number; ws: Map<string, string> };
}

export function benchCell(over: Partial<JobsHubContext> = {}): BenchCell {
  const state = { shuttingDown: false, drain: null as Error | null, disabled: null as Error | null, admitting: 0, ws: new Map<string, string>() };
  const run = new AbortController();
  const cell = {
    rt: new FakeRuntime(),
    hub: new FakeHub() as FakeHub & JobsHubContext['hub'],
    machineID: 'mach-1',
    harnessRoot: '',
    workflowsDir: '',
    plan: () => ({
      workspaceFor(project: string) {
        const ws = state.ws.get(project);
        if (ws === undefined) throw new Error(`project ${project} is not mapped`);
        return ws;
      },
    }),
    runSignal: () => run.signal,
    shuttingDown: () => state.shuttingDown,
    drainRefusal: () => state.drain,
    beginAdmit: () => {
      state.admitting++;
      return () => void state.admitting--;
    },
    execDisabledRefusal: () => state.disabled,
    queue: new FakeQueue(),
    obs: new FakeObserve(),
    state,
    ...over,
  } as BenchCell;
  return cell;
}

/** A Router with the job rows over one (default) Cell, a token registry and a call helper. */
export function bench(cell: BenchCell = benchCell(), engine: JobsEngine = fakeEngine(), now?: () => Date) {
  const tokens = new TokenRegistry();
  const router = new Router({
    hubs: {
      resolve(profile: string): Hub {
        if (profile !== DEFAULT_PROFILE) throw new PfError('DAEMON-404', `unknown profile ${profile}`);
        return { profile };
      },
    },
  });
  const deps: JobsDeps = { cell: () => cell, engine, now };
  registerJobs(router, deps);
  async function call(
    method: string,
    path: string,
    body?: unknown,
    opts: { identity?: Identity; headers?: Record<string, string>; raw?: string; bearer?: string; signal?: AbortSignal } = {},
  ): Promise<EngineResponse> {
    let identity = opts.identity ?? { kind: 'user', profile: '' };
    if (opts.bearer !== undefined) {
      try {
        identity = identify(method, path, opts.bearer, undefined, tokens);
      } catch (e) {
        const pe = asPfError(e)!;
        return { status: pe.httpStatus, headers: {}, body: Buffer.from(JSON.stringify(pe.toAPIError()) + '\n') };
      }
    }
    const text = opts.raw ?? (body === undefined ? '' : JSON.stringify(body));
    return router.dispatch({ method, path, body: Buffer.from(text), headers: opts.headers ?? {}, signal: opts.signal }, identity);
  }
  function mint(claims: Partial<Claims> & { kind: 'step' | 'task' }): string {
    return tokens.mint({ cell: DEFAULT_PROFILE, wi: 'wi_1', step: 'build', round: 1, spawnN: 1, ...claims });
  }
  return { router, cell, engine, call, mint, tokens };
}

/** A temp dir removed after the test. */
export async function tempDir(t: { after(fn: () => Promise<void> | void): void }): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'pf-e2-'));
  t.after(() => rm(d, { recursive: true, force: true }));
  return d;
}

/** Writes a capsule's files: capsule.json, execution.json and, optionally, a lane snapshot's workflow.yaml. */
export async function writeCapsule(
  dir: string,
  opts: { bundle?: string; project?: string; exec?: unknown; workflowYaml?: string; files?: Record<string, string> } = {},
): Promise<void> {
  await mkdir(join(dir, 'runtime-state'), { recursive: true });
  await writeFile(join(dir, 'capsule.json'), JSON.stringify({ work_item_id: 'wi_1', bundle_name: opts.bundle ?? 'lane1', project: opts.project ?? 'proj' }));
  if (opts.exec !== undefined) await writeFile(join(dir, 'runtime-state', 'execution.json'), JSON.stringify(opts.exec));
  if (opts.workflowYaml !== undefined) {
    const ld = join(dir, 'workflows', opts.bundle ?? 'lane1');
    await mkdir(ld, { recursive: true });
    await writeFile(join(ld, 'workflow.yaml'), opts.workflowYaml);
  }
  for (const [rel, text] of Object.entries(opts.files ?? {})) {
    await mkdir(join(dir, rel, '..'), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
}

export { appendAsk };
export type { protocol };

// ---------------------------------------------------------------------------
// The step-overlay fixtures of overrides*.test.ts — Go: common/workflow/workflowtest.WriteLane and the ovFixture of
// daemon/overrides_test.go over this bench.

/**
 * Go workflowtest.WriteLane: <root>/<name>/workflow.yaml (the contract header, then front) and a minimal definition
 * for every step the loader finds missing; throws on any other contract defect. Answers the lane dir.
 */
export function writeLane(root: string, name: string, front: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, wfLane.WorkflowFile), `contract: ${wfLane.ContractVersion}\nname: ${name}\ndescription: test lane ${name}\n` + front);
  const { lane, errors } = wfLane.load(dir);
  for (const e of errors) {
    if (e.code !== wfLane.CodeDefinitionMissing) continue;
    const id = basename(e.file).replace(/\.md$/, '');
    const vars = [...(lane?.step(id)?.vars?.keys() ?? [])].sort();
    let body = `---\nname: ${id}\ndescription: test definition ${id}\n---\n\nRun ${id}.\n`;
    for (const v of vars) body += `{{${v}}}\n`;
    mkdirSync(dirname(e.file), { recursive: true });
    writeFileSync(e.file, body);
  }
  const left = wfLane.load(dir).errors;
  if (left.length > 0) throw new Error(`workflowtest: lane ${dir} is not contract-valid: ${JSON.stringify(left)}`);
  return dir;
}

/** Go ovLane: build → review (gate) → merge (skippable tail, wrap attr). */
export const ovLane = `max_rewinds: 3
steps:
  - id: build
  - id: review
    gate: true
    on_fail: { target: build }
  - id: merge
    skippable: true
    wrap_attrs: [rec]
`;

/** Go w79Lane: build and review declare params, merge declares none. */
export const w79Lane = `max_rewinds: 3
steps:
  - id: build
    params:
      image: base-img
  - id: review
    gate: true
    on_fail: { target: build }
    params:
      image: base-img
      flag: ""
  - id: merge
    skippable: true
`;

/** The fixture's step-agent models.json (provider ovtest, models m-ok and m-two). */
export const ovModelsJSON = `{"providers":{"ovtest":{"baseUrl":"http://localhost:1","api":"openai-completions","models":[{"id":"m-ok"},{"id":"m-two"}]}}}`;

/** A clock that moves one second per reading (the overlay's aspect times must order). */
export function tickingClock(start = '2026-12-01T00:00:00Z'): () => Date {
  let t = Date.parse(start);
  return () => new Date((t += 1000));
}

const pausedNote = "recorded in the kept scene, not published: it governs this machine's resume, whose own publishes carry it into the capsule chain";
const blockedNote = 'recorded locally; it lands with the next claim of the work item here (pf answer), which carries it into the fresh capsule';

/**
 * The runtime's overlay turn as the routes see it (D1a stepoverrides.ts applyStepOverrideTurn, without its git push,
 * its events and its pending file): a running job's change lands in its capsule overlay (published), a paused one's
 * there unpublished, and a work item no job holds lands in rt.pending — a clear also reaching the chain or param the
 * sealed scene (ch.sealedDir) carries. now stamps every aspect.
 */
export function landOverrides(rt: FakeRuntime, now: () => Date): void {
  rt.applyImpl = async (wi, ch) => {
    const ji = rt.info(wi);
    if (ji !== null) {
      const { changed, entry } = await mutateOverlay(ji.capsuleDir, ch, now);
      const paused = ji.state === 'paused';
      return { posture: ji.state, changed, published: changed && !paused, note: changed && paused ? pausedNote : '', entry };
    }
    const step = ch.step ?? '';
    let sealed = false;
    if ((ch.clearModels || (ch.clearParam ?? '') !== '') && (ch.sealedDir ?? '') !== '') {
      const e = (await readStepOverrides(ch.sealedDir!)).steps?.[step] ?? null;
      if (e !== null) sealed = ch.clearModels ? e.models !== undefined && e.models !== null : !!e.params?.[ch.clearParam!] && !e.params[ch.clearParam!]!.cleared;
    }
    const cur: Record<string, capsule.StepOverride | null> = Object.fromEntries(rt.pending.get(wi) ?? []);
    const res = applyAspectAt(cur, ch, true, sealed, now);
    if (res.changed) rt.pending.set(wi, new Map(Object.entries(cur).filter((kv): kv is [string, capsule.StepOverride] => kv[1] !== null)));
    return { posture: 'parked', changed: res.changed, published: false, note: res.changed ? blockedNote : '', entry: res.entry };
  };
}

/** One step's execution entry the fixture writes. */
export interface OvExecStep {
  status: string;
  round?: number;
  candidate?: string;
}

/** Go ovFixture: a work item running on the bench's Cell, its capsule under the project's workspace. */
export interface OvFixture {
  cell: BenchCell;
  b: ReturnType<typeof bench>;
  wi: string;
  bundle: string;
  ws: string;
  capDir: string;
  now: () => Date;
  /** Go writeExec: the capsule's execution record */
  writeExec(steps: Record<string, OvExecStep>, current: string): Promise<void>;
  /** POST /jobs/{wi}/overrides: the status and the decoded answer */
  post(req: protocol.OverrideWriteRequest, opts?: { wi?: string; bearer?: string }): Promise<{ status: number; body: any }>;
  /** GET /jobs/{wi}/overrides */
  view(wi?: string): Promise<{ status: number; body: any }>;
  /** the view's row of step id (throws when the view refuses or has no such row) */
  row(id: string): Promise<protocol.OverrideStepView>;
  /** the capsule's overlay record (Go readOverlay) */
  overlay(): Promise<capsule.StepOverrides>;
  /** whether the capsule holds an overlay file at all */
  hasOverlay(): Promise<boolean>;
  /** the job's state moves (Go: pf pause → the retained paused record) */
  pause(): void;
  /** the job is dropped and aihub says status (Go: rt.Stop with the blocked or wrapped finish) */
  close(status: string): void;
}

/**
 * Go newOverrideFixture: the lane front (default ovLane) as the capsule's lane snapshot, its capsule.json (project
 * proj) and an execution record (build in_progress — the current step —, review and merge pending), the Cell's
 * step-agent models.json, the job running, and the runtime turn landOverrides answers.
 */
export async function ovFixture(
  t: { after(fn: () => Promise<void> | void): void },
  wi: string,
  opts: { front?: string; catalog?: Record<string, string[]> } = {},
): Promise<OvFixture> {
  const root = await tempDir(t);
  const ws = join(root, 'ws');
  const capDir = join(ws, 'capsules', wi);
  const harnessRoot = join(root, 'harness');
  const bundle = 'ov-lane';
  await mkdir(join(harnessRoot, 'step-agent'), { recursive: true });
  await writeFile(join(harnessRoot, 'step-agent', 'models.json'), ovModelsJSON);
  writeLane(join(capDir, 'workflows'), bundle, opts.front ?? ovLane);
  await writeFile(join(capDir, 'capsule.json'), JSON.stringify({ work_item_id: wi, project: 'proj', bundle_name: bundle }));
  const cell = benchCell({ harnessRoot });
  cell.state.ws.set('proj', ws);
  if (opts.catalog) cell.rt.catalog = new Map(Object.entries(opts.catalog));
  cell.rt.jobs.set(wi, jobInfo({ workItem: wi, project: 'proj', state: 'running', capsuleDir: capDir, bundleName: bundle }));
  const now = tickingClock();
  landOverrides(cell.rt, now);
  const b = bench(cell);
  const f: OvFixture = {
    cell,
    b,
    wi,
    bundle,
    ws,
    capDir,
    now,
    async writeExec(steps, current) {
      await mkdir(join(capDir, 'runtime-state'), { recursive: true });
      await writeFile(
        join(capDir, 'runtime-state', 'execution.json'),
        JSON.stringify({ work_item_id: wi, workflow_status: 'running', current_step: current, steps }),
      );
    },
    async post(req, o = {}) {
      const r = await b.call('POST', `/jobs/${o.wi ?? wi}/overrides`, req, o.bearer === undefined ? {} : { bearer: o.bearer });
      return { status: r.status, body: json(r) };
    },
    async view(id = wi) {
      const r = await b.call('GET', `/jobs/${id}/overrides`);
      return { status: r.status, body: json(r) };
    },
    async row(id) {
      const v = await f.view();
      if (v.status !== 200) throw new Error(`view: ${v.status} ${JSON.stringify(v.body)}`);
      const row = (v.body.steps as protocol.OverrideStepView[]).find((s) => s.id === id);
      if (row === undefined) throw new Error(`the view has no ${id} row: ${JSON.stringify(v.body.steps)}`);
      return row;
    },
    overlay: () => readStepOverrides(capDir),
    async hasOverlay() {
      try {
        await stat(join(capDir, 'runtime-state', 'step-overrides.json'));
        return true;
      } catch {
        return false;
      }
    },
    pause() {
      cell.rt.jobs.get(wi)!.state = 'paused';
    },
    close(status) {
      cell.rt.jobs.delete(wi);
      cell.hub.put({ id: wi, project: 'proj', status });
    },
  };
  await f.writeExec({ build: { status: 'in_progress', round: 1, candidate: 'pi:ovtest/m-build' }, review: { status: 'pending' }, merge: { status: 'pending' } }, 'build');
  return f;
}
