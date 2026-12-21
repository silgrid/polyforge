// lanes.ts — the lane reads over one lane set: what pf's queue, workflows
// and doctor verbs, the station's settings service and work-item pages
// share (Go: internal/polyforge/cli/
// verbs_aihub.go's lane helpers). Each function builds on workflow() over
// one factory root (the daemon's installed set) and, where a Cell's mapping
// resolves it, the workspace's own lanes; the Cell wiring (the daemon's
// facts, the routed mapping) stays with the callers, injected: this
// package cannot see settings' Plan or workitem's lane pins, so it takes
// them structurally (ProjectMap, a normalized LanePin).

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { type LaneHeader, type LanePin } from '@polyforge/contract';
import { wistatus } from '@polyforge/contract/host';
import type { cli as wire } from '@polyforge/contract/host';
import { laneRegistry, workflow } from './index.ts';
import { contentDir, contentPath, localRoot, manifestFile, readManifest } from './installed.ts';

/** One lane set's reads (the lanes face of `workflow()`). */
export type LaneSet = ReturnType<typeof workflow>['lanes'];

export type InspectedLane = {
  name: string;
  source: string;
  dir: string;
  header: LaneHeader | null;
  errors: string[];
  hash?: string;
  builtin?: boolean;
};

export type InspectState = 'package' | 'uninitialized' | 'empty' | 'initialized';

export type InspectLanes = InspectedLane[] & {
  state: InspectState;
  manifest?: string;
  content?: string;
};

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
 * contract errors. Without a workspace it judges the package seeds; with
 * one it reports the true installed content directories and the workspace
 * state (uninitialized, empty or initialized). A lane that does not load is
 * listed with its errors, not skipped.
 */
export async function inspectLanes(factory: string, workspace = ''): Promise<InspectLanes> {
  const rootStat = statSync(factory);
  if (!rootStat.isDirectory()) {
    throw Object.assign(new Error(`${factory}: not a directory`), { code: 'ENOTDIR', path: factory });
  }
  if (!workspace) {
    const lanes = workflow({ factory, workspace: factory, version: 1 }).lanes;
    const rows: InspectedLane[] = [];
    for (const seed of await lanes.seeds()) {
      const dir = join(factory, seed.name);
      if (seed.error) {
        rows.push({ name: seed.name, source: 'factory', dir, header: null, errors: [`${join(dir, 'LANE.md')}: ${seed.error}`], builtin: true });
      } else {
        rows.push({
          name: seed.name, source: 'factory', dir, header: seed.header ?? null, errors: [],
          hash: seed.hash, builtin: true,
        });
      }
    }
    return Object.assign(rows, { state: 'package' as const });
  }
  const manifest = await readManifest(workspace);
  const lanes = workflow({ factory, workspace, version: 1 }).lanes;
  const rows: InspectedLane[] = [];
  for (const entry of await lanes.list()) {
    const dir = entry.builtin
      ? (entry.hash ? contentPath(workspace, entry.hash) : manifestFile(workspace))
      : join(localRoot(workspace), entry.name);
    if (entry.error) {
      rows.push({
        name: entry.name, source: entry.source, dir, header: null,
        errors: [`${join(dir, 'LANE.md')}: ${entry.error}`],
        ...(entry.hash ? { hash: entry.hash } : {}), ...(entry.builtin ? { builtin: true } : {}),
      });
    } else {
      rows.push({
        name: entry.name, source: entry.source, dir, header: entry.header ?? null, errors: [],
        ...(entry.hash ? { hash: entry.hash } : {}), ...(entry.builtin ? { builtin: true } : {}),
      });
    }
  }
  const state: InspectState = manifest === null ? 'uninitialized' : rows.length === 0 ? 'empty' : 'initialized';
  return Object.assign(rows, { state, manifest: manifestFile(workspace), content: contentDir(workspace) });
}

/** The headers of every lane of one set that loads (contract errors skip the lane). */
export function laneHeaders(factory: string, workspace: string) {
  return inspectLanes(factory, workspace).then(rows => rows.flatMap(l => l.header ?? []));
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

/** The lane of one bound ticket: null when it is off the set or unreadable. */
export function laneResolver(f: { workflowsDir: string }, plan: ProjectMap) {
  return (project: string, bundle: string) => laneFor(f.workflowsDir, plan, project, bundle);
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
    const registry = pin.source === 'registry' ? laneRegistry(await c.aihub()) : undefined;
    return (await workflow({ factory, workspace: workspace || factory, version: 1, registry }).lanes.read(bundle, pin)).header;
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
