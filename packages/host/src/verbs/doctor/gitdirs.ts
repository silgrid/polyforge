// The "capsule retention" row, once per Cell: the git dirs, scenes and capsules the runtime never deletes. It reports
// them; `--prune-capsules` slims a done work item's capsule and deletes the rest, `--prune-repos` takes only repos/.
// An entry is pruned only when its work item is terminal (a live capsule: done), its newest change is over 14 days old,
// the station answers and has no job for it, and no clone in it holds work that exists nowhere else. Anything unknown
// is counted, never deleted.
// Local facts are judged first, so only a terminal work item's entry is walked.

import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AihubClient } from '@polyforge/hub';
import { CapsuleJSON, DirArtifacts, DirRepos, CapsuleIdentity as Identity, projectOfRef } from '@polyforge/contract/host';
import { decode, wistatus } from '../../../../contract/index.ts';
import { removeRepos, unpushedWork } from '@polyforge/workspace';
import { missing, pathError, readDir, walkDir } from './gofs.ts';
import { ownsCapsule, proxyClient, type DoctorRun } from './ladder.ts';
import { probeGit } from './proc.ts';
import { capRows, fmtSize, startStation, type Row } from './report.ts';

/** after its newest change */
export const gitDirRetentionMs = 14 * 24 * 3600 * 1000;
/** AIHub's own cap for a list */
export const gitDirListLimit = 1000;

export interface RetainedDir {
  path: string;
  /** "" when the owning work item could not be read */
  wi: string;
  quarantined: boolean;
  /** a capsule dir (live or set aside), not an external git dir */
  capsule: boolean;
  /** it holds nothing but artifacts/ and capsule.json */
  slimmed: boolean;
  /** the prune slims it instead of deleting it */
  slim: boolean;
  /** 0 for an entry never walked */
  size: number;
  /** ms; measureDir raises it to the newest change under it */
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

/** From <project>-<seq>, a scene's suffix dropped; "" when it names none. */
export function capsuleNameProject(name: string): string {
  const i = name.indexOf('.quarantined.');
  if (i >= 0) name = name.slice(0, i);
  return projectOfRef(name);
}

/** From its capsule.json, else its name; "" when neither says. */
export function capsuleProject(dir: string): string {
  const id = readIdentity(dir);
  if (id !== null && id.project !== '') return id.project;
  return capsuleNameProject(basename(dir));
}

/** Null when capsule.json does not read or decode. */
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

/** all a slimmed capsule keeps */
const slimKeeps = new Set([DirArtifacts, CapsuleJSON]);

function slimmedCapsule(dir: string): boolean {
  try {
    return readDir(dir).every((e) => slimKeeps.has(e.name));
  } catch {
    return false;
  }
}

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

/** A missing path is no error. */
function removeAll(p: string): Error | null {
  try {
    rmSync(p, { recursive: true, force: true });
    return null;
  } catch (e) {
    return pathError('unlinkat', p, e);
  }
}

/** Removes the links to capsules that are gone, except a running job's. A capsule that lives there itself is no link. */
function pruneCapsuleLinks(dataDir: string, live: Set<string>): string[] {
  const root = join(dataDir, 'capsules');
  if (!existsSync(root)) return [];
  const gone = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isSymbolicLink() && !live.has(e.name) && !existsSync(join(root, e.name))).map((e) => join(root, e.name));
  for (const link of gone) rmSync(link, { force: true });
  return gone;
}

/** The entry's own mtime, the floor of its newest change. */
function statDir(d: RetainedDir): RetainedDir {
  try {
    d.newest = lstatSync(d.path).mtimeMs;
  } catch (e) {
    d.err = pathError('lstat', d.path, e).message;
  }
  return d;
}

/** Follows no symlink; an entry to be slimmed counts only what the slim removes. */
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

/** A seam: the tests pin which entries are walked. */
export const gitdirsSeams = { measureEntry: measureDir as (d: RetainedDir) => RetainedDir };

