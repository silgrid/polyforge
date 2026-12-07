// helpers.ts — the runtime-core tests' rig (polyforge#286 dev.29 D1d). A port of the Go runtime package's
// testhelpers_test.go fakes: the in-memory v1.5 session hub (fakeHub), a scripted engine (a derivation is one
// fake handle), plus what the TS split needs on top — a recovery Lifecycle standing in for D1e (recover.go's
// startEngine/killAgentTree/parkClose and restart.go's fence, minimal and Go-shaped) and the scene/git seams
// standing in for D1f's capsule scene (a directory, no git).

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Plan } from '@polyforge/pf-core/config';
import { ERROR_CODES, type api, type protocol } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import type { CommitPushResult, Opts as GitOpts } from '@polyforge/pf-engine/gitops';
import {
  StateClaiming, StateRunning, jobOf, persistLog, type Config, type JobCore,
} from '@polyforge/pf-engine/runtime/state';
import type { runtime as seams } from '@polyforge/pf-engine/seams';
import { Queue } from '@polyforge/pf-engine/supervise';
import {
  EventCloseParked, closeParkedError, coreSeams, dropJob, errEngineStopped, newJob, newRuntime, post,
  sessionFingerprint, sessionPathFor, stopped, tap, type Lifecycle, type Runtime,
} from '@polyforge/pf-engine/runtime/core';

// ---------------------------------------------------------------------------
// gates: one parked async call, released by the test

