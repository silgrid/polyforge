// gitdirs.ts — the "capsule retention" row of `pf doctor` (Go: internal/polyforge/cli/doctor_gitdirs.go). Run once per
// Cell: it scans that Cell's external git dirs (<data-dir>/cells/<profile>/
// git/<wi>.git and their .git.quarantined.<ts> scenes), the staged adopt
// chains (<cell-dir>/adopt/<wi>.git) and the capsules, live and set aside,
// of that Cell's workspaces. The runtime never deletes them; this row
// reports them and `--prune-capsules` slims (a wrapped work item's capsule,
// to artifacts/ + capsule.json) or deletes (the rest) exactly the ones it
// calls reclaimable or retired.
//
// An entry is prunable only when ALL hold: its work item's aihub state is
// terminal (a live capsule: wrapped only); its newest change is older than
// 14 days; the station answers GET /status and names no job for it; and,
// for a capsule, no task-repo clone under repos/ carries an uncommitted
// change or a commit neither its own nor the workspace's .repo/<name>
// remote-tracking refs carry — such a capsule is kept whole, with the work
// item's git dirs. aihub unreachable, an unknown work item or an unreadable
// entry is "unknown": counted, never deleted. The station down prunes
// nothing. Local facts come first, so the run reads only what a verdict
// needs: one list per mapped project for many owners, per id otherwise; only
// a terminal work item's entry is walked.

import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { AihubClient } from '@polyforge/hub';
import { CapsuleJSON, DirArtifacts, DirRepos, CapsuleIdentity as Identity, projectOfRef } from '@polyforge/contract/host';
import { decode, wistatus } from '../../../../contract/index.ts';
import { isRepoClone, repoCloneDir } from '@polyforge/workspace';
import { missing, pathError, readDir, walkDir } from './gofs.ts';
import { ownsCapsule, proxyClient, type DoctorRun, type Env } from './ladder.ts';
import { probeGit } from './proc.ts';
import { capRows, fmtSize, startStation, type Row } from './report.ts';

/** the age past which a terminal work item's git dir, scene or wrapped capsule is prunable */
export const gitDirRetentionMs = 14 * 24 * 3600 * 1000;
/** the page a project list asks for (aihub's list cap) */
export const gitDirListLimit = 1000;

/** One scanned entry. */
export interface RetainedDir {
  path: string;
  /** "" when the owning work item could not be read */
  wi: string;
  quarantined: boolean;
  /** a capsule dir (live or set aside), not an external git dir */
  capsule: boolean;
  /** a capsule holding nothing but artifacts/ and capsule.json */
  slimmed: boolean;
  /** the prune slims it instead of deleting it */
  slim: boolean;
  /** measureDir's sum; 0 for an entry never walked */
  size: number;
  /** the entry's own mtime (ms); measureDir raises it to the newest under it */
  newest: number;
  /** non-empty: the entry could not be read */
  err: string;
}

export const retReclaimable = 'reclaimable';
export const retRetired = 'retired';
export const retRetained = 'retained';
export const retUnknown = 'unknown';

const newDir = (path: string, over: Partial<RetainedDir> = {}): RetainedDir => ({
  path, wi: '', quarantined: false, capsule: false, slimmed: false, slim: false, size: 0, newest: 0, err: '', ...over,
});

/** Go capsuleNameProject: the project a capsule directory's name carries (<project>-<seq>, a scene's suffix dropped), or "". */
export function capsuleNameProject(name: string): string {
  const i = name.indexOf('.quarantined.');
  if (i >= 0) name = name.slice(0, i);
  return projectOfRef(name);
}

/** Go capsuleProject: the project of a capsule directory — its capsule.json's, else its name's ("" when neither says). */
export function capsuleProject(dir: string): string {
  const id = readIdentity(dir);
  if (id !== null && id.project !== '') return id.project;
  return capsuleNameProject(basename(dir));
}

/** capsule.json's work item and project (null when it does not read or decode: Go's json.Unmarshal into capsule.Identity failing). */
function readIdentity(dir: string): { wi: string; project: string } | null {
  let raw: string;
  try {
    raw = readFileSync(join(dir, CapsuleJSON), 'utf8');
  } catch {
    return null;
  }
  try {
    const id = decode(Identity, raw) as Identity | null | undefined;
    return { wi: id?.work_item_id ?? '', project: id?.project ?? '' };
  } catch {
    return null;
  }
}

