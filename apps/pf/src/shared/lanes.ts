import { statSync } from 'node:fs';
import { join } from 'node:path';
import { LANE_FORMAT, socket as routes, type LaneHeader as Lane, type LanePin } from '@polyforge/contract';
import { type api, type cli as wire, wistatus } from '@polyforge/contract/host';
import { proxyClient, type DoctorRun, type Row } from '@polyforge/host';
import { errorText } from '@polyforge/kernel';
import { laneRegistry, workflow } from '@polyforge/workflow';
import type { Plan } from '@polyforge/workspace';
import type { CliContext } from '../kernel/context.ts';
import type { EngineTransport } from '../kernel/op.ts';
import { objectOf, stringField, workItems } from './response.ts';
import { stationClient } from '../transport/index.ts';

export type { Lane };
export interface DaemonFacts { reachable: boolean; workflowsDir: string }
export type FactsReader = () => Promise<DaemonFacts>;

export async function readDaemonFacts(engine: EngineTransport): Promise<DaemonFacts> {
  try {
    const raw = await stationClient(engine)(routes.getStatus);
    return { reachable: true, workflowsDir: stringField(objectOf(raw), 'workflows_dir') };
  } catch {
    return { reachable: false, workflowsDir: '' };
  }
}

export function readHostFacts(cli: CliContext): Promise<DaemonFacts> {
  return readDaemonFacts(cli.engineFor('', cli.hostSocket()));
}

export function stepsWritable(f: DaemonFacts): { ok: boolean; reason: string } {
  if (!f.reachable) return { ok: false, reason: 'the daemon is not reachable, so the step keys cannot be checked against its installed workflows; start the station (the host\'s service manager runs it) and retry' };
  if (!f.workflowsDir) return { ok: false, reason: 'the daemon reports no workflows dir, so the step keys cannot be checked' };
  return { ok: true, reason: '' };
}

export function lanesAt(factory: string, workspace = '') {
  return workflow({ factory, workspace: workspace || factory, version: 1 }).lanes;
}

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

export async function laneHeaders(factory: string, workspace: string) {
  return (await inspectLanes(factory, workspace)).flatMap(l => l.header ?? []);
}

function workspaceFor(plan: Plan, project: string) {
  try { return plan.workspaceFor(project); } catch { return ''; }
}

export function projectLaneSets(root: string, plan: Plan) {
  return (project: string) => lanesAt(root, workspaceFor(plan, project));
}

// Missing or unreadable lanes never exempt a work item from preparation.
export function requiresAcceptance(lane: Lane | null) { return lane?.acceptance !== 'none'; }

export function laneResolver(f: DaemonFacts, plan: Plan) {
  const cache = new Map<string, Promise<Lane | null>>();
  return (project: string, bundle: string) => {
    const key = `${project}/${bundle}`;
    if (!cache.has(key)) cache.set(key, laneFor(f.workflowsDir, plan, project, bundle));
    return cache.get(key)!;
  };
}

export async function laneFor(root: string, plan: Plan, project: string, bundle: string): Promise<Lane | null> {
  if (!root) return null;
  try { return (await projectLaneSets(root, plan)(project).read(bundle)).header; } catch { return null; }
}

export async function laneOf(cli: CliContext, project: string, bundle: string, pin?: api.LanePin | null): Promise<Lane | null> {
  const factory = await cli.workflowsDir();
  if (!factory) return null;
  try {
    const { plan } = await cli.routedCellMapping();
    if (!pin) return laneFor(factory, plan, project, bundle);
    const workspace = workspaceFor(plan, project) || factory;
    const registry = pin.source === 'registry' ? laneRegistry(await cli.aihub(), project) : undefined;
    const lanes = workflow({ factory, workspace, version: 1, registry }).lanes;
    return (await lanes.read(bundle, { ...pin, version: pin.version ?? 0 } as LanePin)).header;
  } catch { return null; }
}

export const laneOfCreate = laneOf;

export interface LaneMissing { id: string; slug?: string; bundle: string; code: string }