/** owns picks this Cell's capsules in a shared workspace; null = every capsule. */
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
  // staged adopt chains, <data-dir>/adopt/<wi>.git; a dot entry is a staging cut short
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

export function terminalState(state: string): boolean {
  return wistatus.isTerminal(state);
}

/** From local facts alone; null: the owner's state decides. */
function keepLocally(d: RetainedDir, live: Set<string>, nowMs: number): string | null {
  if (d.err !== '' || d.wi === '') return retUnknown;
  if (d.slimmed || live.has(d.wi) || nowMs - d.newest <= gitDirRetentionMs) return retRetained;
  return null;
}

/** Any terminal state, but a live capsule is slimmed only for a done work item. */
export function prunableOwner(d: RetainedDir, state: string): boolean {
  if (d.capsule && !d.quarantined) return state === wistatus.StatusDone;
  return terminalState(state);
}

/** state "" = not read. */
function classifyRetained(d: RetainedDir, state: string, live: Set<string>, nowMs: number): string {
  if (d.err !== '' || d.wi === '' || state === '') return retUnknown;
  if (!prunableOwner(d, state) || live.has(d.wi) || nowMs - d.newest <= gitDirRetentionMs) return retRetained;
  return d.quarantined ? retRetired : retReclaimable;
}

/** "" = not read. More owners than projects are read with one list per project, then per id for the rest. */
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
    }
  }
  return states;
}

export function liveJobs(r: DoctorRun): Set<string> {
  return new Set(r.status.jobs.map((j) => j.work_item_id));
}

export async function capsuleRetentionCheck(r: DoctorRun, dataDir: string, now: Date): Promise<Row> {
  const nowMs = now.getTime();
  const git = (dir: string, ...args: string[]) => probeGit(r.env, dir, ...args);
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
  const holdsRepos = (d: RetainedDir) => d.capsule && existsSync(join(d.path, DirRepos));
  const oldRepos: RetainedDir[] = [];
  for (let i = 0; i < dirs.length; i++) {
    if (classes[i] !== '') continue;
    let d = dirs[i]!;
    const state = states.get(d.wi) ?? '';
    const reposGo = r.pruneRepos && r.sockOK && terminalState(state) && holdsRepos(d);
    if (prunableOwner(d, state) || reposGo) {
      d.slim = d.capsule && state === wistatus.StatusDone;
      d = gitdirsSeams.measureEntry(d); // only an entry a prune may act on is walked
      dirs[i] = d;
    }
    classes[i] = classifyRetained(d, state, live, nowMs);
    if (reposGo && keepLocally(d, live, nowMs) === null) oldRepos.push(d);
  }
  // a prune must not delete work no remote has: such a capsule is kept, and so are the work item's git dirs
  const kept: string[] = [];
  const keptScene = new Map<string, string>();
  for (let i = 0; i < dirs.length; i++) {
    if (classes[i] !== retReclaimable && classes[i] !== retRetired) continue;
    const d = dirs[i]!;
    const reason = await unpushedWork(d.path, git);
    if (reason !== '') {
      classes[i] = retRetained;
      keptScene.set(d.wi, reason);
      kept.push(d.path + ' (' + reason + ')');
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
    detail += '; `pf doctor --prune-capsules` slims or removes the reclaimable and retired ones' + (r.pruneRepos ? '' : ' (nothing was deleted)');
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
  if (r.pruneRepos) {
    const cleared: string[] = [];
    const held: string[] = [];
    for (const d of oldRepos.filter(holdsRepos)) { // a capsule prune can have taken it already
      const reason = await unpushedWork(d.path, git);
      if (reason !== '') {
        held.push(`${d.path} (${reason})`);
        continue;
      }
      try {
        await removeRepos(d.path);
        cleared.push(d.path);
      } catch (e) {
        allErrs.push(`${d.path}: ${(e as Error).message}`);
      }
    }
    detail += cleared.length > 0 ? `; repositories removed from ${cleared.length}: ${cleared.join('; ')}` : '; no repositories to remove';
    if (held.length > 0) detail += '; repositories kept: ' + held.join('; ');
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
