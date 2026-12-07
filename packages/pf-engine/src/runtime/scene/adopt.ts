// adopt.ts — Go: internal/polyforge/runtime/adopt.go (polyforge#286 dev.29 D1f): `pf submit <new wi>
// --adopt-capsule <chain.bundle>` — an exported capsule chain (a v0.2 workstation's `git bundle create --all` of a
// work item's hub repo: refs/heads/main, refs/pf-task/*, refs/pf-wip/*) continues as a new, never-claimed work item.
//
// stageAdopt verifies and imports the bundle into a station-owned store, <data-dir>/adopt/<wi>.git, once it has
// checked that the installed lane can continue the chain. The claim (adoptStaged, in claimScene) grafts the store's
// chain into the new work item's empty hub repo and publishes it together with the carriers, so the rest of the
// claim is an ordinary re-claim. A claim cut anywhere in the graft (crash points adopt.published, adopt.carriers,
// adopt.retired) redoes or finishes it on the next claim with the same result.
//
// Reachability: the station's POST /jobs/{wi}/adopt and the claim. The store lives outside every capsule.

import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { CapsuleJSON, DirWorkflows, Execution, ExecutionJSON, Identity, StepDone } from '@polyforge/pf-core/capsule';
import {
  ERROR_CODES, GoRawJSON, decode, go, marshal, marshalIndent, wistatus, type GoType, type api,
} from '@polyforge/pf-core/contract';
import { at } from '@polyforge/pf-core/crashpoint';
import { PfError, WrappedError, errorText } from '@polyforge/pf-core/errors';
import { ContractVersion, WorkflowFile, type ForeignSnapshot, type Lane } from '@polyforge/pf-core/workflow';
import {
  TaskCarrierNamespace, TaskWIPNamespace, adoptCommit, commitPush, hasCommit, head, pushStoreRefs, taskRefName,
  taskWIPRefName, type CommitPushResult, type Opts,
} from '../../gitops/index.ts';
import { command } from '../../taskrepo/index.ts';
import type { runtime } from '../../seams/index.ts';
import type { JobCore, RuntimeCore } from '../state/index.ts';
import {
  cut, logf, nanoStamp36, removeAll,
} from './goutil.ts';
import {
  compareGo,
  fields,
  goQuote,
  isNotExist,
  mkdirAllAsync,
  pathError,
  readFileAsync,
  renameAsync,
  trimSpace,
} from '@polyforge/pf-core/gostd';
import type { SceneHost } from './host.ts';
import { keptContractSnapshot } from './materialize.ts';
import { gitTask, taskGitEnv } from './repos.ts';
import { dirExists } from './scene.ts';

/** AdoptNotInPreparation: the work item is not in preparation, or this station holds a job or a queued claim of it. */
export const AdoptNotInPreparation = 'ADOPT_NOT_IN_PREPARATION';
/** AdoptLaneMismatch: the work item is bound to another lane than the chain's. */
export const AdoptLaneMismatch = 'ADOPT_LANE_MISMATCH';
/** AdoptLaneUnfit: the installed lane cannot continue the chain. */
export const AdoptLaneUnfit = 'ADOPT_LANE_UNFIT';
/** AdoptChainNotEmpty: the work item's hub chain holds history the staged chain does not continue. */
export const AdoptChainNotEmpty = 'ADOPT_CHAIN_NOT_EMPTY';

/** adoptDir is the stores' directory under the station's data dir. */
const adoptDir = 'adopt';


/** AdoptInfo (adopt.go:69) — the wire type is K0's seams runtime.AdoptInfo; this is its Go type descriptor. */
export type AdoptInfo = runtime.AdoptInfo;
export const AdoptInfo: GoType<AdoptInfo> = go.struct('runtime.AdoptInfo', () => [
  go.field('work_item_id', go.string),
  go.field('source_work_item', go.string),
  go.field('lane', go.string),
  go.field('bound_lane', go.string),
  go.field('head', go.string),
  go.field('current_step', go.string),
  go.field('workflow_status', go.string),
  go.field('steps_done', go.slice(go.string)),
  go.field('task_refs', go.slice(go.string)),
  go.field('wip_refs', go.slice(go.string)),
]);