export async function missingLanes(setOf: ReturnType<typeof projectLaneSets>, items: readonly Partial<wire.WIView>[]): Promise<LaneMissing[] | null> {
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

export async function workflowLanesCheck(r: DoctorRun): Promise<Row> {
  if (!r.sockOK) return ['skip', 'not run: the daemon does not answer, so its lane set is unknown (`pf workflows validate <lane-dir>` judges a lane directly)'];
  const root = r.status.workflows_dir;
  if (!root) return ['skip', 'not run: the daemon reports no workflows dir'];
  let builtin;
  try {
    builtin = await inspectLanes(root);
  } catch (err) {
    return ['fail', `the lane set ${root} is unreadable: ${errorText(err)}`];
  }
  const bad = builtin.flatMap(l => l.errors);
  if (bad.length) return ['fail', `${bad.length} contract error(s) in the lane set ${root} (contract ${LANE_FORMAT}): ${bad.join('; ')} — \`pf workflows validate\` prints them; a claim of a work item on such a lane is refused`];
  let ok = `${builtin.length} lane(s) in ${root} load under workflow contract ${LANE_FORMAT}`;
  const warns: string[] = [];
  const userBad: string[] = [];
  let userOK = 0;
  for (const ws of r.cfg.mapping.workspaces()) {
    try {
      for (const lane of await inspectLanes(root, ws)) {
        if (lane.source !== 'workspace') continue;
        if (lane.header) userOK++;
        else userBad.push(...lane.errors);
      }
    } catch (err) {
      userBad.push(`the user lanes of ${ws} are unreadable: ${errorText(err)}`);
    }
  }
  if (userOK) ok += `, and ${userOK} user lane(s) of the mapped workspaces`;
  if (userBad.length) warns.push(`${userBad.length} contract error(s) in the mapped workspaces' user lanes: ${userBad.join('; ')} — only such a lane is unavailable (a claim of a work item on it is refused); \`pf workflows validate --workspace <dir>\` prints them`);
  if (!r.reachOK) {
    if (warns.length > 0) return ['warn', ok + '; ' + warns.join('; ')];
    return ['pass', ok + '; the queued work items were not read: ' + r.reachMsg];
  }
  const client = proxyClient(r);
  const items: wire.WIView[] = [];
  const unread: string[] = [];
  for (const p of r.cfg.mapping.projects()) {
    try {
      for (const st of wistatus.PrepStatuses) {
        const raw = await client.listWorkItemsRaw(p, st, 0);
        items.push(...workItems(raw?.toString('utf8') ?? 'null'));
      }
    } catch (err) {
      unread.push(`${p} (${errorText(err)})`);
    }
  }
  const rows = await missingLanes(projectLaneSets(root, r.cfg.mapping), items);
  if (rows !== null) warns.push(missingLanesText(rows));
  if (warns.length > 0) return ['warn', ok + '; ' + warns.join('; ')];
  if (unread.length > 0) return ['pass', ok + '; no work item in preparation on a missing lane among the projects read — not read: ' + unread.join(', ')];
  return ['pass', ok + '; no work item in preparation is bound to a missing lane'];
}

export async function lanesAvailableCheck(r: DoctorRun): Promise<Row> {
  if (!r.sockOK) return ['skip', 'not run: the daemon does not answer, so its lane set is unknown'];
  const root = r.status.workflows_dir;
  if (!root) return ['skip', 'not run: the daemon reports no workflows dir'];
  const none: string[] = [];
  const counts: number[] = [];
  for (const p of r.cfg.mapping.projects()) {
    try {
      const n = (await laneHeaders(root, workspaceFor(r.cfg.mapping, p))).length;
      counts.push(n);
      if (!n) none.push(p);
    } catch (err) {
      return ['fail', `the lane set ${root} is unreadable: ${errorText(err)}`];
    }
  }
  if (none.length) return ['warn', `no lane to run work items on in ${none.length} mapped project(s): ${none.join(', ')} — add one in the workspace (.polyforge/workflows/) or on the host page (工作流)`];
  return ['pass', `every mapped project has a lane to run work items on (${Math.min(...counts)}–${Math.max(...counts)} lane(s) each)`];
}
