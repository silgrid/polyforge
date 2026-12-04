// fixtures.ts — the watch face's test doubles (polyforge#286 dev.29 E3): a Cell's services (WatchCell) built from
// plain tables, a RuntimeFacade over a job list, an AIHub client over a record map, and a station Router with the
// watch rows registered.
//
// TRANSITIONAL (deleted once E2's jobs implementation and D2d's driver/interact are merged): testFns replaces the
// still-stubbed package functions of WatchFns — E2's resolveWI/readExecutionFile/loadExecution and D2d's
// blocked-reason readers, E2's override-scene readers — with straight ports of their Go (daemon.go:1316,
// watchsnap.go:336/:453, overrides.go:77-170/:300-318, paramsview.go:139, driver/handoff.go:59/:79/:164/:168).
// queuedLaneOf is not ported: a test of a queued work item hands in its lane. After those merges, testFns answers
// watchFunctions unchanged.

import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capsule, workflow } from '@polyforge/pf-core';
import { ERROR_CODES, decode, type api } from '@polyforge/pf-core/contract';
import { AihubError } from '@polyforge/pf-core/aihub';
import { PfError } from '@polyforge/pf-core/errors';
import { loadWorkflowGraph } from '@polyforge/pf-engine/driver/state';
import {
  OverridePostureBlocked,
  OverridePosturePaused,
  OverridePostureQueued,
  OverridePostureRunning,
  StatePaused,
  stepParamsOfAttrs,
} from '@polyforge/pf-engine/runtime/state';
import type { OverrideScene } from '../../src/jobs/index.ts';
import type { EngineResponse } from '@polyforge/pf-cli/kernel';
import type { runtime } from '@polyforge/pf-engine/seams';
import { StateRunning } from '@polyforge/pf-engine/runtime/state';
import { Router, type Cell, type Identity } from '../../src/routes/index.ts';
import { registerWatch, watchFunctions, type WatchCell, type WatchDeps, type WatchFns } from '../../src/watch/index.ts';

export const T = { timeout: 15_000 };
export const user: Identity = { kind: 'user', profile: '' };
export const dec = (b: Uint8Array) => Buffer.from(b).toString('utf8');

/** A fresh temp dir removed after the test. */
export async function tempDir(t: { after(fn: () => unknown): void }, prefix = 'e3-'): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(d, { recursive: true, force: true }));
  return d;
}

/** A step identity of work item wi (claims as K0 F4 mints them). */
export function stepIdentity(wi: string, step = 'build', spawnN = 3): Identity {
  return { kind: 'step', claims: { cell: '', wi, step, round: 1, spawnN, kind: 'step' } };
}

/** A task identity (E0's convention: claims.step = the task id). */
export function taskIdentity(taskID: string, wi = ''): Identity {
  return { kind: 'task', claims: { cell: '', wi, step: taskID, round: 0, spawnN: 0, kind: 'task' } };
}

// ---------------------------------------------------------------------------
// transitional ports of the stubbed package functions (see the file header)

async function readExecutionFile(path: string): Promise<capsule.Execution | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return null;
  }
  try {
    return decode(capsule.Execution, raw) ?? {};
  } catch {
    return null;
  }
}