/** the only top-level entries a slimmed capsule keeps */
const slimKeeps = new Set([DirArtifacts, CapsuleJSON]);

/** Go slimmedCapsule: a capsule that already holds nothing but artifacts/ and capsule.json. */
function slimmedCapsule(dir: string): boolean {
  try {
    return readDir(dir).every((e) => slimKeeps.has(e.name));
  } catch {
    return false;
  }
}

/** Go slimCapsule: removes every top-level entry of a capsule but artifacts/ and capsule.json. */
function slimCapsule(dir: string): Error | null {
  let entries;
  try {
    entries = readDir(dir);
  } catch (e) {
    return e as Error;
  }
  for (const e of entries) {
    if (slimKeeps.has(e.name)) continue;
    const err = removeAll(join(dir, e.name));
    if (err !== null) return err;
  }
  return null;
}

/** os.RemoveAll (a missing path is no error). */
function removeAll(p: string): Error | null {
  try {
    rmSync(p, { recursive: true, force: true });
    return null;
  } catch (e) {
    return pathError('unlinkat', p, e);
  }
}

/** Removes the Cell's links (`<cell-dir>/capsules/<wi>`) to capsules that are gone, but for a daemon job's; a capsule that lives there is no link. */
function pruneCapsuleLinks(dataDir: string, live: Set<string>): string[] {
  const root = join(dataDir, 'capsules');
  if (!existsSync(root)) return [];
  const gone = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isSymbolicLink() && !live.has(e.name) && !existsSync(join(root, e.name))).map((e) => join(root, e.name));
  for (const link of gone) rmSync(link, { force: true });
  return gone;
}

/** Go statDir: an entry's own mtime, the floor of its newest change. */
function statDir(d: RetainedDir): RetainedDir {
  try {
    d.newest = lstatSync(d.path).mtimeMs;
  } catch (e) {
    d.err = pathError('lstat', d.path, e).message;
  }
  return d;
}

/** Go measureDir: walks an entry for its size and newest change (no symlink followed); an entry to be slimmed sizes only what the slim removes. */
export function measureDir(d: RetainedDir): RetainedDir {
  const err = walkDir(d.path, (p, _e, werr) => {
    if (werr !== null) return werr;
    let st;
    try {
      st = lstatSync(p);
    } catch (e) {
      return pathError('lstat', p, e);
    }
    const rel = p.startsWith(d.path + '/') ? p.slice(d.path.length + 1) : '';
    const top = rel.split('/')[0]!;
    const kept = d.slim && slimKeeps.has(top);
    if (st.isFile() && !kept) d.size += st.size;
    if (st.mtimeMs > d.newest) d.newest = st.mtimeMs;
    return undefined;
  });
  if (err !== null) d.err = err.message;
  return d;
}

/** The row's one walk (a test seam: the tests pin which entries take it). */
export const gitdirsSeams = { measureEntry: measureDir as (d: RetainedDir) => RetainedDir };

/**
 * Go scanRetainedDirs: the external git dirs and scenes under the Cell
 * dir's git/, the staged adopt chains under its adopt/, and the capsules of
 * every workspace (of a shared workspace, the ones owns attributes to this
 * Cell; owns null = every capsule).
 */