/** adoptMeta is a store read: the chain head, capsule.json's identity, the execution record and the carrier names. */
interface adoptMeta {
  head: string;
  source: string;
  lane: string;
  /** null: the chain carries none */
  exec: Execution | null;
  /** null when none (Go's nil slice: the capsule_adopted event writes null) */
  taskRefs: string[] | null;
  wipRefs: string[] | null;
}

/** Test seams (Go's package variables): the graft's two hub writes and the store's moves. Not frozen. */
export const adoptSeams = {
  publish: (signal: AbortSignal | null, o: Opts, message: string): Promise<CommitPushResult> => commitPush(signal, o, message),
  pushRefs: (signal: AbortSignal | null, o: Opts, store: string, refs: string[]): Promise<void> => pushStoreRefs(signal, o, store, refs),
  rename: (from: string, to: string): Promise<void> => renameAsync(from, to),
  remove: (p: string): Promise<void> => removeAll(p),
};

/** retireName answers a dot-named sibling path a store leaves its place to (kind: done, old). */
function retireName(root: string, kind: string, wi: string): string {
  return path.join(root, `.${kind}-${wi}-${nanoStamp36()}`);
}

/**
 * SweepAdoptResidue removes every dot entry under <dataDir>/adopt (a cut staging or lane read, a retired or
 * replaced store); a store (<wi>.git) is never touched. Rejects with the first failure after trying them all.
 */
export async function sweepAdoptResidue(dataDir: string): Promise<void> {
  const root = path.join(dataDir, adoptDir);
  let names: string[];
  try {
    names = (await fsp.readdir(root)).sort(compareGo);
  } catch (err) {
    if (isNotExist(err)) return;
    throw pathError('open', root, err);
  }
  let first: unknown = null;
  for (const name of names) {
    if (!name.startsWith('.')) continue;
    try {
      await removeAll(path.join(root, name));
    } catch (err) {
      first ??= err;
    }
  }
  if (first !== null) throw first;
}

function adoptStorePath(r: RuntimeCore, wi: string): string {
  return path.join(r.cfg.dataDir ?? '', adoptDir, wi + '.git');
}

/** AdoptRefusal builds the typed DAEMON-409 refusal of an adoption: extra.reason plus the extra facts. */
export function adoptRefusal(reason: string, detail: string, extra?: Record<string, unknown> | null): PfError {
  const ex: Record<string, unknown> = { ...(extra ?? {}), reason };
  return new PfError(ERROR_CODES.ErrDaemonConflict, detail, new GoRawJSON(marshal(go.any, ex)));
}

/**
 * Runtime.StageAdopt registers bundle (an absolute path) as the chain the next claim of item grafts in. Rejects
 * DAEMON-400 (no importable chain), DAEMON-409 (AdoptLaneUnfit, AdoptLaneMismatch, AdoptNotInPreparation) or DAEMON-503
 * (the hub re-read failed); a refusal changes nothing. A store staged before for item is replaced.
 */
