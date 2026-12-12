// workitems_route.ts — GET /task/work-items: the work items of a running task's project an analysis compares its
// ticket against. Without q: every work item not finished yet, and those finished since the window's start (the
// project's last release or 30 days ago, whichever is earlier); a work item this Cell runs carries its capsule's
// current step and changed files. With q: a keyword search among the work items finished
// before the window (at most workItemsSearchCap).
//
// Reach: a task token only, its task running on this Cell; read only; the project is the task record's, never the
// request's, so a task reads its own project's work items and nothing else. The guard lets a token's GET through;
// this handler refuses the user face and a step token (DAEMON-403). The AIHub reads run on the Cell's own client.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ERROR_CODES, decode, wistatus, type api } from '../../../contract/index.ts';
import { CapsuleJSON, ExecutionJSON, Execution, Identity } from '../capsule/index.ts';
import { errorText } from '@polyforge/kernel';
import { parsePrepReport, releasePlanOf } from '../../../contract/index.ts';
import { StateRunning } from '../../../session/src/task/index.ts';
import { pathName } from '@polyforge/pf-engine/runtime/core';
import { command } from '../taskrepo/index.ts';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { answerError, answerJSON, type RouteRequest } from '../../../../apps/station/src/routes/index.ts';
import type { AnalysisFace } from './face.ts';

/** How far back finished work items are listed when the last release is more recent. */
export const workItemsWindowMs = 30 * 24 * 3600_000;
/** The most rows a keyword search answers. */
export const workItemsSearchCap = 20;
const listPage = 1000;
const gitTimeoutMs = 30_000;

/** One row of the answer. */
export interface WorkItemRow {
  id: string;
  slug: string;
  status: string;
  goal: string;
  bundle_name: string;
  updated_at: string;
  closed_at: string;
  /** the analysis facts; null = not recorded */
  components: string[] | null;
  foundational: boolean | null;
  /** item 1's expected paths, `<repo>:<path>` */
  paths: string[];
  /** set when this Cell runs the work item */
  local?: { current_step: string; changed: string[] };
}

/** The route's answer. */
export interface WorkItemsAnswer {
  project: string;
  /** the window's start: finished work items before it are reached through q only */
  since: string;
  /** the latest finished version ticket's close ("" = none) */
  last_release_at: string;
  q: string;
  items: WorkItemRow[];
}

/** GET /task/work-items[?q=]. */
export async function taskWorkItemsRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  const id = req.identity;
  if (id.kind !== 'task') {
    return answerError(ERROR_CODES.ErrDaemonForbidden, 'GET /task/work-items serves task agents only (the caller is no task process of this daemon)');
  }
  let project = '';
  let self = '';
  try {
    const t = await face.boundTasks().show(id.claims.step);
    if (t.state === StateRunning) {
      project = t.spec.project;
      self = t.spec.analysis_of ?? '';
    }
  } catch {
    project = '';
  }
  if (project === '') return answerError(ERROR_CODES.ErrDaemonNotFound, 'task ' + id.claims.step + ' of the caller is not running on this daemon');
  const q = (new URLSearchParams(req.rawQuery).get('q') ?? '').trim();
  let all: api.WorkItem[];
  try {
    all = await listProject(face, project);
  } catch (err) {
    return answerError(ERROR_CODES.ErrDaemonHubUnavailable, 'GET /task/work-items: the AIHub list of ' + project + ' failed: ' + errorText(err));
  }
  const answer = await workItemsOf(face, project, all.filter((w) => w.id !== self && w.slug !== self), q, face.now());
  return answerJSON(200, JSON.stringify(answer));
}

/** Every work item of project, every page followed. */
async function listProject(face: AnalysisFace, project: string): Promise<api.WorkItem[]> {
  const out: api.WorkItem[] = [];
  let after = '';
  for (;;) {
    const v = new URLSearchParams({ project, limit: String(listPage) });
    if (after !== '') v.set('after', after);
    const raw = await face.ports.hub.doRaw('GET', '/api/v1/work-items?' + v.toString());
    const page = JSON.parse((raw ?? Buffer.from('{}')).toString('utf8')) as { items?: api.WorkItem[] | null; next_cursor?: string };
    out.push(...(page.items ?? []));
    if (!page.next_cursor) return out;
    after = page.next_cursor;
  }
}