export function scanRetainedDirs(dataDir: string, wss: readonly string[], owns: ((ws: string, project: string) => boolean) | null): { dirs: RetainedDir[]; errs: string[] } {
  const out: RetainedDir[] = [];
  const errs: string[] = [];
  const gitRoot = join(dataDir, 'git');
  let entries: ReturnType<typeof readDir> = [];
  try {
    entries = readDir(gitRoot);
  } catch (e) {
    if (!missing(e)) errs.push(`${gitRoot}: ${(e as Error).message}`);
  }
  for (const e of entries) {
    if (!e.isDir) continue;
    const name = e.name;
    const q = name.indexOf('.git.quarantined.');
    const d = newDir(join(gitRoot, name));
    if (q > 0 && q + '.git.quarantined.'.length < name.length) {
      d.wi = name.slice(0, q);
      d.quarantined = true;
    } else if (name.endsWith('.git') && name.length > '.git'.length) {
      d.wi = name.slice(0, -'.git'.length);
    } else {
      continue; // askpass/ and anything else the runtime keeps there
    }
    out.push(statDir(d));
  }
  // the staged adopt chains (<data-dir>/adopt/<wi>.git); a dot entry is a staging cut short
  const adoptRoot = join(dataDir, 'adopt');
  let adopted: ReturnType<typeof readDir> = [];
  try {
    adopted = readDir(adoptRoot);
  } catch (e) {
    if (!missing(e)) errs.push(`${adoptRoot}: ${(e as Error).message}`);
  }
  for (const e of adopted) {
    if (!e.name.endsWith('.git')) continue;
    const wi = e.name.slice(0, -'.git'.length);
    if (wi !== '' && e.isDir && !wi.startsWith('.')) out.push(statDir(newDir(join(adoptRoot, e.name), { wi })));
  }
  for (const ws of wss) {
    const capRoot = join(ws, 'capsules');
    let caps;
    try {
      caps = readDir(capRoot);
    } catch (e) {
      if (!missing(e)) errs.push(`${capRoot}: ${(e as Error).message}`);
      continue;
    }
    for (const e of caps) {
      if (!e.isDir) continue;
      const d = newDir(join(capRoot, e.name), { capsule: true, quarantined: e.name.includes('.quarantined.') });
      let project = '';
      const id = readIdentity(d.path);
      if (id !== null) {
        d.wi = id.wi;
        project = id.project;
      }
      if (project === '') project = capsuleNameProject(e.name);
      if (owns !== null && !owns(ws, project)) continue; // another Cell's capsule in a shared workspace
      d.slimmed = slimmedCapsule(d.path);
      out.push(statDir(d));
    }
  }
  return { dirs: out, errs };
}

/** Go terminalState: an aihub status no work item leaves. */
export function terminalState(state: string): boolean {
  return wistatus.isTerminal(state);
}

/** Go keepLocally: judges an entry from local facts alone (ok=false: the owner's state decides). */
function keepLocally(d: RetainedDir, live: Set<string>, nowMs: number): string | null {
  if (d.err !== '' || d.wi === '') return retUnknown;
  if (d.slimmed || live.has(d.wi) || nowMs - d.newest <= gitDirRetentionMs) return retRetained;
  return null;
}

/** Go prunableOwner: any terminal state, except that a live capsule is pruned (slimmed) only for a done work item. */
export function prunableOwner(d: RetainedDir, state: string): boolean {
  if (d.capsule && !d.quarantined) return state === wistatus.StatusDone;
  return terminalState(state);
}

/** Go classifyRetained: judges one entry (state "" = not read). */
function classifyRetained(d: RetainedDir, state: string, live: Set<string>, nowMs: number): string {
  if (d.err !== '' || d.wi === '' || state === '') return retUnknown;
  if (!prunableOwner(d, state) || live.has(d.wi) || nowMs - d.newest <= gitDirRetentionMs) return retRetained;
  return d.quarantined ? retRetired : retReclaimable;
}

/**
 * Go workItemStates: each owner's aihub status ("" = not read). More owners
 * than mapped projects are read with one list per project (stopping once
 * every owner is named), then per id for the rest; otherwise per id.
 */
export async function workItemStates(client: AihubClient, projects: readonly string[], owners: readonly string[]): Promise<Map<string, string>> {
  const states = new Map<string, string>();
  if (owners.length > projects.length) {
    const want = new Set(owners);
    for (const p of projects) {
      if (states.size === owners.length) break;
      let raw: Buffer | null;
      try {
        raw = await client.listWorkItemsFilteredRaw({ project: p, limit: gitDirListLimit });
      } catch {
        continue; // its owners fall to the per-id read
      }
      let page: { items?: unknown } | null;
      try {
        page = JSON.parse((raw ?? Buffer.from('null')).toString('utf8')) as { items?: unknown } | null;
      } catch {
        continue;
      }
      if (page !== null && (typeof page !== 'object' || Array.isArray(page))) continue;
      const items = page !== null && Array.isArray(page.items) ? (page.items as unknown[]) : [];
      for (const wi of items) {
        if (typeof wi !== 'object' || wi === null) continue;
        const id = (wi as { id?: unknown }).id;
        const status = (wi as { status?: unknown }).status;
        if (typeof id === 'string' && want.has(id)) states.set(id, typeof status === 'string' ? status : '');
      }
    }
  }
  for (const id of owners) {
    if (states.has(id)) continue;
    states.set(id, '');
    try {
      states.set(id, (await client.getWorkItem(id)).status ?? '');
    } catch {
      // unread: unknown
    }
  }
  return states;
}