export async function stageAdopt(r: RuntimeCore, host: SceneHost, signal: AbortSignal | null, item: api.WorkItem, bundle: string): Promise<AdoptInfo> {
  const bad = (detail: string): PfError =>
    new PfError(ERROR_CODES.ErrDaemonBadInput, `adopt into ${item.id} refused: ` + detail);
  if (!path.isAbsolute(bundle)) throw bad(`the bundle path ${goQuote(bundle)} is not absolute`);
  let regular = false;
  let serr: unknown = null;
  try {
    regular = (await fsp.stat(bundle)).isFile();
  } catch (e) {
    serr = pathError('stat', bundle, e);
  }
  if (!regular) throw bad(`the bundle ${bundle} is not a readable file (${serr === null ? '<nil>' : errorText(serr)})`);
  const root = path.join(r.cfg.dataDir ?? '', adoptDir);
  await mkdirAllAsync(root, 0o700);
  let tmp: string;
  try {
    tmp = await fsp.mkdtemp(path.join(root, '.staging-'));
  } catch (e) {
    throw pathError('mkdirtemp', path.join(root, '.staging-*'), e);
  }
  let staged = false;
  try {
    try {
      await importBundle(signal, bundle, tmp);
    } catch (err) {
      throw bad(`${bundle} is not an importable capsule bundle: ${errorText(err)}`);
    }
    let meta: adoptMeta;
    try {
      meta = await readAdoptStore(signal, tmp);
    } catch (err) {
      throw bad(`${bundle}: ${errorText(err)}`);
    }
    const info = metaInfo(meta, item.id);
    if (item.bundle_name !== null && item.bundle_name !== undefined) info.bound_lane = item.bundle_name;
    if (info.bound_lane !== '' && info.bound_lane !== meta.lane) {
      throw adoptRefusal(AdoptLaneMismatch,
        `adopt into ${item.id} refused: it is bound to lane ${info.bound_lane}, the capsule chain runs lane ${meta.lane} — adopt into a registration ticket (no lane)`,
        { lane: meta.lane, bound_lane: info.bound_lane });
    }
    await judgeAdoptLane(r, host, signal, item, tmp, meta, info);
    await host.call(signal, item.id, async () => {
      const j = r.jobs.get(item.id);
      if (j !== undefined) {
        throw adoptRefusal(AdoptNotInPreparation, `adopt into ${item.id} refused: this daemon holds it (state ${j.state})`, null);
      }
      // the caller's read of the hub may be stale by now: read it again on the actor, the turn every claim of it waits for
      await recheckAdoptable(r, host, item.id, meta.lane);
      // the store takes its path by renames only, so the path holds a whole store or none
      const dst = adoptStorePath(r, item.id);
      let old = '';
      if (await dirExists(dst)) {
        old = retireName(root, 'old', item.id);
        await adoptSeams.rename(dst, old);
      }
      try {
        await adoptSeams.rename(tmp, dst);
      } catch (err) {
        if (old !== '') {
          try {
            await adoptSeams.rename(old, dst);
          } catch (rerr) {
            throw new Error(`adopt into ${item.id}: the new store could not take its place (${errorText(err)}) and the old one could not be put back from ${old} (${errorText(rerr)})`, { cause: err });
          }
        }
        throw err;
      }
      staged = true;
      if (old !== '') {
        try {
          await adoptSeams.remove(old);
        } catch (err) {
          logf(`runtime: ${item.id}: removing the replaced staged chain ${old} failed (the next daemon start sweeps it): ${errorText(err)}`);
        }
      }
    });
    return info;
  } finally {
    if (!staged) await removeAll(tmp).catch(() => {});
  }
}

/**
 * recheckAdoptable reads wi at the hub again: it must still be in preparation (AdoptNotInPreparation) and bound to no lane or to
 * the chain's (AdoptLaneMismatch). A hub that cannot be read refuses the staging (DAEMON-503, nothing staged).
 */
async function recheckAdoptable(r: RuntimeCore, host: SceneHost, wi: string, lane: string): Promise<void> {
  let cur: api.WorkItem | null;
  try {
    cur = await r.hub.getWorkItem(wi);
  } catch (err) {
    if (host.claimRefused(err)) throw err;
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable,
      `adopt into ${wi}: the work item could not be read at aihub again (nothing staged; retry later): ${errorText(err)}`, undefined, { cause: err });
  }
  if (cur === null || cur === undefined || !wistatus.PrepStatuses.includes(cur.status)) {
    const st = cur ? cur.status : 'unknown';
    throw adoptRefusal(AdoptNotInPreparation,
      `adopt into ${wi} refused: it is ${st} at aihub now — a capsule chain is adopted only by a registration ticket in preparation (draft, needs_owner or ready) that was never claimed`, null);
  }
  const bound = cur.bundle_name ?? '';
  if (bound !== '' && bound !== lane) {
    throw adoptRefusal(AdoptLaneMismatch,
      `adopt into ${wi} refused: it is bound to lane ${bound} now, the capsule chain runs lane ${lane}`,
      { lane, bound_lane: bound });
  }
}

/**
 * judgeAdoptLane refuses (AdoptLaneUnfit) a chain the installed lane of item's project cannot continue — not in
 * the set or not loading, an execution record naming a step the lane lacks, a lane snapshot of another contract —
 * and fills info's finished steps in lane order (by name without a workflows dir).
 */
