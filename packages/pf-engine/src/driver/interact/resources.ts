// Go: internal/polyforge/driver/resources.go — the station's step-level admission and locks (workflow contract v2,
// orchestration O-5; polyforge#286 dev.29 D2d): what one dispatch holds is its contract-2 `resources` declaration,
// taken in a FIXED order — the heavy-run admission first (cfg.admission), the per-repo merge locks after
// (cfg.forge, in key order) — all or nothing, released in reverse order when the dispatch's process is gone. The
// ports are K0's driver.VerifyAdmission / driver.Forge (implemented by E4).

import { capsule, workflow } from '@polyforge/pf-core';
import { gotext } from '@polyforge/pf-core/config';
import { command, env as taskrepoEnv } from '../../taskrepo/index.ts';
import { currentSpawnN, fact, readWorkItemDoc, repoDir } from '../loop/index.ts';
import { TransBlocked, emit, now, transition, type DriverCore } from '../state/index.ts';
import { errText } from './internal.ts';
import { goCleanPath, goHostname, goParseURL } from './gourl.ts';
import { inLeaseInterval } from './landing.ts';

/** time.Time.UTC().Format(time.RFC3339Nano) of a Date. */
function rfc3339Nano(t: Date): string {
  return capsule.formatRFC3339NanoUTC(BigInt(t.getTime()) * 1_000_000n);
}

/** Go's sort.Strings order: byte-wise (UTF-8) comparison. */
function byteCompare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** Whether a step spec declares something to hold (Go: Resources non-nil and Heavy() or any lock). */
function declares(r: workflow.Resources | null | undefined): r is workflow.Resources {
  return r !== null && r !== undefined && (r.heavy() || (r.locks ?? []).length > 0);
}

/** Go: ResourceRequest — what one dispatch of a step holds while it runs. */
export interface ResourceRequest {
  /** ask the heavy-run queue for a slot (cfg.admission; null = admitted at once) */
  admission?: boolean;
  /** the repositories whose per-repo merge lock the dispatch holds (mergeLockKey each); empty takes none */
  mergeKeys?: string[] | null;
}

/** The admission's driver events. */
export const EvVerifyQueued = 'verify_queued';
export const EvVerifyAdmitted = 'verify_admitted';

/**
 * Go: acquireResources — takes req's resources for one dispatch of stepID (admission, then merge locks) and
 * answers the release of them all (reverse order, idempotent). All or nothing; an aborted signal gives back what was
 * taken and rejects.
 */
export async function acquireResources(d: DriverCore, signal: AbortSignal, stepID: string, req: ResourceRequest): Promise<() => void> {
  let held: (() => void)[] = [];
  const releaseAll = (): void => {
    for (let i = held.length - 1; i >= 0; i--) held[i]!();
    held = [];
  };
  if (req.admission) {
    held.push(await awaitAdmission(d, signal, stepID));
  }
  if ((req.mergeKeys ?? []).length > 0) {
    try {
      held.push(await takeMergeLocks(d, signal, req.mergeKeys ?? []));
    } catch (err) {
      releaseAll();
      throw err;
    }
  }
  return releaseAll;
}

/**
 * Go: awaitAdmission — asks the heavy-run queue for this dispatch and waits for the grant (verify_queued and
 * StepQueued while it waits, verify_admitted at the grant). Answers the slot's release.
 */