async function identityOf(dir: string): Promise<capsule.Identity> {
  try {
    return decode(capsule.Identity, await readFile(join(dir, capsule.CapsuleJSON), 'utf8')) ?? {};
  } catch {
    return {};
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function execOf(scene: OverrideScene): Promise<capsule.Execution | null> {
  if (scene.exec === undefined) scene.exec = await readExecutionFile(join(scene.capsuleDir, capsule.ExecutionJSON));
  return scene.exec;
}

const portedFns: Partial<WatchFns> = {
  async resolveWI(cell, wi) {
    const c = cell.rt.resolve(wi);
    if (c !== '') return [c, null];
    let item: api.WorkItem;
    try {
      item = await cell.hub.getWorkItem(wi);
    } catch {
      return ['', null];
    }
    if (!item || item.id === '') return ['', null];
    return [item.id, item];
  },
  readExecutionFile,
  async loadExecution(cell, wi, item, pathName) {
    const candidates: string[] = [];
    const ji = cell.rt.info(wi);
    if (ji !== null && ji.capsuleDir !== '') candidates.push(ji.capsuleDir);
    const plan = cell.plan();
    if (candidates.length === 0 && item !== null && plan !== null) {
      try {
        candidates.push(join(plan.workspaceFor(item.project), 'capsules', pathName(item.slug, wi)));
      } catch {
        // unmapped project: no candidate
      }
    }
    for (const dir of candidates) {
      const ex = await readExecutionFile(join(dir, capsule.ExecutionJSON));
      if (ex !== null) return [ex, dir];
    }
    return [null, ''];
  },
  async resolveOverrideScene(cell, wi, item, engine) {
    const ji = cell.rt.info(wi);
    if (ji !== null) {
      if (ji.state === StateRunning) return { posture: OverridePostureRunning, capsuleDir: ji.capsuleDir, bundle: ji.bundleName, live: true };
      if (ji.state === StatePaused) return { posture: OverridePosturePaused, capsuleDir: ji.capsuleDir, bundle: ji.bundleName, live: true };
      throw new PfError(ERROR_CODES.ErrDaemonConflict, `${wi} is ${ji.state} on this daemon right now; try again in a moment`);
    }
    if (item !== null && item.status === 'queued') return { posture: OverridePostureQueued, capsuleDir: '', bundle: item.bundle_name ?? '', live: false };
    const [ex, dir] = await portedFns.loadExecution!(cell as WatchCell, wi, item, engine.pathName);
    if (dir === '') {
      throw new PfError(ERROR_CODES.ErrDaemonNotFound, `${wi} is not running on this daemon and holds no capsule of it here; set the overlay on the machine that runs it`);
    }
    if (item === null || (item.status !== 'blocked' && item.status !== 'paused')) {
      const status = item === null ? 'unknown to aihub' : item.status;
      throw new PfError(ERROR_CODES.ErrDaemonConflict, `${wi} is ${status}: the overlay is for a work item that runs again (running, paused or blocked)`);
    }
    return { posture: OverridePostureBlocked, capsuleDir: dir, bundle: (await identityOf(dir)).bundle_name ?? '', exec: ex, live: false };
  },
  async laneGraph(scene) {
    const dir = join(scene.capsuleDir, capsule.DirWorkflows, scene.bundle);
    if (!(await exists(join(dir, workflow.WorkflowFile)))) {
      throw new PfError(ERROR_CODES.ErrDaemonConflict, `the capsule's lane snapshot of ${scene.bundle} does not read here; the overlay needs it (the step declarations)`);
    }
    try {
      return await loadWorkflowGraph(dir);
    } catch (e) {
      throw new PfError(ERROR_CODES.ErrDaemonConflict, (e as Error).message);
    }
  },
  async statusOf(scene, step) {
    const ex = await execOf(scene);
    const st = ex?.steps && Object.hasOwn(ex.steps, step) ? ex.steps[step] : null;
    return st?.status ?? '';
  },
  async laneSnapshotOf(scene) {
    const dir = join(scene.capsuleDir, capsule.DirWorkflows, scene.bundle);
    if (!(await exists(join(dir, workflow.WorkflowFile)))) return null;
    const { lane, errors } = workflow.load(dir);
    if (lane === null && errors.length > 0) return null;
    return lane;
  },
  async laneProject(item, scene) {
    if (item !== null && item.project !== '') return item.project;
    return (await identityOf(scene.capsuleDir)).project ?? '';
  },
  queuedOverlayOf(attrs, by) {
    const ov: capsule.StepOverrides = { steps: {} };
    for (const [step, params] of stepParamsOfAttrs(attrs) ?? new Map()) {
      const e: capsule.StepOverride = { params: {} };
      for (const [name, entry] of params) e.params![name] = { value: entry.value, by };
      ov.steps![step] = e;
    }
    return ov;
  },
  stepBlocked: (r) => r.startsWith('step blocked: '),
  stepBlockedParts(r) {
    const rest = r.startsWith('step blocked: ') ? r.slice('step blocked: '.length) : r;
    const i = rest.lastIndexOf(' — evidence: ');
    return i >= 0 ? [rest.slice(0, i), rest.slice(i + ' — evidence: '.length)] : [rest, ''];
  },
  writeFailedBlocked: (r) => r.startsWith('write failed: '),
  cleanupFailedBlocked: (r) => r.startsWith('cleanup failed: '),
};

/** watchFunctions with the stubbed ones replaced by the ports above, then by over. */
export function testFns(over: Partial<WatchFns> = {}): WatchFns {
  return { ...watchFunctions, ...portedFns, ...over };
}

// ---------------------------------------------------------------------------
// a Cell's services

/** A JobInfo with test defaults (a running job holding a live agent). */
export function jobInfo(over: Partial<runtime.JobInfo> & { workItem: string }): runtime.JobInfo {
  return {
    project: 'proj',
    slug: '',
    sessionFingerprint: '',
    state: StateRunning,
    stopReason: '',
    capsuleDir: '',
    git: {} as runtime.JobInfo['git'],
    sessionID: '',
    spawnN: 0,
    transcript: '',
    bundleName: '',
    agent: { exit: async () => {} } as unknown as runtime.JobInfo['agent'],
    agentPID: 0,
    agentStartedAt: '',
    origin: null,
    awaitingOwner: false,
    pauseSettled: false,
    ...over,
  };
}

/** A RuntimeFacade over a job list and an alias table; any method the watch face does not call throws. */
export function fakeRT(jobs: runtime.JobInfo[] = [], opts: { aliases?: Record<string, string>; pending?: Record<string, Record<string, capsule.StepOverride>> } = {}): runtime.RuntimeFacade {
  const known: Partial<runtime.RuntimeFacade> = {
    info: (wi) => jobs.find((j) => j.workItem === wi) ?? null,
    list: () => [...jobs],
    resolve(id) {
      if (jobs.some((j) => j.workItem === id)) return id;
      return opts.aliases?.[id] ?? '';
    },
    async pendingStepOverrides(wi) {
      const p = opts.pending?.[wi];
      return p ? new Map(Object.entries(p)) : null;
    },
    loadWorkspace: async () => null,
  };
  return new Proxy(known as runtime.RuntimeFacade, {
    get(target, prop) {
      if (prop in target) return target[prop as keyof runtime.RuntimeFacade];
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      return () => {
        throw new Error(`fakeRT: ${String(prop)} is not used by the watch face`);
      };
    },
  });
}

/** An AIHub reader over a record map (keyed by id and by slug); an unknown id is aihub's CORE-404. */
export function fakeHub(items: api.WorkItem[] = [], log: string[] = []): WatchCell['hub'] {
  return {
    async getWorkItem(id: string) {
      log.push(id);
      const it = items.find((i) => i.id === id || i.slug === id);
      if (!it) throw new AihubError('CORE-404', `work item ${id} not found`);
      return structuredClone(it);
    },
    writeAttrs: async () => {
      throw new Error('fakeHub: writeAttrs is not used by the watch face');
    },
    doRaw: async () => {
      throw new Error('fakeHub: doRaw is not used by the watch face');
    },
  } as WatchCell['hub'];
}

/** An aihub work-item record with test defaults. */
export function workItem(over: Partial<api.WorkItem> & { id: string }): api.WorkItem {
  return {
    slug: '',
    seq: 0,
    project_id: 'prj_1',
    project: 'proj',
    goal: '',
    content: null,
    parent_id: null,
    status: 'running',
    priority: 'P2',
    milestone: null,
    labels: null,
    attrs: null,
    reporter: '',
    assignee: null,
    waiting_on: null,
    bundle_name: null,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    closed_at: null,
    ...over,
  };
}

/** The landing-lock cache (Go leaseSnapCache) with an injectable age. */
export function fakeLeaseSnaps(now: () => Date = () => new Date()): WatchCell['leaseSnaps'] & { entries: Map<string, { lock: api.LeaseProjection; at: number }> } {
  const entries = new Map<string, { lock: api.LeaseProjection; at: number }>();
  return {
    entries,
    put(wi, lock) {
      if (wi === '' || !lock) return;
      entries.set(wi, { lock: structuredClone(lock), at: now().getTime() });
    },
    get(wi) {
      const e = entries.get(wi);
      if (!e) return null;
      let age = now().getTime() - e.at;
      const asOf = Date.parse(e.lock.as_of ?? '');
      const obs = Date.parse(e.lock.observed_at ?? '');
      if (!Number.isNaN(asOf) && !Number.isNaN(obs) && asOf > obs) age += asOf - obs;
      return [structuredClone(e.lock), age];
    },
    drop(wi) {
      entries.delete(wi);
    },
  };
}

/** A WatchCell: the fields the watch face reads from tables, the rest of JobsCell throwing. */
export function fakeCell(over: Partial<WatchCell> = {}): WatchCell {
  const unused = (name: string) => () => {
    throw new Error(`fakeCell: ${name} is not used by the watch face`);
  };
  return {
    rt: fakeRT(),
    hub: fakeHub(),
    machineID: 'mach_self',
    harnessRoot: '',
    workflowsDir: '',
    plan: () => null,
    runSignal: unused('runSignal') as () => AbortSignal,
    shuttingDown: () => false,
    drainRefusal: () => null,
    beginAdmit: unused('beginAdmit') as () => () => void,
    execDisabledRefusal: () => null,
    queue: {
      isPending: () => false,
      enqueue: unused('enqueue') as () => Promise<void>,
      armSubmitWait: unused('armSubmitWait') as () => null,
      dropSubmitWait: unused('dropSubmitWait') as () => boolean,
      dispatch: unused('dispatch') as () => void,
    },
    obs: null,
    statusJobs: async () => [],
    leaseSnaps: fakeLeaseSnaps(),
    face: () => null,
    faceAvailable: () => false,
    locateTranscript: null,
    ...over,
  };
}

/** A Router serving one Cell (every profile) with the watch rows registered. */
export function station(cell: WatchCell, deps: Partial<WatchDeps> = {}): { router: Router; get(path: string, identity?: Identity): Promise<EngineResponse> } {
  const theCell: Cell = { profile: 'default' };
  const router = new Router({ cells: { resolve: () => theCell } });
  registerWatch(router, { cell: () => cell, fns: testFns(), ...deps });
  return {
    router,
    get: (path, identity = user) => router.dispatch({ method: 'GET', path }, identity),
  };
}

/** The response body as JSON (or text when it is not JSON). */
export function json(res: EngineResponse): unknown {
  const s = dec(res.body ?? new Uint8Array());
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