/** The answer over the project's work items (pure but for the local capsule reads). */
export async function workItemsOf(face: AnalysisFace, project: string, all: api.WorkItem[], q: string, now: Date): Promise<WorkItemsAnswer> {
  let lastRelease = '';
  for (const w of all) {
    if (w.status !== wistatus.StatusDone || (w.closed_at ?? '') === '') continue;
    if (releasePlanOf(w.attrs).plan !== null && w.closed_at! > lastRelease) lastRelease = w.closed_at!;
  }
  const monthAgo = new Date(now.getTime() - workItemsWindowMs).toISOString();
  const since = lastRelease !== '' && lastRelease < monthAgo ? lastRelease : monthAgo;
  const finishedBefore = (w: api.WorkItem): boolean => w.status === wistatus.StatusDone && Date.parse(w.closed_at ?? w.updated_at) < Date.parse(since);
  let picked: api.WorkItem[];
  if (q === '') {
    picked = all.filter((w) => (!wistatus.isTerminal(w.status)) || (w.status === wistatus.StatusDone && !finishedBefore(w)));
  } else {
    const needle = q.toLowerCase();
    picked = all
      .filter((w) => finishedBefore(w) && [w.slug, w.goal, w.content ?? ''].some((s) => s.toLowerCase().includes(needle)))
      .slice(0, workItemsSearchCap);
  }
  const items: WorkItemRow[] = [];
  for (const w of picked) items.push(await rowOf(face, w));
  return { project, since, last_release_at: lastRelease, q, items };
}

async function rowOf(face: AnalysisFace, w: api.WorkItem): Promise<WorkItemRow> {
  const attrs = (w.attrs ?? {}) as Record<string, unknown>;
  const comps = attrs['components'];
  const found = attrs['foundational'];
  const row: WorkItemRow = {
    id: w.id,
    slug: w.slug,
    status: w.status,
    goal: w.goal,
    bundle_name: w.bundle_name ?? '',
    updated_at: w.updated_at,
    closed_at: w.closed_at ?? '',
    components: Array.isArray(comps) ? comps.filter((c): c is string => typeof c === 'string') : null,
    foundational: typeof found === 'boolean' ? found : null,
    paths: parsePrepReport(w.content ?? '').paths.map((p) => p.repo + ':' + p.path),
  };
  if (wistatus.isHeld(w.status) && face.ports.jobHeld(w.id)) {
    const local = await localRun(face, w);
    if (local !== null) row.local = local;
  }
  return row;
}

/**
 * What this Cell's capsule of w shows: its current step and the files its repos changed since the capsule checked
 * them out (uncommitted included). null when the capsule cannot be read.
 */
async function localRun(face: AnalysisFace, w: api.WorkItem): Promise<{ current_step: string; changed: string[] } | null> {
  let dir: string;
  try {
    dir = join(face.ports.workspaceFor(w.project), 'capsules', pathName(w.slug, w.id));
  } catch {
    return null;
  }
  let step = '';
  let repos: Record<string, string> = {};
  try {
    step = decode(Execution, (await readFile(join(dir, ExecutionJSON))).toString('utf8'))?.current_step ?? '';
    repos = decode(Identity, (await readFile(join(dir, CapsuleJSON))).toString('utf8'))?.repos ?? {};
  } catch (err) {
    face.ports.log(`daemon: GET /task/work-items: the capsule of ${w.slug} unreadable: ${errorText(err)}`);
    return null;
  }
  const changed: string[] = [];
  for (const name of Object.keys(repos).sort()) {
    const sha = repos[name] ?? '';
    if (sha === '') continue;
    const r = await command(AbortSignal.timeout(gitTimeoutMs), null, join(dir, 'repos', name), 'diff', '--name-only', sha).run();
    if (r.err !== null) continue;
    for (const f of r.stdout.split('\n')) if (f.trim() !== '') changed.push(name + ':' + f.trim());
  }
  return { current_step: step, changed };
}