export class Gate {
  #entered = Promise.withResolvers<void>();
  #release = Promise.withResolvers<void>();
  #didEnter = false;
  #open = false;
  /** the call side: marks entered and waits for the release */
  async pass(signal?: AbortSignal | null): Promise<void> {
    if (!this.#didEnter) {
      this.#didEnter = true;
      this.#entered.resolve();
    }
    if (this.#open) return;
    if (!signal) return this.#release.promise;
    if (signal.aborted) throw signal.reason;
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      void this.#release.promise.then(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  }
  entered(): Promise<void> {
    return this.#entered.promise;
  }
  get didEnter(): boolean {
    return this.#didEnter;
  }
  open(): void {
    this.#open = true;
    this.#release.resolve();
  }
}

/** Resolves once p settles or rejects after ms (a test's bound on one wait). */
export async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new Error(`${what}: not settled within ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(t);
  }
}

/** Whether p is still pending after a few event-loop turns. */
export async function pending(p: Promise<unknown>, ms = 30): Promise<boolean> {
  let done = false;
  p.then(
    () => (done = true),
    () => (done = true),
  );
  await sleep(ms);
  return !done;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls cond every 5 ms up to ms. */
export async function waitFor(cond: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`${what}: not reached within ${ms}ms`);
    await sleep(5);
  }
}

// ---------------------------------------------------------------------------
// fake aihub (testhelpers_test.go:41 fakeHub)

export interface ClaimFault {
  err: Error;
  afterCommit: boolean;
}

export class FakeHub implements seams.Aihub {
  status = new Map<string, string>();
  held = new Map<string, string>();
  cleanPause = new Map<string, boolean>();
  lookupErr = new Map<string, Error>();
  claims: api.SessionClaimRequest[] = [];
  attaches: api.SessionAttachRequest[] = [];
  ends: api.SessionEndRequest[] = [];
  endWIs: string[] = [];
  probes: string[] = [];
  verifies = new Map<string, number>();
  end = new Map<string, Error>();
  repos: api.ProjectRepo[] | null = null;
  canonical = new Map<string, string>();
  items = new Map<string, api.WorkItem>();
  claimFaults: ClaimFault[] = [];
  gates = new Map<string, Gate>();
  machine = new Map<string, string>();
  seals = new Map<string, { sealed_head: string; sealed_machine: string }>();
  bundle = 'demo-bundle';
  /** every hub call in order: "<kind> <wi>" */
  log: string[] = [];

  /** hangCall: parks kind calls of wi (canonical) until the gate opens. */
  hangCall(kind: string, wi: string): Gate {
    const g = new Gate();
    this.gates.set(kind + ':' + wi, g);
    return g;
  }
  /** hangCallAs: parks kind calls naming exactly this spelling. */
  hangCallAs(kind: string, spelling: string): Gate {
    const g = new Gate();
    this.gates.set('as:' + kind + ':' + spelling, g);
    return g;
  }
  private async park(kind: string, idOrSlug: string): Promise<void> {
    const g = this.gates.get('as:' + kind + ':' + idOrSlug) ?? this.gates.get(kind + ':' + this.canonicalID(idOrSlug));
    if (g) await g.pass();
  }
  hold(wi: string, sessionID: string, status: string): void {
    this.held.set(wi, sessionID);
    if (status !== '') this.status.set(wi, status);
  }
  canonicalID(idOrSlug: string): string {
    return this.canonical.get(idOrSlug) ?? idOrSlug;
  }
  itemFor(id: string): api.WorkItem {
    return { ...(this.items.get(id) ?? workItem(id)) };
  }
  claimResponse(wi: string, sessionID: string): api.SessionClaimResponse {
    const seal = this.seals.get(wi);
    return {
      claim: {
        work_item_id: wi,
        session_fingerprint: sessionFingerprint(sessionID),
        machine_id: '',
        bundle_name: this.bundle,
        claimed_at: '',
        repos: this.repos,
        sealed_head: seal?.sealed_head ?? '',
        sealed_machine: seal?.sealed_machine ?? '',
      },
      work_item: this.itemFor(wi),
    };
  }
  async sessionClaim(req: api.SessionClaimRequest): Promise<api.SessionClaimResponse> {
    await this.park('claim', req.work_item_id);
    this.log.push('claim ' + req.work_item_id);
    this.claims.push(req);
    const fault = this.claimFaults.shift();
    if (fault && !fault.afterCommit) throw fault.err;
    const id = this.canonicalID(req.work_item_id);
    const cur = this.held.get(id) ?? '';
    if (cur !== '' && cur !== req.session_id) throw new PfError('CORE-409', 'ALREADY_HELD');
    const resp = this.claimResponse(id, req.session_id);
    this.held.set(id, req.session_id);
    this.machine.set(id, req.machine_id);
    this.status.set(id, 'running');
    if (fault) throw fault.err; // committed, answer lost
    return resp;
  }
  forceEnd(wi: string): void {
    const id = this.canonicalID(wi);
    this.held.set(id, '');
    this.status.set(id, 'ready');
    this.cleanPause.set(id, false);
  }
  async sessionAttach(wi: string, req: api.SessionAttachRequest): Promise<api.SessionClaimResponse> {
    await this.park('attach', wi);
    this.log.push('attach ' + wi);
    this.attaches.push(req);
    const id = this.canonicalID(wi);
    const le = this.lookupErr.get(id);
    if (le) throw le;
    if ((this.held.get(id) ?? '') !== req.session_id) throw new PfError('CORE-403', 'STALE_SESSION');
    if (this.status.get(id) !== 'paused' || this.cleanPause.get(id)) throw new PfError('CORE-409', 'NOT_ATTACHABLE');
    this.status.set(id, 'running');
    return this.claimResponse(id, req.session_id);
  }
  async sessionVerify(wi: string, sessionID: string): Promise<api.SessionVerifyResponse> {
    await this.park('verify', wi);
    this.log.push('verify ' + wi);
    const id = this.canonicalID(wi);
    const le = this.lookupErr.get(id);
    if (le) throw le;
    this.verifies.set(id, (this.verifies.get(id) ?? 0) + 1);
    const st = this.status.get(id) || 'running';
    const out: api.SessionVerifyResponse = { work_item_id: id, matches: false, status: st, clean_pause: this.cleanPause.get(id) ?? false };
    const h = this.held.get(id) ?? '';
    if (h === sessionID && sessionID !== '') out.matches = true;
    else if (h !== '') out.current_fingerprint = sessionFingerprint(h);
    return out;
  }
  async sessionEnd(wi: string, req: api.SessionEndRequest): Promise<void> {
    await this.park('end', wi);
    this.log.push('end ' + wi + ' ' + req.status);
    const id = this.canonicalID(wi);
    const le = this.lookupErr.get(id);
    if (le) throw le;
    const ee = this.end.get(id);
    if (ee) throw ee;
    const cur = this.held.get(id) ?? '';
    if (cur !== '' && cur !== req.session_id) throw new PfError('CORE-403', 'STALE_SESSION');
    this.ends.push(req);
    this.endWIs.push(id);
    if (['done', 'failed', 'parked', 'canceled', 'draft'].includes(req.status)) this.held.set(id, '');
    if (req.status === 'parked' && (req.head_sha ?? '') !== '') {
      this.seals.set(id, { sealed_head: req.head_sha ?? '', sealed_machine: this.machine.get(id) ?? '' });
    } else if (req.status !== 'parked' && req.status !== 'wrapping') {
      this.seals.delete(id);
    }
    this.status.set(id, req.status);
  }
  /** run notes per work item id; the seal's marks are logged as 'mark <wi> <note> <state>' */
  notes = new Map<string, api.RunNote[]>();
  async workItemNotes(idOrSlug: string): Promise<api.RunNotesList> {
    return { notes: (this.notes.get(this.canonicalID(idOrSlug)) ?? []).map((n) => ({ ...n })), tickets: [] };
  }
  /** the run summaries written, per work item, in order (kept apart from the call log) */
  readonly summaries = new Map<string, Record<string, any>[]>();
  /** where each summary write fell in the call log (the log's length at the write) */
  readonly summaryLogAt: number[] = [];
  async writeRunSummary(idOrSlug: string, summary: unknown): Promise<api.RunSummaryRecord> {
    const id = this.canonicalID(idOrSlug);
    this.summaryLogAt.push(this.log.length);
    const s = summary as Record<string, any>;
    const list = this.summaries.get(id) ?? [];
    list.push(s);
    this.summaries.set(id, list);
    return { id: 'rsm_' + list.length, work_item_id: id, capsule_id: String(s['capsule']?.id ?? ''), outcome: String(s['outcome']?.status ?? ''), written_at: String(s['written_at'] ?? ''), created: true };
  }
  async markNote(idOrSlug: string, noteID: string, req: api.RunNoteMark): Promise<api.RunNote> {
    await this.park('mark', idOrSlug);
    const n = (this.notes.get(this.canonicalID(idOrSlug)) ?? []).find((x) => x.id === noteID);
    if (!n) throw new PfError('CORE-404', `run note ${noteID}`);
    this.log.push('mark ' + this.canonicalID(idOrSlug) + ' ' + noteID + ' ' + req.state);
    if (!req.only_open || n.state === 'open') n.state = req.state;
    return { ...n };
  }
  async writeAttrs(idOrSlug: string, req: api.AttrsWriteRequest): Promise<api.WorkItem> {
    const id = this.canonicalID(idOrSlug);
    const it = this.items.get(id) ?? workItem(id);
    it.attrs ??= {};
    void req;
    this.items.set(id, it);
    return { ...it };
  }
  async listChildren(parentID: string): Promise<api.WorkItem[] | null> {
    const out = [...this.items.values()].filter((w) => w.parent_id === parentID);
    return out.length === 0 ? null : out;
  }
  async getWorkItem(idOrSlug: string): Promise<api.WorkItem> {
    await this.park('probe', idOrSlug);
    this.log.push('probe ' + idOrSlug);
    this.probes.push(idOrSlug);
    const id = this.canonicalID(idOrSlug);
    const le = this.lookupErr.get(id);
    if (le) throw le;
    const item = this.itemFor(id);
    item.status = this.status.get(id) || 'running';
    return item;
  }
  verifyCount(wi: string): number {
    return this.verifies.get(this.canonicalID(wi)) ?? 0;
  }
  endCount(): number {
    return this.ends.length;
  }
  lastEnd(): api.SessionEndRequest | null {
    return this.ends.at(-1) ?? null;
  }
  claimCount(): number {
    return this.claims.length;
  }
}

/** The fakes' work item: project "proj", no bundle on the probe (api.WorkItem with Go zero values). */
export function workItem(id: string, init: Partial<api.WorkItem> = {}): api.WorkItem {
  return {
    id,
    slug: '',
    seq: 0,
    project_id: '',
    project: 'proj',
    goal: '',
    content: null,
    parent_id: null,
    status: '',
    priority: '',
    milestone: null,
    labels: null,
    attrs: null,
    reporter: '',
    assignee: null,
    waiting_on: null,
    bundle_name: null,
    source: 'human',
    created_at: '',
    updated_at: '',
    closed_at: null,
    ...init,
  };
}

/** A typed hub refusal (api.Error over the wire). */
export function hubErr(code: string, detail: string): PfError {
  return new PfError(code, detail);
}

/** fakeSession (testhelpers_test.go:624): a deterministic 64-hex secret per work item. */
export function fakeSession(wi: string): string {
  return createHash('sha256').update('test-session:' + wi).digest('hex');
}

// ---------------------------------------------------------------------------
// scripted engine: one fake handle per derivation

export class FakeHandle implements seams.AgentHandle {
  #done = false;
  #exit = Promise.withResolvers<void>();
  terminates = 0;
  /** a Run that outlives its bounded teardown: terminate does not end it */
  outlive = false;
  readonly spawnN: number;
  ownerMessages: string[] = [];
  constructor(spawnN: number) {
    this.spawnN = spawnN;
  }
  pid(): number {
    return 0;
  }
  startedAt(): string {
    return '2026-12-04T00:00:00Z';
  }
  alive(): boolean {
    return !this.#done;
  }
  done(): boolean {
    return this.#done;
  }
  exited(): Promise<void> {
    return this.#exit.promise;
  }
  async terminate(_boundMs: number): Promise<void> {
    this.terminates++;
    if (!this.outlive) this.finish();
  }
  /** ends the Run (the old Run exiting by itself) */
  finish(): void {
    this.#done = true;
    this.#exit.resolve();
  }
  async ownerMessage(_signal: AbortSignal, text: string, _by: string): Promise<protocol.OwnerMessageAck> {
    this.ownerMessages.push(text);
    return {} as protocol.OwnerMessageAck;
  }
}

/** The scripted engine: every start records its input and answers a fresh FakeHandle; a gate per wi parks it. */
export class FakeEngine {
  starts: seams.AgentStartInput[] = [];
  handles: FakeHandle[] = [];
  gates = new Map<string, Gate>();
  failWith: Error | null = null;
  /** concurrent starts in flight, and the peak */
  inFlight = 0;
  peak = 0;
  readonly starter: seams.AgentStartFunc = async (signal, input) => {
    this.starts.push(input);
    this.inFlight++;
    this.peak = Math.max(this.peak, this.inFlight);
    try {
      const g = this.gates.get(input.wi ?? '');
      if (g) await g.pass(signal);
      if (this.failWith) throw this.failWith;
      const h = new FakeHandle(input.spawnN ?? 0);
      this.handles.push(h);
      return h;
    } finally {
      this.inFlight--;
    }
  };
}

// ---------------------------------------------------------------------------
// the recovery lane stand-in (D1e's Lifecycle, Go-shaped where runtime.go relies on it)

export interface TestLifecycle extends Lifecycle {
  calls: string[];
  wipSaves: Array<{ wi: string; keep: boolean; chainOK: boolean }>;
}

export function testLifecycle(r: Runtime): TestLifecycle {
  const calls: string[] = [];
  const wipSaves: Array<{ wi: string; keep: boolean; chainOK: boolean }> = [];
  const lc: TestLifecycle = {
    calls,
    wipSaves,
    async recoverCore(_signal, j, cause) {
      calls.push(`recover ${j.wi} ${cause}`);
    },
    // recover.go:286
    async startEngine(signal, j, interruptedCause) {
      calls.push(`startEngine ${j.wi}`);
      j.spawnN = j.spawnN + 1;
      const starter = r.cfg.agentStarter;
      if (!starter) throw new Error('no starter');
      const h = await starter(signal, {
        wi: j.wi,
        project: j.project,
        capsuleDir: j.capsuleDir,
        bundleName: j.bundleName,
        sessionHandle: j.sessionFingerprint,
        spawnN: j.spawnN,
        spawner: r.spawner,
        interruptedCause,
        ownerWait: (waiting) => {
          j.ownerWait = waiting;
        },
      });
      const pid = h.pid() === process.pid ? 0 : h.pid();
      j.agent = h;
      j.agentPID = pid;
      j.agentStartedAt = h.startedAt();
      j.ownerWait = false;
      if (stopped(r, signal)) {
        await lc.killAgentTree(j).catch(() => {});
        throw errEngineStopped;
      }
      return h;
    },
    // recover.go:928 (the driver-handle branch)
    async killAgentTree(j) {
      calls.push(`kill ${j.wi}`);
      const h = j.agent;
      if (h === null) return;
      await h.terminate(10);
      if (!h.done()) throw new Error('agent handle still alive after the teardown wait');
      if (j.agent === h) j.agent = null;
    },
    // recover.go:832
    async parkClose(j, kind, reason, finish) {
      calls.push(`park ${j.wi} ${kind}`);
      const h = j.agent;
      const p = { h: h as seams.AgentHandle, kind };
      j.closePark = p;
      await persistLog(r, j.wi);
      tap(r, j.wi, EventCloseParked, { kind, reason, state: j.state, note: 'parked' });
      if (h !== null) {
        void (async () => {
          while (!h.done()) {
            if (r.signal.aborted) return;
            await sleep(5);
          }
          post(r, j.wi, async () => {
            if (r.signal.aborted || jobOf(r, j.wi) !== j) return;
            const standing = j.closePark === p && j.agent === h;
            if (standing) {
              j.closePark = null;
              await finish();
            }
          });
        })();
      }
      throw closeParkedError(j.wi, kind);
    },
    async saveTaskWIP(j, keep, chainOK) {
      wipSaves.push({ wi: j.wi, keep, chainOK });
    },
    async saveTaskWIPOf() {},
    async restart() {
      calls.push('restart');
    },
    async reconcile(wi) {
      calls.push(`reconcile ${wi}`);
    },
    revalidatePaused() {
      calls.push('revalidatePaused');
    },
    async reverifyHeld() {
      calls.push('reverifyHeld');
      return 0;
    },
    // restart.go:501 (notOurs simplified: the record is dropped)
    async fence(j) {
      if (j.verified) return;
      let v: api.SessionVerifyResponse;
      try {
        v = await r.hub.sessionVerify(j.wi, j.sessionID);
      } catch (err) {
        throw new PfError(
          ERROR_CODES.ErrDaemonHubUnavailable,
          `${j.wi}: the restart has not verified this work item's session yet (aihub: ${(err as Error).message}); nothing was done`,
        );
      }
      if (!v.matches) {
        dropJob(r, j);
        await persistLog(r, j.wi);
        throw new PfError(ERROR_CODES.ErrDaemonConflict, `the session no longer holds ${j.wi} (current holder "${v.current_fingerprint ?? ''}"); the local record was released`);
      }
      j.verified = true;
    },
    parkRefused(j, kind, state, cause) {
      calls.push(`parkRefused ${j.wi} ${kind} ${state}`);
      tap(r, j.wi, kind, { work_item: j.wi, state, error: cause.message });
    },
    async resumePaused() {
      throw new Error('test lifecycle: resumePaused');
    },
    async repeatPause(j) {
      calls.push(`repeatPause ${j.wi}`);
    },
    async syncLiveTranscript() {},
  };
  return lc;
}

