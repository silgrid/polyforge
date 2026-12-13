import { bundles } from '@polyforge/settings';
import { socket as routes } from '@polyforge/contract';
// lanes.ts — the station's lane facts the verbs judge work items by
// (polyforge#286 dev.29 C2, C4, C5, C7 and C8, one copy since CDEDUP; Go:
// internal/polyforge/cli/config_workflows.go daemonFacts, readDaemonFacts,
// stepsWritable; verbs_workflow.go laneMissing, projectLaneSets,
// laneResolver, laneOf, missingLanes, missingLanesText). The station names
// its installed lanes root (GET /status workflows_dir); a project's lane set
// is those lanes and the user lanes of the workspace the mapping maps it to.

import type { Plan } from '../../../../packages/workspace/src/index.ts';
import { decode, go, type api, type cli as wire, type GoType, wistatus } from '../../../../packages/contract/index.ts';
import { CodeLaneMissing, LaneSet, pinnedLane, type Lane } from '@polyforge/pf-core/workflow';
import type { CliContext } from '../kernel/context.ts';
import type { EngineTransport } from '../kernel/op.ts';
import { stationClient } from '../transport/index.ts';

/** daemonFacts: the part of one GET /status read the workspace and lane faces use. */
export interface DaemonFacts {
  reachable: boolean;
  workflowsDir: string;
}

/** A read of the facts (one GET /status per call; nothing is cached, as in Go). */
export type FactsReader = () => Promise<DaemonFacts>;

const StatusDir: GoType<{ workflows_dir?: string }> = go.struct('cli.statusDir', () => [go.field('workflows_dir', go.string)]);

/**
 * readDaemonFacts: one GET /status over engine — Go's ctx.configDaemon():
 * the Host socket, stamped with the config scope's Cell or with none; a
 * failed read answers reachable=false, an unreadable body names no dir.
 */
export async function readDaemonFacts(engine: EngineTransport): Promise<DaemonFacts> {
  let raw: Buffer;
  try {
    raw = await stationClient(engine)(routes.getStatus);
  } catch {
    return { reachable: false, workflowsDir: '' };
  }
  let dir = '';
  try {
    dir = decode(StatusDir, raw.toString('utf8'))?.workflows_dir ?? '';
  } catch {
    // _ = json.Unmarshal(raw, &st): an unreadable body names no dir
  }
  return { reachable: true, workflowsDir: dir };
}

/** readDaemonFacts outside a config scope (Go's zero cfgScope): the Host socket, no Cell stamp. */
export function readHostFacts(cli: CliContext): Promise<DaemonFacts> {
  return readDaemonFacts(cli.engineFor('', cli.hostSocket()));
}

/** stepsWritable: a steps.* write needs the running station and its workflows dir; reason names why not. */
export function stepsWritable(f: DaemonFacts): { ok: boolean; reason: string } {
  if (!f.reachable) {
    return { ok: false, reason: 'the daemon is not reachable, so the step keys cannot be checked against its installed workflows; start the station (the host\'s service manager runs it) and retry' };
  }
  if (f.workflowsDir === '') return { ok: false, reason: 'the daemon reports no workflows dir, so the step keys cannot be checked' };
  return { ok: true, reason: '' };
}

/** projectLaneSets: a project's lane set — the installed lanes under root and its mapped workspace's user lanes ("" when unmapped). */
export function projectLaneSets(root: string, m: Plan): (project: string) => LaneSet {
  return (project) => {
    let ws = '';
    try {
      ws = m.workspaceFor(project);
    } catch {
      ws = '';
    }
    return LaneSet.forWorkspace(root, ws);
  };
}

/** laneResolver: the lane a project's work item bound to bundle runs on; null when it cannot be read (read as requiring acceptance). */
export function laneResolver(f: DaemonFacts, m: Plan): (project: string, bundle: string) => Lane | null {
  return (project, bundle) => {
    if (!f.reachable || f.workflowsDir === '') return null;
    try {
      return projectLaneSets(f.workflowsDir, m)(project).load(bundle).lane;
    } catch {
      return null;
    }
  };
}