async function judgeAdoptLane(r: RuntimeCore, host: SceneHost, signal: AbortSignal | null, item: api.WorkItem, store: string, meta: adoptMeta, info: AdoptInfo): Promise<void> {
  const unfit = (why: string, extra: Record<string, unknown>): PfError => {
    extra.lane = meta.lane;
    return adoptRefusal(AdoptLaneUnfit,
      `adopt into ${item.id} refused: lane ${meta.lane} cannot continue the capsule chain here: ${why} — keep the work item a registration ticket`,
      extra);
  };
  const steps = meta.exec?.steps ?? null;
  const done = (id: string): boolean => {
    const s = steps !== null ? stepOf(steps, id) : null;
    return s !== null && s !== undefined && s.status === StepDone;
  };
  const stepsDone = (info.steps_done ??= []);
  if ((r.cfg.workflowsDir ?? '') === '') {
    if (meta.exec !== null) {
      for (const id of stepIDs(steps)) if (done(id)) stepsDone.push(id);
      stepsDone.sort(compareGo);
    }
    return;
  }
  let lane: Lane | null = null;
  let err: unknown = null;
  try {
    lane = await host.readLane(item.project, meta.lane);
  } catch (e) {
    err = e;
  }
  if (err === null && lane === null) err = host.bundleNotInstalled(item.project, meta.lane);
  if (err !== null) throw unfit(errorText(err), {});
  const declared = new Set(lane!.steps.map((s) => s.id));
  if (meta.exec !== null) {
    const missing: string[] = [];
    for (const id of stepIDs(steps)) if (!declared.has(id)) missing.push(id);
    const cur = meta.exec.current_step ?? '';
    if (cur !== '' && !declared.has(cur) && (steps === null || stepOf(steps, cur) === null)) missing.push(cur);
    if (missing.length > 0) {
      missing.sort(compareGo);
      throw unfit(`the execution record names step(s) ${missing.join(', ')} the installed lane does not have`, { missing_steps: missing });
    }
  }
  let sc: ForeignSnapshot | null;
  try {
    sc = await snapshotContract(signal, store, meta);
  } catch (e) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, `adopt into ${item.id} refused: the chain's lane snapshot cannot be read: ${errorText(e)}`);
  }
  if (sc !== null) {
    const version = Number(sc.contract);
    throw unfit(`the chain's lane snapshot targets workflow contract ${version}, this daemon runs contract ${ContractVersion}`, { contract: version });
  }
  for (const s of lane!.steps) if (done(s.id)) stepsDone.push(s.id);
}

type StepMap = NonNullable<Execution['steps']>;

/** The ids of an execution record's steps map (a decoded go.map: an object or a Map). */
function stepIDs(steps: StepMap | null): string[] {
  if (steps === null) return [];
  return steps instanceof Map ? [...steps.keys()].map(String) : Object.keys(steps);
}

/** steps[id] (null for a missing or nil entry). */
function stepOf(steps: StepMap, id: string): { status?: string } | null {
  const v = steps instanceof Map ? steps.get(id) : Object.hasOwn(steps, id) ? (steps as Record<string, unknown>)[id] : undefined;
  return (v ?? null) as { status?: string } | null;
}

/**
 * snapshotContract answers whether the claim would keep the chain's lane snapshot for its contract version
 * (keptContractSnapshot over workflows/<lane>/workflow.yaml at the head); a chain without a snapshot is not kept. It
 * reads the lane file alone, so it judges the contract version only: unknown keys are judged with the step
 * definitions beside them, so a chain whose snapshot only carries keys this pf does not know is staged, and its
 * claim keeps the snapshot and parks the work item kind contract.
 */
