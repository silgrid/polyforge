// rebuildables.ts — the "rebuildable artifacts" row of `pf doctor`
// (polyforge#286 dev.29 C8; Go: internal/polyforge/cli/
// doctor_rebuildables.go, polyforge#127). Run once per Cell: it reports —
// and `--prune-rebuildables` removes — the directories a repository
// declares (.polyforge/capsule-gc.conf, read from the mapped workspace's
// .repo/<name> clone's committed default branch) where they sit inside the
// terminal work items' capsules, without waiting for the 14-day retention.
// Only a probe-passing directory is ever removed; artifacts/, capsule.json,
// git state and local commits never move. A capsule in flight, held by a
// station job, of unreadable state, or a repository whose declaration
// cannot be proven, is kept and named; the default run deletes nothing and
// a prune removes nothing while the station is down.

import { dirname, join } from 'node:path';
import { DirRepos } from '@polyforge/pf-core/capsule';
import { isRepoClone, repoCloneDir } from '@polyforge/pf-core/layout';
import { probe, readCommitted, remove, type Declaration } from './capsulegc.ts';
import { readDir } from './gofs.ts';
import { isNotExist } from '@polyforge/pf-core/gostd';
import { liveJobs, scanRetainedDirs, terminalState, workItemStates, type RetainedDir } from './gitdirs.ts';
import { ownsCapsule, proxyClient, type DoctorRun } from './ladder.ts';
import { capRows, fmtSize, startStation, type Row } from './report.ts';

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** One removable directory of one prune run. */
interface GCCandidate {
  clone: string;
  rel: string;
  decl: Declaration;
}

/** Go rebuildablesCheck: the row. */
export async function rebuildablesCheck(r: DoctorRun, dataDir: string): Promise<Row> {
  const { dirs, errs } = scanRetainedDirs(dataDir, r.present, (ws, p) => ownsCapsule(r, ws, p));
  const live = liveJobs(r);
  const caps: RetainedDir[] = [];
  const owners: string[] = [];
  const asked = new Set<string>();
  for (const d of dirs) {
    if (!d.capsule) continue; // an external git dir holds no build products
    caps.push(d);
    if (d.err !== '' || d.wi === '' || live.has(d.wi) || asked.has(d.wi)) continue;
    asked.add(d.wi);
    owners.push(d.wi);
  }
  let states = new Map<string, string>();
  if (r.reachOK && owners.length > 0) states = await workItemStates(proxyClient(r), r.cfg.mapping.projects(), owners);
  const tallies = new Map<string, { terminal: number; size: number; kept: string[] }>();
  const wsOrder: string[] = [];
  const tally = (ws: string) => {
    let t = tallies.get(ws);
    if (t === undefined) {
      t = { terminal: 0, size: 0, kept: [] };
      tallies.set(ws, t);
      wsOrder.push(ws);
    }
    return t;
  };
  const candidates: GCCandidate[] = [];
  for (const d of caps) {
    const ws = dirname(dirname(d.path));
    const t = tally(ws);
    const keep = (why: string) => t.kept.push(d.path + ': ' + why);
    if (d.err !== '' || d.wi === '') {
      keep('unreadable');
      continue;
    }
    if (live.has(d.wi)) {
      keep('held by a daemon job');
      continue;
    }
    const state = states.get(d.wi) ?? '';
    if (state === '') {
      keep("the work item's aihub state could not be read");
      continue;
    }
    if (!terminalState(state)) {
      keep('the work item is ' + state);
      continue;
    }
    t.terminal++;
    const reposDir = join(d.path, DirRepos);
    let entries;
    try {
      entries = readDir(reposDir);
    } catch (e) {
      if (!isNotExist(e)) t.kept.push(reposDir + ': ' + errText(e));
      continue;
    }
    for (const e of entries) {
      if (!e.isDir) continue;
      const clone = join(reposDir, e.name);
      if (!isRepoClone(clone)) continue;
      // Q3=B: the declaration is the mapped workspace's .repo clone's committed default branch
      let decl: Declaration | null;
      try {
        decl = await readCommitted(r.env, repoCloneDir(ws, e.name), '');
      } catch (err) {
        t.kept.push(clone + ': the declaration could not be read: ' + errText(err));
        continue;
      }
      if (decl === null) continue; // declares nothing: the capsule keeps today's behavior (AC3)
      for (const rel of decl.dirs) {
        let tgt;
        try {
          tgt = await probe(r.env, clone, rel);
        } catch (err) {
          t.kept.push(clone + '/' + rel + ': ' + errText(err));
          continue;
        }
        if (tgt === null) continue; // not there: nothing to reclaim
        if (tgt.skip !== '') {
          t.kept.push(clone + '/' + rel + ': kept: ' + tgt.skip);
          continue;
        }
        t.size += tgt.size;
        candidates.push({ clone, rel, decl });
      }
    }
  }
  const parts: string[] = [];
  for (const ws of wsOrder) {
    const t = tallies.get(ws)!;
    let p = `${ws}: ${t.terminal} terminal capsule(s) no daemon job holds, ${fmtSize(t.size)} in declared rebuildable directories`;
    if (t.kept.length > 0) p += ' — kept: ' + capRows(t.kept).join('; ');
    parts.push(p);
  }
  let detail = 'the rebuildable build products `pf doctor --prune-rebuildables` may remove — the declared directories inside the terminal work items\' capsules, per workspace (logical bytes, what a prune frees): ';
  detail += parts.length === 0 ? 'no mapped workspace holds a capsule' : parts.join('; ');
  detail += "; a repository's declaration is its own, read from the committed default branch through the mapped workspace's .repo clone, and a repository that declares nothing changes nothing";
  let status = 'pass';
  const allErrs = [...errs];
  if (candidates.length > 0 && !r.pruneRebuildables) {
    status = 'warn';
    detail += '; `pf doctor --prune-rebuildables` removes the declared directories behind these numbers (nothing was deleted)';
  } else if (candidates.length > 0 && !r.sockOK) {
    status = 'warn';
    detail += `; nothing removed: the daemon does not answer GET /status, so its live jobs are unknown — ${startStation} and re-run`;
  } else if (candidates.length > 0) {
    const removed: string[] = [];
    for (const c of candidates) {
      try {
        remove(c.clone, c.rel);
      } catch (err) {
        allErrs.push(`${c.clone}/${c.rel}: ${errText(err)}`);
        continue;
      }
      removed.push(`${join(c.clone, c.rel)} (declared at ${c.decl.ref} ${c.decl.sha})`);
    }
    if (removed.length > 0) detail += `; removed ${removed.length}: ${capRows(removed).join('; ')}`;
  } else if (r.pruneRebuildables) {
    detail += '; nothing to remove';
  }
  if (allErrs.length > 0) {
    status = 'warn';
    detail += '; not checked: ' + capRows(allErrs).join('; ');
  }
  return [status, detail];
}