/**
 * Go sceneHoldsUnmergedWork: why a capsule must not be pruned — one of its
 * task-repo clones carries an uncommitted change or a commit no fresh
 * remote-tracking ref carries; an unreadable repos/ or clone keeps it too.
 */
export async function sceneHoldsUnmergedWork(env: Env, capsuleDir: string): Promise<{ reason: string; keep: boolean }> {
  const reposDir = join(capsuleDir, DirRepos);
  let entries;
  try {
    entries = readDir(reposDir);
  } catch (e) {
    if (missing(e)) return { reason: '', keep: false };
    return { reason: 'repos/ unreadable: ' + (e as Error).message, keep: true };
  }
  // <ws>/capsules/<name>: <ws>/.repo/<name> is the clone the workspace keeps fetched
  const ws = dirname(dirname(capsuleDir));
  for (const e of entries) {
    if (!e.isDir) continue;
    const clone = join(reposDir, e.name);
    if (!isRepoClone(clone)) continue;
    const r = await cloneHoldsUnmergedWork(env, clone, repoCloneDir(ws, e.name));
    if (r.keep) return { reason: e.name + ': ' + r.reason, keep: true };
  }
  return { reason: '', keep: false };
}

/** Go cloneHoldsUnmergedWork: why one task-repo clone must not be pruned (read-only, no fetch). */
async function cloneHoldsUnmergedWork(env: Env, clone: string, upstream: string): Promise<{ reason: string; keep: boolean }> {
  let dirty: string;
  try {
    dirty = await probeGit(env, clone, 'status', '--porcelain');
  } catch (e) {
    return { reason: (e as Error).message, keep: true };
  }
  if (dirty.trim() !== '') return { reason: 'uncommitted changes', keep: true };
  let unpushed: string;
  try {
    unpushed = await probeGit(env, clone, 'rev-list', '--all', '--not', '--remotes');
  } catch (e) {
    return { reason: (e as Error).message, keep: true };
  }
  const shas = unpushed.split(/\s+/).filter((s) => s !== '');
  if (shas.length === 0) return { reason: '', keep: false };
  let left: string;
  try {
    left = await probeGit(env, upstream, 'rev-list', '--count', ...shas, '--not', '--remotes');
  } catch (e) {
    return { reason: 'commits on no remote-tracking ref (unreadable fresher .repo view: ' + (e as Error).message + ')', keep: true };
  }
  const t = left.trim();
  const n = /^[+-]?[0-9]+$/.test(t) ? Number(t) : NaN;
  if (Number.isNaN(n) || n > 0) return { reason: 'commits on no remote-tracking ref', keep: true };
  return { reason: '', keep: false };
}

/** The live job set of a run's status. */
export function liveJobs(r: DoctorRun): Set<string> {
  return new Set(r.status.jobs.map((j) => j.work_item_id));
}

/**
 * Go capsuleRetentionCheck: every class's count, the size of the
 * reclaimable and retired ones and, with --prune-capsules, slims or removes
 * those.
 */