async function snapshotContract(signal: AbortSignal | null, store: string, meta: adoptMeta): Promise<ForeignSnapshot | null> {
  const rel = DirWorkflows + '/' + meta.lane + '/' + WorkflowFile;
  const [, eerr] = await storeGit(signal, store, 'cat-file', '-e', meta.head + ':' + rel);
  if (eerr !== null) return null;
  const [raw, berr] = await storeGit(signal, store, 'cat-file', 'blob', meta.head + ':' + rel);
  if (berr !== null) throw berr;
  const tmp = await fsp.mkdtemp(path.join(path.dirname(store), '.lane-'));
  try {
    const laneDir = path.join(tmp, meta.lane);
    await mkdirAllAsync(laneDir, 0o700);
    await fsp.writeFile(path.join(laneDir, WorkflowFile), raw, { mode: 0o600 });
    return keptContractSnapshot(laneDir);
  } finally {
    await removeAll(tmp).catch(() => {});
  }
}

function metaInfo(m: adoptMeta, wi: string): AdoptInfo {
  return {
    work_item_id: wi,
    source_work_item: m.source,
    lane: m.lane,
    bound_lane: '',
    head: m.head,
    current_step: m.exec?.current_step ?? '',
    workflow_status: m.exec?.workflow_status ?? '',
    steps_done: [],
    task_refs: [...(m.taskRefs ?? [])],
    wip_refs: [...(m.wipRefs ?? [])],
  };
}

/**
 * importBundle imports bundle into a new bare repo at dst: `git bundle verify`, `git bundle unbundle`, every ref it
 * lists, and the shallow boundary (an exported hub repo carries its carrier refs shallow). Nothing in the bundle
 * runs.
 */
async function importBundle(signal: AbortSignal | null, bundle: string, dst: string): Promise<void> {
  let [, err] = await gitTask(signal, '', 'init', '--quiet', '--bare', '--template=', dst);
  if (err !== null) throw err;
  [, err] = await storeGit(signal, dst, 'bundle', 'verify', '--quiet', bundle);
  if (err !== null) throw err;
  const [out, uerr] = await storeGit(signal, dst, 'bundle', 'unbundle', bundle);
  if (uerr !== null) throw uerr;
  for (const line of trimSpace(out).split('\n')) {
    const [sha, ref, ok] = cut(trimSpace(line), ' ');
    if (!ok || !ref.startsWith('refs/')) continue;
    [, err] = await storeGit(signal, dst, 'update-ref', ref, sha);
    if (err !== null) throw err;
  }
  await writeShallowBoundary(signal, dst);
  [, err] = await storeGit(signal, dst, 'fsck', '--connectivity-only', '--no-progress');
  if (err !== null) throw err;
}

/** writeShallowBoundary writes dst's shallow file: every commit of the store with a parent it does not hold. */
async function writeShallowBoundary(signal: AbortSignal | null, dst: string): Promise<void> {
  const [out, err] = await storeGit(signal, dst, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)');
  if (err !== null) throw err;
  const commits = new Set<string>();
  let list = '';
  for (const line of trimSpace(out).split('\n')) {
    const [sha, typ, ok] = cut(line, ' ');
    if (ok && typ === 'commit') {
      commits.add(sha);
      list += sha + '\n';
    }
  }
  if (commits.size === 0) return;
  const cmd = command(signal, taskGitEnv(), '', '--git-dir=' + dst, 'rev-list', '--parents', '--no-walk=unsorted', '--stdin');
  cmd.stdin = list;
  let raw: string;
  try {
    raw = await cmd.output();
  } catch (e) {
    throw new WrappedError('git rev-list --parents: ', e);
  }
  const boundary: string[] = [];
  for (const line of raw.split('\n')) {
    const f = fields(line);
    if (f.length === 0) continue;
    for (const p of f.slice(1)) {
      if (!commits.has(p)) {
        boundary.push(f[0]!);
        break;
      }
    }
  }
  if (boundary.length === 0) return;
  boundary.sort(compareGo);
  await fsp.writeFile(path.join(dst, 'shallow'), boundary.join('\n') + '\n', { mode: 0o644 });
}

/**
 * readAdoptStore reads what a store carries: refs/heads/main, the capsule.json identity there (its bundle_name
 * required), the execution record when the chain has one, and the carrier and WIP refs.
 */
