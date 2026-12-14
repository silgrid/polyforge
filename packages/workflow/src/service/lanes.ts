// lanes.ts — the lane reads over one lane set: what pf's queue, workflows
// and doctor verbs, the station's settings service and work-item pages
// share (polyforge#286 dev.29 C2; Go: internal/polyforge/cli/
// verbs_aihub.go's lane helpers). Each function builds on workflow() over
// one factory root (the daemon's installed set) and, where a Cell's mapping
// resolves it, the workspace's own lanes; the Cell wiring (the daemon's
// facts, the routed mapping) stays with the callers, injected: this
// package cannot see settings' Plan or workitem's lane pins, so it takes
// them structurally (ProjectMap, a normalized LanePin).

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { type LaneHeader, type LanePin } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import { wistatus } from '@polyforge/contract/host';
import type { cli as wire } from '@polyforge/contract/host';
import { laneRegistry, workflow } from './index.ts';

/** One lane set's reads (the lanes face of `workflow()`). */
export type LaneSet = ReturnType<typeof workflow>['lanes'];

/**
 * The Cell mapping's project→workspace view the lane reads resolve
 * workspaces with (settings' Plan satisfies this structurally; an unmapped
 * project is read as no workspace).
 */
export interface ProjectMap {
  workspaceFor(project: string): string;
}

/** The routed Cell's wiring laneOf reads (pf's CliContext satisfies this structurally). */
export interface LaneOfSource {
  /** the daemon's installed lane set (the workflows dir), or null when the daemon does not answer */
  workflowsDir(): Promise<string | null>;
  /** the routed Cell's mapping */
  routedCellMapping(): Promise<{ plan: ProjectMap; file: string }>;
  /** the routed Cell's AIHub, for a lane pinned to the registry */
  aihub(): Promise<{ doRaw(method: string, path: string, body?: unknown): Promise<Buffer | null> }>;
}

/** The lanes of one lane set: the factory's, or the workspace's own where it declares any (the daemon's set is version 1). */
export function lanesAt(factory: string, workspace = '') {
  return workflow({ factory, workspace: workspace || factory, version: 1 }).lanes;
}

/**
 * inspectLanes: one lane set's entries with each lane's header or its
 * contract errors (a lane that does not load is listed with its errors,
 * not skipped).
 */
export async function inspectLanes(factory: string, workspace = '') {
  statSync(factory);
  const lanes = lanesAt(factory, workspace);
  const entries = await lanes.list();
  return Promise.all(entries.map(async ({ name, source }) => {
    const dir = source === 'workspace' ? join(workspace, '.polyforge', 'workflows', name) : join(factory, name);
    try {
      return { name, source, dir, header: (await lanes.read(name)).header, errors: [] as string[] };
    } catch (e) {
      return { name, source, dir, header: null, errors: [`${join(dir, 'LANE.md')}: ${errorText(e)}`] };
    }
  }));
}

/** The headers of every lane of one set that loads (contract errors skip the lane). */
export async function laneHeaders(factory: string, workspace: string) {
  return (await inspectLanes(factory, workspace)).flatMap(l => l.header ?? []);
}

/** The mapping's workspace of one project ('' when it maps none). */
export function workspaceFor(plan: ProjectMap, project: string) {
  try { return plan.workspaceFor(project); } catch { return ''; }
}

/** The lane set of each project of one mapping: its workspace's own lanes, else the factory's. */
export function projectLaneSets(root: string, plan: ProjectMap) {
  return (project: string) => lanesAt(root, workspaceFor(plan, project));
}

// Missing or unreadable lanes never exempt a work item from preparation.
export function requiresAcceptance(lane: LaneHeader | null) { return lane?.acceptance !== 'none'; }

/** The lane of one bound ticket, cached per project/bundle: null when it is off the set or unreadable. */
export function laneResolver(f: { workflowsDir: string }, plan: ProjectMap) {
  const cache = new Map<string, Promise<LaneHeader | null>>();
  return (project: string, bundle: string) => {
    const key = `${project}/${bundle}`;
    if (!cache.has(key)) cache.set(key, laneFor(f.workflowsDir, plan, project, bundle));
    return cache.get(key)!;
  };
}

/** One bundle's header on the set the mapping resolves for its project (null when it is off the set or unreadable). */
export async function laneFor(root: string, plan: ProjectMap, project: string, bundle: string): Promise<LaneHeader | null> {
  if (!root) return null;
  try { return (await projectLaneSets(root, plan)(project).read(bundle)).header; } catch { return null; }
}

/** pf's laneOf rule: the routed Cell's lane of one bound ticket — no daemon answers null; a registry-pinned lane reads the registry through the Cell's AIHub. */
export async function laneOf(c: LaneOfSource, project: string, bundle: string, pin?: LanePin): Promise<LaneHeader | null> {
  const factory = await c.workflowsDir();
  if (!factory) return null;
  try {
    const { plan } = await c.routedCellMapping();
    if (!pin) return laneFor(factory, plan, project, bundle);
    const workspace = workspaceFor(plan, project) || factory;
    const registry = pin.source === 'registry' ? laneRegistry(await c.aihub(), project) : undefined;
    return (await lanesAt(factory, workspace).read(bundle, pin)).header;
  } catch { return null; }
}

export interface LaneMissing { id: string; slug?: string; bundle: string; code: string }

/**
 * The work items in preparation bound to a lane outside their workspace's
 * lane set (WFC-123): a claim refuses them and they stay queued. null =
 * none (or the set is unreadable, which is the doctor row's own report).
 */
export async function missingLanes(setOf: (project: string) => LaneSet, items: readonly Partial<wire.WIView>[]): Promise<LaneMissing[] | null> {
  const out: LaneMissing[] = [];
  const available = new Map<string, Set<string>>();
  for (const it of items) {
    const bundle = it.bundle_name;
    const project = it.project ?? '';
    if (!wistatus.PrepStatuses.includes(it.status ?? '') || !bundle) continue;
    if (!available.has(project)) {
      try { available.set(project, new Set((await setOf(project).list()).map(l => l.name))); }
      catch { continue; }
    }
    if (!available.get(project)!.has(bundle)) out.push({ id: it.id ?? '', slug: it.slug ?? '', bundle, code: 'WFC-123' });
  }
  if (!out.length) return null;
  return out.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
}

export function missingLanesText(rows: readonly LaneMissing[]): string {
  const parts = rows.map((m) => `${m.slug || m.id} (lane ${m.bundle})`);
  return `WFC-123: ${rows.length} queued work item(s) bound to a lane outside their workspace's lane set — a claim refuses them and they stay queued: ${parts.join(', ')}; re-bind each to a lane of the set (pf file edit <wi> --bundle <lane>) or cancel it`;
}
