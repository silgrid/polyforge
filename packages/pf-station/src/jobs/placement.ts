// placement.ts — the submit face's placement and missing-clone signalling (polyforge#286 dev.29 E2). Go:
// internal/polyforge/daemon/placement.go. A submit answer states where the claim will land — the Cell's machine id
// and the capsule landing path the claim itself resolves — and warns on every repo clone missing from the mapped
// workspace, still accepting. Warn-only throughout: a hub read that fails skips that part of the check.

import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { api } from '../../../contract/index.ts';
import { compareGo, pathEscape } from '@polyforge/pf-core/gostd';
import { CapsulesDir, repoCloneDir } from '../../../workspace/src/index.ts';
import type { JobsHubContext, JobsEngine } from './deps.ts';

/** Go submitPlacement: one submit's placement and missing-clone context. */
export interface SubmitPlacement {
  /** the Cell's machine id (the claim's target machine) */
  machineID: string;
  /** <mapped ws>/capsules/<path name>, the claim's own resolution */
  capsulePath: string;
  /** sorted; every checked repo whose clone is missing (null = none) */
  missingRepos: string[] | null;
}

/**
 * Go placementFor: one probed work item's placement — machine id, capsule landing path and every repo the claim
 * will clone whose clone is missing; null for an unmapped project (no placement exists to state).
 */
export async function placementFor(cell: JobsHubContext, probe: api.WorkItem, engine: JobsEngine): Promise<SubmitPlacement | null> {
  let ws: string;
  try {
    const plan = cell.plan();
    if (plan === null) return null;
    ws = plan.workspaceFor(probe.project);
  } catch {
    return null;
  }
  const p: SubmitPlacement = { machineID: cell.machineID, capsulePath: join(ws, CapsulesDir, engine.pathName(probe.slug, probe.id)), missingRepos: null };
  for (const name of (await claimRepoNames(cell, probe.id, probe.project)) ?? []) {
    if (!(await isRepoClone(repoCloneDir(ws, name)))) (p.missingRepos ??= []).push(name);
  }
  p.missingRepos?.sort(compareGo);
  return p;
}

/** workspace.IsRepoClone, read without blocking the station: dir's .git is a directory (a clone) or a file (a worktree). */
async function isRepoClone(dir: string): Promise<boolean> {
  try {
    const fi = await lstat(join(dir, '.git'));
    return fi.isDirectory() || fi.isFile();
  } catch {
    return false;
  }
}

/** The non-empty names of a JSON list of {name} objects (a repo_inventory or a project's repos). */
function namesOf(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const r of list) {
    const name = typeof r === 'object' && r !== null ? (r as { name?: unknown }).name : undefined;
    if (typeof name === 'string' && name !== '') out.push(name);
  }
  return out;
}

/** One GET's JSON body through the Cell's client (null when the read failed). */
async function getJSON(cell: Pick<JobsHubContext, 'hub'>, path: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await cell.hub.doRaw('GET', path);
    if (raw === null || raw.length === 0) return {};
    const v = JSON.parse(raw.toString('utf8')) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return null;
  }
}

/**
 * Go claimRepoNames: the repo names the claim will clone — the work item's frozen repo_inventory when it declares
 * one, else every repo of its project; null when either read fails (the check is silently skipped).
 */
export async function claimRepoNames(cell: Pick<JobsHubContext, 'hub'>, wi: string, project: string): Promise<string[] | null> {
  const view = await getJSON(cell, '/api/v1/work-items/' + pathEscape(wi));
  if (view === null) return null;
  const inventory = namesOf(view['repo_inventory']);
  if (inventory.length > 0) return inventory;
  const proj = await getJSON(cell, '/api/v1/projects/' + pathEscape(project));
  if (proj === null) return null;
  const names = namesOf(proj['repos']);
  return names.length > 0 ? names : null;
}

/**
 * Go warnMissingClones: the auto-pull face of the missing-clone warning — one stderr line naming every missing
 * clone of wi's claim; nothing blocked, a failed read skips it silently. log defaults to process.stderr.write.
 */
export async function warnMissingClones(cell: JobsHubContext, wi: string, engine: JobsEngine, log?: (line: string) => void): Promise<void> {
  let probe: api.WorkItem;
  try {
    probe = await cell.hub.getWorkItem(wi);
  } catch {
    return;
  }
  if (!probe || probe.id === '') return;
  const p = await placementFor(cell, probe, engine);
  if (p !== null && p.missingRepos !== null && p.missingRepos.length > 0) {
    (log ?? ((l: string) => void process.stderr.write(l)))(
      `daemon: auto claim ${wi}: no local clone under .repo/ for repo(s) ${p.missingRepos.join(', ')} — the claim clones fresh\n`,
    );
  }
}