// ---------------------------------------------------------------------------
// the scene and capsule git stand-ins (D1f's prepareCapsule/materialize/quarantine, D3b's push)

export interface SceneFake {
  prepared: string[];
  quarantined: string[];
  sealed: string[];
  commits: Array<{ wi: string; message: string }>;
  pushes: string[];
  /** wi → a gate prepareCapsule waits on (a hung clone) */
  cloneGates: Map<string, Gate>;
  /** wi → an error commitPush answers (its err field) */
  pushErr: Map<string, Error>;
  /** wi → a gate commitPush waits on (a hung push) */
  pushGates: Map<string, Gate>;
  /** wi → an error materialize rejects with */
  materializeErr: Map<string, Error>;
  /** wi → an error prepareCapsule rejects with (a failed capsule clone) */
  prepareErr: Map<string, Error>;
  head: string;
}

/** Swaps coreSeams to the fakes; restore() puts the real ones back. */
export function installSceneFake(): SceneFake & { restore: () => void } {
  const saved = { ...coreSeams };
  const f: SceneFake = {
    prepared: [],
    quarantined: [],
    sealed: [],
    commits: [],
    pushes: [],
    cloneGates: new Map(),
    pushErr: new Map(),
    pushGates: new Map(),
    materializeErr: new Map(),
    prepareErr: new Map(),
    head: '0123456789abcdef0123456789abcdef01234567',
  };
  coreSeams.prepareCapsule = async (_r, signal, j) => {
    const g = f.cloneGates.get(j.wi);
    if (g) await g.pass(signal);
    if (signal?.aborted) throw new Error('context canceled');
    const pe = f.prepareErr.get(j.wi);
    if (pe) throw pe;
    await mkdir(j.capsuleDir, { recursive: true });
    f.prepared.push(j.wi);
  };
  coreSeams.adoptStaged = async () => {};
  coreSeams.materialize = async (_r, _h, _signal, j) => {
    const e = f.materializeErr.get(j.wi);
    if (e) throw e;
  };
  coreSeams.quarantineCapsule = async (capsuleDir) => {
    f.quarantined.push(capsuleDir);
    if (await exists(capsuleDir)) await rename(capsuleDir, `${capsuleDir}.quarantined.${Date.now().toString(36)}`);
  };
  coreSeams.quarantinedGitDirs = async () => [];
  coreSeams.sealReadOnly = async (root) => {
    f.sealed.push(root);
  };
  coreSeams.stageCheckedLane = async () => null;
  coreSeams.commitPush = async (_signal: AbortSignal | null, o: GitOpts, message: string): Promise<CommitPushResult> => {
    const g = f.pushGates.get(o.workItemID);
    if (g) await g.pass();
    f.commits.push({ wi: o.workItemID, message });
    const err = f.pushErr.get(o.workItemID) ?? null;
    return { sha: f.head, pushed: err === null, timings: { commitMs: 0, pushMs: 0 }, err };
  };
  coreSeams.push = async (o: GitOpts) => {
    f.pushes.push(o.workItemID);
    const err = f.pushErr.get(o.workItemID);
    if (err) throw err;
    return true;
  };
  coreSeams.head = async () => f.head;
  coreSeams.hasCommit = async () => false;
  coreSeams.adoptCommit = async () => {};
  return {
    ...f,
    restore: () => {
      Object.assign(coreSeams, saved);
    },
  };
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// newTestRuntime (testhelpers_test.go:567)

export interface Rig {
  r: Runtime;
  hub: FakeHub;
  engine: FakeEngine;
  lc: TestLifecycle;
  scene: ReturnType<typeof installSceneFake>;
  toOB: Queue<protocol.RTMsg>;
  fromOB: Queue<protocol.OBMsg>;
  events: Array<{ wi: string; kind: string; body: Record<string, unknown> }>;
  revoked: string[];
  dir: string;
  ws: string;
  /** stops the runtime, settles the queued turns and removes the temp dirs */
  cleanup: () => Promise<void>;
}

export async function newTestRuntime(cfgOver: Partial<Config> = {}, hub: FakeHub = new FakeHub()): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), 'd1d-core-'));
  const ws = join(dir, 'ws');
  await mkdir(ws, { recursive: true });
  const engine = new FakeEngine();
  const events: Rig['events'] = [];
  const revoked: string[] = [];
  const toOB = new Queue<protocol.RTMsg>();
  const fromOB = new Queue<protocol.OBMsg>();
  const scene = installSceneFake();
  let lc!: TestLifecycle;
  const r = newRuntime(
    {
      machineID: 'm-test',
      mapping: Plan.build([{ workspace: ws, projects: ['proj'] }]),
      dataDir: join(dir, 'data'),
      agentStarter: engine.starter,
      maxRecoveries: 2,
      eventTap: (wi, kind, body) => events.push({ wi, kind, body }),
      ...cfgOver,
    },
    hub,
    null,
    toOB,
    fromOB,
    {
      lifecycle: (rt) => (lc = testLifecycle(rt)),
      tokens: {
        revokeWI: (wi) => {
          revoked.push(wi);
          return 0;
        },
        revokeDispatch: () => 0,
      },
    },
  );
  await mkdir(r.cfg.dataDir ?? '', { recursive: true });
  return {
    r,
    hub,
    engine,
    lc,
    scene,
    toOB,
    fromOB,
    events,
    revoked,
    dir,
    ws,
    cleanup: async () => {
      r.cancel();
      await settleOps(r, 10_000).catch(() => {});
      scene.restore();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** settleOps (testhelpers_test.go:602): no actor has work and no claim sits CLAIMING, within ms. */
export async function settleOps(r: Runtime, ms: number): Promise<void> {
  await waitFor(
    () => r.boxes.size === 0 && ![...r.jobs.values()].some((j) => j.state === StateClaiming),
    ms,
    'settleOps',
  );
}

/** testCapsuleDir (testhelpers_test.go:559): <ws>/capsules/<wi>. */
export function testCapsuleDir(rig: Rig, wi: string): string {
  return join(rig.ws, 'capsules', wi);
}

/** seedJob (testhelpers_test.go:657): a RUNNING job of wi in the table, as a live claim leaves it. */
export async function seedJob(rig: Rig, wi: string): Promise<JobCore> {
  const capDir = testCapsuleDir(rig, wi);
  await mkdir(capDir, { recursive: true });
  const sess = fakeSession(wi);
  const fp = sessionFingerprint(sess);
  const j = newJob({
    wi,
    project: 'proj',
    sessionID: sess,
    sessionFingerprint: fp,
    state: StateRunning,
    capsuleDir: capDir,
    git: { workItemID: wi, username: wi, secret: sess, capsuleDir: capDir, gitDir: join(rig.r.cfg.dataDir ?? '', 'git', wi + '.git'), remoteURL: '' },
    transcript: sessionPathFor(capDir, fp),
    bundleName: 'demo-bundle',
    spawnN: 1,
    verified: true,
  });
  rig.r.jobs.set(wi, j);
  return j;
}

/** installOldAgent (testhelpers_test.go:681): a live fake handle on j. */
export function installOldAgent(j: JobCore): FakeHandle {
  const h = new FakeHandle(j.spawnN + 1);
  j.agent = h;
  j.agentPID = 0;
  j.agentStartedAt = h.startedAt();
  return h;
}

/** Every RT message queued so far. */
export function drainRT(q: Queue<protocol.RTMsg>): protocol.RTMsg[] {
  return q.drain();
}