/**
 * laneOf: the lane a project's work item runs, over one fresh read of the station's facts, judged through the mapping
 * of the Cell the invocation routes to — by its pin when it has one (pinnedLane), else by name; null (read as a lane
 * requiring acceptance) when a mapping or the lane cannot be read.
 */
export async function laneOf(cli: CliContext, project: string, bundle: string, pin: api.LanePin | null = null): Promise<Lane | null> {
  let plan: Plan;
  try {
    ({ plan } = await cli.routedCellMapping());
  } catch {
    return null;
  }
  const f = await readHostFacts(cli);
  if (!f.reachable || f.workflowsDir === '') return null;
  try {
    const set = projectLaneSets(f.workflowsDir, plan)(project);
    if (pin !== null) return pinnedLane(set, bundle, pin);
    return set.load(bundle).lane;
  } catch {
    return null;
  }
}

/** laneMissing: one work item a claim refuses because its lane is not in its workspace's lane set (WFC-123). */
export interface LaneMissing {
  id: string;
  slug?: string;
  bundle: string;
  code: string;
}
export const LaneMissing: GoType<LaneMissing> = go.struct<LaneMissing>('cli.laneMissing', () => [
  go.field('id', go.string),
  go.field('slug', go.string, 'omitempty'),
  go.field('bundle', go.string),
  go.field('code', go.string),
]);

/** missingLanes: the items in preparation (draft, needs_owner, ready) bound to a lane their project's set (setOf) does not carry, in id order; null when none. */
export function missingLanes(setOf: (project: string) => LaneSet, items: readonly Partial<wire.WIView>[]): LaneMissing[] | null {
  const out: LaneMissing[] = [];
  for (const it of items) {
    const bundle = it.bundle_name;
    if (!wistatus.PrepStatuses.includes(it.status ?? '') || bundle === null || bundle === undefined || bundle === '') continue;
    if (!setOf(it.project ?? '').resolve(bundle).ok) out.push({ id: it.id ?? '', slug: it.slug ?? '', bundle, code: CodeLaneMissing });
  }
  if (out.length === 0) return null;
  out.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
  return out;
}

/** missingLanesText: the WFC-123 rows as one line. */
export function missingLanesText(rows: readonly LaneMissing[]): string {
  const parts = rows.map((m) => `${m.slug || m.id} (lane ${m.bundle})`);
  return `${CodeLaneMissing}: ${rows.length} queued work item(s) bound to a lane outside their workspace's lane set — a claim refuses them and they stay queued: ${parts.join(', ')}; re-bind each to a lane of the set (pf file edit <wi> --bundle <lane>) or cancel it`;
}

/**
 * The bundle's lane as file create reads it (Go laneOfCreate's lookup,
 * given the workflows dir and the Cell's mapping): the lane set of the
 * project's workspace over the installed lanes; null on every unreadable
 * shape (unknown or torn bundle, unreadable root).
 */
export function laneFor(workflowsDir: string, plan: Plan, project: string, bundle: string): Lane | null {
  let ws = '';
  try {
    ws = plan.workspaceFor(project);
  } catch {
    ws = '';
  }
  try {
    return bundles(LaneSet.forWorkspace(workflowsDir, ws), bundle).lanes.get(bundle) ?? null;
  } catch {
    return null;
  }
}

/** Go laneOfCreate: the bundle's lane for the advisory and the analysis decision (a fresh station read each time, as Go). */
export async function laneOfCreate(cli: CliContext, project: string, bundle: string): Promise<Lane | null> {
  const dir = await cli.workflowsDir();
  if (dir === null) return null;
  let routed: { plan: Plan; file: string };
  try {
    routed = await cli.routedCellMapping();
  } catch {
    return null;
  }
  return laneFor(dir, routed.plan, project, bundle);
}