export async function capsuleRetentionCheck(r: DoctorRun, dataDir: string, now: Date): Promise<Row> {
  const nowMs = now.getTime();
  const { dirs, errs } = scanRetainedDirs(dataDir, r.present, (ws, p) => ownsCapsule(r, ws, p));
  const live = liveJobs(r);
  const classes: string[] = new Array(dirs.length).fill('');
  const owners: string[] = [];
  const asked = new Set<string>();
  dirs.forEach((d, i) => {
    const cls = keepLocally(d, live, nowMs);
    if (cls !== null) classes[i] = cls;
    else if (!asked.has(d.wi)) {
      asked.add(d.wi);
      owners.push(d.wi);
    }
  });
  let states = new Map<string, string>();
  if (r.reachOK && owners.length > 0) states = await workItemStates(proxyClient(r), r.cfg.mapping.projects(), owners);
  for (let i = 0; i < dirs.length; i++) {
    if (classes[i] !== '') continue;
    let d = dirs[i]!;
    const state = states.get(d.wi) ?? '';
    if (prunableOwner(d, state)) {
      d.slim = d.capsule && state === wistatus.StatusDone;
      d = gitdirsSeams.measureEntry(d); // only an entry a prune may act on is walked
      dirs[i] = d;
    }
    classes[i] = classifyRetained(d, state, live, nowMs);
  }
  // a prune must not delete work no remote carries: such a capsule is kept,
  // and so are the work item's git dirs
  const kept: string[] = [];
  const keptScene = new Map<string, string>();
  for (let i = 0; i < dirs.length; i++) {
    if (classes[i] !== retReclaimable && classes[i] !== retRetired) continue;
    const d = dirs[i]!;
    const h = await sceneHoldsUnmergedWork(r.env, d.path);
    if (h.keep) {
      classes[i] = retRetained;
      keptScene.set(d.wi, h.reason);
      kept.push(d.path + ' (' + h.reason + ')');
    }
  }
  for (let i = 0; i < dirs.length; i++) {
    const d = dirs[i]!;
    if ((classes[i] !== retReclaimable && classes[i] !== retRetired) || d.wi === '') continue;
    const reason = keptScene.get(d.wi);
    if (reason !== undefined) {
      classes[i] = retRetained;
      kept.push(d.path + ' (scene kept: ' + reason + ')');
    }
  }
  const counts = new Map<string, { n: number; size: number }>();
  const doomed: RetainedDir[] = [];
  dirs.forEach((d, i) => {
    const cls = classes[i]!;
    const t = counts.get(cls) ?? { n: 0, size: 0 };
    t.n++;
    t.size += d.size;
    counts.set(cls, t);
    if (cls === retReclaimable || cls === retRetired) doomed.push(d);
  });
  const parts: string[] = [];
  for (const cls of [retReclaimable, retRetired, retRetained, retUnknown]) {
    const t = counts.get(cls) ?? { n: 0, size: 0 };
    parts.push(cls === retReclaimable || cls === retRetired ? `${cls} ${t.n} (${fmtSize(t.size)})` : `${cls} ${t.n}`);
  }
  let detail = `capsules, set-aside scenes, external git dirs under ${join(dataDir, 'git')} and staged adopt chains under ${join(dataDir, 'adopt')}: ${parts.join(', ')} — reclaimable/retired = a wrapped, failed or canceled work item's git dir / adopt chain / set-aside dir, or a wrapped work item's capsule, untouched for more than 14 days and not a daemon job; a wrapped work item's capsule is slimmed to artifacts/ + capsule.json, the others are deleted (sized: what a prune frees)`;
  if (!r.reachOK) detail += '; aihub unreachable: every entry not retained by its age or a daemon job is unknown';
  if (kept.length > 0) detail += '; kept for unmerged work: ' + kept.join('; ');
  let status = 'pass';
  const allErrs = [...errs];
  if (doomed.length > 0 && !r.pruneCapsules) {
    status = 'warn';
    detail += '; `pf doctor --prune-capsules` slims or removes the reclaimable and retired ones (nothing was deleted)';
  } else if (doomed.length > 0 && !r.sockOK) {
    status = 'warn';
    detail += `; nothing pruned: the daemon does not answer GET /status, so its live jobs are unknown — ${startStation} and re-run`;
  } else if (doomed.length > 0) {
    const removed: string[] = [];
    const slimmed: string[] = [];
    for (const d of doomed) {
      if (d.slim) {
        const err = slimCapsule(d.path);
        if (err !== null) {
          allErrs.push(`${d.path}: ${err.message}`);
          continue;
        }
        slimmed.push(d.path);
        continue;
      }
      const err = removeAll(d.path);
      if (err !== null) {
        allErrs.push(`${d.path}: ${err.message}`);
        continue;
      }
      removed.push(d.path);
    }
    if (removed.length > 0 || slimmed.length === 0) detail += `; pruned ${removed.length}: ${removed.join('; ')}`;
    if (slimmed.length > 0) detail += `; slimmed ${slimmed.length} to artifacts/ + capsule.json: ${slimmed.join('; ')}`;
  } else if (r.pruneCapsules) {
    detail += '; nothing to prune';
  }
  const links = r.pruneCapsules && r.sockOK ? pruneCapsuleLinks(dataDir, live) : [];
  if (links.length > 0) detail += '; links to missing capsules removed: ' + links.join('; ');
  for (const d of dirs) if (d.err !== '') allErrs.push(d.path + ': ' + d.err);
  if (allErrs.length > 0) {
    status = 'warn';
    detail += '; not checked: ' + capRows(allErrs).join('; ');
  }
  return [status, detail];
}