async function readAdoptStore(signal: AbortSignal | null, store: string): Promise<adoptMeta> {
  const [headOut, herr] = await storeGit(signal, store, 'rev-parse', '--verify', '-q', 'refs/heads/main^{commit}');
  if (herr !== null) throw new Error('the bundle carries no refs/heads/main (the capsule chain)');
  const m: adoptMeta = { head: trimSpace(headOut), source: '', lane: '', exec: null, taskRefs: null, wipRefs: null };
  const [raw, cerr] = await storeGit(signal, store, 'cat-file', 'blob', m.head + ':' + CapsuleJSON);
  if (cerr !== null) throw new Error(`the chain head ${m.head} carries no ${CapsuleJSON}`);
  let idn: Identity;
  try {
    idn = decode(Identity, raw);
  } catch (e) {
    throw new Error(`the chain's ${CapsuleJSON} is unparsable: ${errorText(e)}`);
  }
  if ((idn.bundle_name ?? '') === '') throw new Error(`the chain's ${CapsuleJSON} names no bundle_name (lane)`);
  m.source = idn.work_item_id ?? '';
  m.lane = idn.bundle_name!;
  const [, xerr] = await storeGit(signal, store, 'cat-file', '-e', m.head + ':' + ExecutionJSON);
  if (xerr === null) {
    const [xraw, berr] = await storeGit(signal, store, 'cat-file', 'blob', m.head + ':' + ExecutionJSON);
    if (berr !== null) throw berr;
    try {
      m.exec = decode(Execution, xraw);
    } catch (e) {
      throw new Error(`the chain's ${ExecutionJSON} is unparsable: ${errorText(e)}`);
    }
  }
  const [refs, rerr] = await storeGit(signal, store, 'for-each-ref', '--format=%(refname)', TaskCarrierNamespace, TaskWIPNamespace);
  if (rerr !== null) throw rerr;
  for (const ref of fields(refs)) {
    if (ref.startsWith(TaskCarrierNamespace)) (m.taskRefs ??= []).push(ref.slice(TaskCarrierNamespace.length));
    else if (ref.startsWith(TaskWIPNamespace)) (m.wipRefs ??= []).push(ref.slice(TaskWIPNamespace.length));
  }
  m.taskRefs?.sort(compareGo);
  m.wipRefs?.sort(compareGo);
  return m;
}

/** storeGit runs one hardened git command against the bare repo store. */
function storeGit(signal: AbortSignal | null, store: string, ...args: string[]): Promise<[string, Error | null]> {
  return gitTask(signal, '', '--git-dir=' + store, ...args);
}

/**
 * Runtime.adoptStaged is the claim's graft (claimScene, after the fresh clone); nothing when no chain is staged.
 * An empty clone takes the staged head, its execution record is rewritten to the new identity and the capsule is
 * published before the carriers are pushed from the store and the store is retired (finishAdoption). A clone that
 * already holds the staged head is an earlier claim's graft cut after its publish: it is finished. Rejects
 * AdoptChainNotEmpty / AdoptLaneMismatch, a failed publish or a failed carrier push (the store is kept).
 */
export async function adoptStaged(r: RuntimeCore, host: SceneHost, signal: AbortSignal | null, j: JobCore): Promise<void> {
  const store = adoptStorePath(r, j.wi);
  if (!(await dirExists(store))) return;
  let meta: adoptMeta;
  try {
    meta = await readAdoptStore(signal, store);
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonInternal,
      `the staged capsule chain of ${j.wi} (${store}) is unreadable: ${errorText(err)} — stage it again with pf submit ${j.wi} --adopt-capsule <bundle>`);
  }
  let cur = '';
  let herr: unknown = null;
  try {
    cur = await head(j.git);
  } catch (e) {
    herr = e;
  }
  if (herr === null && cur !== '') {
    if (!(await hasCommit(j.git, j.git.gitDir, meta.head))) {
      throw adoptRefusal(AdoptChainNotEmpty,
        `adopt refused: the aihub capsule of ${j.wi} already holds history (head ${cur}) that does not continue the staged chain (head ${meta.head}) — it is never overwritten; cancel the work item (pf cancel ${j.wi}) and import into a new registration ticket`,
        { head: cur, staged_head: meta.head });
    }
    await finishAdoption(r, signal, j, store, meta);
    return;
  }
  if (meta.lane !== j.bundleName) {
    throw adoptRefusal(AdoptLaneMismatch,
      `adopt refused: ${j.wi} claims lane ${j.bundleName}, the staged capsule chain runs lane ${meta.lane}`,
      { lane: meta.lane, bound_lane: j.bundleName });
  }
  await adoptCommit(signal, j.git, meta.head, store);
  await rewriteExecutionIdentity(j.capsuleDir, j.wi);
  // the claim's own signal: the chain push's per-call bound (gitops.commitPush) applies, as on every publish
  const res = await adoptSeams.publish(signal, j.git, `adopt: the exported capsule of ${meta.source} continues as ${j.wi}`);
  let perr: Error | null = res.err;
  if (perr === null && !res.pushed) perr = new Error('the push did not reach aihub');
  if (perr !== null) {
    throw new WrappedError(`adopt: publishing the adopted chain of ${j.wi} failed (the staged chain is kept; pf resume ${j.wi} adopts it again): `, perr);
  }
  at('adopt.published');
  await finishAdoption(r, signal, j, store, meta);
}

