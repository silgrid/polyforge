// fixtures.ts — the watch face's test doubles (polyforge#286 dev.29 E3): a Cell's services (WatchCell) built from
// plain tables, a RuntimeFacade over a job list, an AIHub client over a record map, and a station Router with the
// watch rows registered.
//
// testFns answers the real WatchFns (E2's jobs functions merged; the transitional ports of them are gone, CDEDUP).

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { type api } from '../../../contract/index.ts';
import { AihubError } from '@polyforge/hub';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import type { runtime } from '@polyforge/pf-engine/seams';
import { StateRunning } from '@polyforge/pf-engine/runtime/state';
import { Router } from '@polyforge/identity';
import { type Hub, type Identity } from '@polyforge/contract/host';
import { registerWatch, watchFunctions, type WatchHubContext, type WatchDeps, type WatchFns } from '../../src/watch/index.ts';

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

/** The real watch functions (E2's jobs exports, E3's own), then over. */
export function testFns(over: Partial<WatchFns> = {}): WatchFns {
  return { ...watchFunctions, ...over };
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
export function fakeHub(items: api.WorkItem[] = [], log: string[] = []): WatchHubContext['hub'] {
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
  } as WatchHubContext['hub'];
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
    source: 'human',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    closed_at: null,
    ...over,
  };
}

/** The landing-lock cache (Go leaseSnapCache) with an injectable age. */
export function fakeLeaseSnaps(now: () => Date = () => new Date()): WatchHubContext['leaseSnaps'] & { entries: Map<string, { lock: api.LeaseProjection; at: number }> } {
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
export function fakeCell(over: Partial<WatchHubContext> = {}): WatchHubContext {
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
export function station(cell: WatchHubContext, deps: Partial<WatchDeps> = {}): { router: Router; get(path: string, identity?: Identity): Promise<EngineResponse> } {
  const theCell: Hub = { profile: 'default' };
  const router = new Router({ hubs: { resolve: () => theCell } });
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