export async function awaitAdmission(d: DriverCore, signal: AbortSignal, stepID: string): Promise<() => void> {
  const admission = d.cfg.admission ?? null;
  if (admission === null) return () => {};
  const since = now(d);
  const t = admission.enter({ wi: d.wi.id, step: stepID, priority: await priority(d), since });
  // Go: select { case <-t.Ready(): … default: } — a ready() already settled (after its own promise jobs, which run
  // before the macrotask turn below) answers at once, with no queued event
  let ready = false;
  const readyP = t.ready().then(() => {
    ready = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (ready) return () => t.release();
  const [pos, reason] = t.state();
  await emit(d, EvVerifyQueued, { step: stepID, reason, position: pos, since: rfc3339Nano(since) });
  fact(d, { kind: 'step_queued', step: stepID, reason });
  const aborted = new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
  await Promise.race([readyP, aborted]);
  if (ready) {
    await emit(d, EvVerifyAdmitted, { step: stepID, queued_ms: now(d).getTime() - since.getTime() });
    return () => t.release();
  }
  t.release();
  throw new Error(`driver: step ${stepID} left the verification queue: ${errText(signal.reason)}`, { cause: signal.reason });
}

/** Go: priority — the work item's priority (work-item.json; "" = normal or unreadable). */
export async function priority(d: DriverCore): Promise<string> {
  try {
    return (await readWorkItemDoc(d.wi.capsuleDir)).priority ?? '';
  } catch {
    return '';
  }
}

/**
 * Go: takeMergeLocks — the per-repo merge lock of every key, deduplicated and in sorted order, and the release of
 * them all.
 */
export async function takeMergeLocks(d: DriverCore, signal: AbortSignal, keys: readonly string[]): Promise<() => void> {
  const forge = d.cfg.forge ?? null;
  if (forge === null) throw new Error('this daemon has no forge binding: the per-repo merge lock cannot be taken');
  const ordered = [...new Set(keys)].sort(byteCompare);
  const held: (() => void)[] = [];
  const release = (): void => {
    for (let i = held.length - 1; i >= 0; i--) held[i]!();
  };
  for (const k of ordered) {
    try {
      held.push(await forge.lockRepo(signal, k));
    } catch (err) {
      release();
      throw new Error(`taking the merge lock of ${k}: ${errText(err)}`, { cause: err });
    }
  }
  return release;
}

/**
 * Go: acquireStepResources — takes what an agent step declares (`resources`) for one dispatch; a step declaring
 * nothing holds nothing (a no-op release). Rejects for an unreadable origin or a missing forge binding (the caller
 * parks on it: blockOnResources).
 */
export async function acquireStepResources(d: DriverCore, signal: AbortSignal, stepID: string): Promise<() => void> {
  const s = d.workflow.step(stepID);
  if (s === null || !declares(s.resources)) return () => {};
  const res = s.resources;
  const req: ResourceRequest = { admission: res.heavy() };
  // A step inside the lane's landing-lock interval already runs under the interval's lease of the same repository
  // and target branch: taking a single-dispatch lease again would queue behind the interval's own grant (decided Q1).
  if (res.holds(workflow.LockMerge) && !inLeaseInterval(d, stepID)) {
    const forge = d.cfg.forge ?? null;
    if (forge === null) throw new Error('the step declares the merge lock and this daemon has no forge binding');
    const dirs = (d.claimRepos ?? []).map((r) => repoDir(d, r));
    let keys: string[];
    try {
      keys = await mergeLockKeys(signal, forge.commandEnv(), dirs);
    } catch (kerr) {
      throw new Error(`the step declares the merge lock: ${errText(kerr)}`, { cause: kerr });
    }
    req.mergeKeys = keys;
  }
  return acquireResources(d, signal, stepID, req);
}

/** Go: stepDeclaresResources — whether a dispatch of stepID holds declared resources (it keeps no warm window). */
export function stepDeclaresResources(d: DriverCore, stepID: string): boolean {
  const s = d.workflow.step(stepID);
  return s !== null && declares(s.resources);
}

/**
 * Go: blockOnResources — parks the workflow when a step's declared resources cannot be taken. Resolves Go's stop
 * (false once the park is written); rejects when the park write failed (Go: true, err).
 */
export async function blockOnResources(d: DriverCore, stepID: string, cause: unknown): Promise<boolean> {
  const reason = `step ${stepID} declares resources the daemon could not take: ${errText(cause)}; fix the cause, then resume the work item (\`pf resume <wi>\`)`;
  try {
    await transition(d, { kind: TransBlocked, stepID, reason, spawnN: currentSpawnN(d) });
  } catch (terr) {
    throw new Error(`driver: resource park write failed: ${errText(terr)}`, { cause: terr });
  }
  await emit(d, 'blocked', { step: stepID, reason, report: false });
  return false;
}

/** originURLTimeout bounds one origin URL read, in ms. */
export const originURLTimeout = 60_000;

/** Go: originURL — the origin URL of the clone at dir (`git remote get-url origin` under the forge's env). */
export async function originURL(signal: AbortSignal, env: string[] | null, dir: string): Promise<string> {
  const bound = AbortSignal.any([signal, AbortSignal.timeout(originURLTimeout)]);
  const r = await command(bound, taskrepoEnv(env), dir, 'remote', 'get-url', 'origin').run();
  if (r.err !== null) {
    throw new Error(`git remote get-url origin: ${r.err.message}: ${r.stderr.trim()}`, { cause: r.err });
  }
  return r.stdout;
}

/** Go: mergeLockKey — the merge-lock identity of the clone at dir: its origin URL normalized (originKey). */
export async function mergeLockKey(signal: AbortSignal, env: string[] | null, dir: string): Promise<string> {
  const out = await originURL(signal, env, dir);
  const k = originKey(out);
  if (k === '') throw new Error(`${dir} has no origin URL`);
  return k;
}

/** Go: originKey — a remote URL normalized to the repository it names (host/path lower-cased, or a cleaned local path). */
export function originKey(raw: string): string {
  const u = gotext.trimSpace(raw);
  if (u === '') return '';
  let host = '';
  let path = u;
  const sep = u.indexOf('://');
  if (sep >= 0) {
    const scheme = u.slice(0, sep);
    const rest = u.slice(sep + 3);
    const parsed = goParseURL(u);
    if (parsed !== null && parsed.host !== '') {
      host = goHostname(parsed.host);
      path = parsed.path;
    } else if (parsed !== null) {
      path = parsed.path; // file:///path
    } else if (scheme.toLowerCase() === 'file') {
      path = rest;
    }
  } else {
    const i = u.indexOf(':');
    if (i > 0 && !u.slice(0, i).includes('/')) {
      host = u.slice(0, i);
      path = u.slice(i + 1);
      const at = host.lastIndexOf('@');
      if (at >= 0) host = host.slice(at + 1);
    }
  }
  path = path.replace(/\/+$/, '');
  if (path.endsWith('.git')) path = path.slice(0, -'.git'.length);
  if (host === '') return goCleanPath(path);
  return gotext.goToLower(host + '/' + path.replace(/^\/+|\/+$/g, ''));
}

/** Go: mergeLockKeys — the merge-lock keys of the clones in dirs. */
export async function mergeLockKeys(signal: AbortSignal, env: string[] | null, dirs: readonly string[]): Promise<string[]> {
  const keys: string[] = [];
  for (const dir of dirs) keys.push(await mergeLockKey(signal, env, dir));
  return keys;
}