/**
 * finishAdoption pushes the store's carrier and WIP refs to the hub (a ref already there is a no-op), retires the
 * store and records the capsule_adopted event. The store leaves its path by one rename — the adoption's commit
 * point — and only then is it removed, best-effort (a leftover is the startup sweep's).
 */
async function finishAdoption(r: RuntimeCore, signal: AbortSignal | null, j: JobCore, store: string, meta: adoptMeta): Promise<void> {
  const refs = [...(meta.taskRefs ?? []).map(taskRefName), ...(meta.wipRefs ?? []).map(taskWIPRefName)];
  try {
    await adoptSeams.pushRefs(signal, j.git, store, refs);
  } catch (err) {
    throw new WrappedError(`adopt: pushing the task-repo carriers of ${j.wi} failed (the chain is on aihub and the staged carriers are kept; pf resume ${j.wi} finishes the adoption): `, err);
  }
  at('adopt.carriers');
  const retired = retireName(path.dirname(store), 'done', j.wi);
  try {
    await adoptSeams.rename(store, retired);
  } catch (err) {
    throw new WrappedError(`adopt: retiring the staged chain ${store} of ${j.wi} failed (the hub holds the chain; pf resume ${j.wi} finishes the adoption): `, err);
  }
  at('adopt.retired');
  try {
    await adoptSeams.remove(retired);
  } catch (err) {
    logf(`runtime: ${j.wi}: removing the retired staged chain ${retired} failed (the next daemon start sweeps it): ${errorText(err)}`);
  }
  logf(`runtime: ${j.wi}: adopted the exported capsule chain of ${meta.source} at ${meta.head}`);
  r.cfg.eventTap?.(j.wi, 'capsule_adopted', {
    source_work_item: meta.source, head: meta.head, task_refs: meta.taskRefs, wip_refs: meta.wipRefs,
  });
}

/**
 * rewriteExecutionIdentity points the adopted execution record at the new work item (work_item_id, capsule_id);
 * every other field is kept as the chain recorded it (Go re-encodes it as a map: keys sorted, values compacted then
 * indented). A chain without a record is left alone.
 */
async function rewriteExecutionIdentity(capsuleDir: string, wi: string): Promise<void> {
  const p = path.join(capsuleDir, ExecutionJSON);
  let raw: string;
  try {
    raw = (await readFileAsync(p)).toString('utf8');
  } catch (err) {
    if (isNotExist(err)) return;
    throw err;
  }
  const rawMap = go.map(go.raw);
  let doc: Record<string, unknown>;
  try {
    const d = decode(rawMap, raw);
    if (d === null) throw new Error('json: the record is null');
    doc = d instanceof Map ? Object.fromEntries([...d].map(([k, v]) => [String(k), v])) : { ...d };
  } catch (err) {
    throw new WrappedError(`adopt: the adopted ${ExecutionJSON} is unparsable: `, err);
  }
  doc.work_item_id = new GoRawJSON(marshal(go.string, wi));
  doc.capsule_id = new GoRawJSON(marshal(go.string, 'cap_' + wi));
  await writeAsync(p, Buffer.from(marshalIndent(rawMap, doc, '', '  ')), 0o644);
}
