import { bundles } from '@polyforge/settings';
import { socket as routes } from '@polyforge/contract';
// lanes.ts — the station's lane facts the verbs judge work items by
// (polyforge#286 dev.29 C2, C4, C5, C7 and C8, one copy since CDEDUP; Go:
// internal/polyforge/cli/config_workflows.go daemonFacts, readDaemonFacts,
// stepsWritable; verbs_workflow.go laneMissing, projectLaneSets,
// laneResolver, laneOf, missingLanes, missingLanesText). The station names
// its installed lanes root (GET /status workflows_dir); a project's lane set
// is those lanes and the user lanes of the workspace the mapping maps it to.

import { proxyClient, type DoctorRun, type Row } from '@polyforge/host';
import { errorText } from '@polyforge/kernel';

import type { Plan } from '../../../../packages/workspace/src/index.ts';
import { decode, go, type api, cli as wire, type GoType, wistatus } from '../../../../packages/contract/index.ts';
import { ContractVersion, contractErrorText, CodeLaneMissing, LaneSet, pinnedLane, type Lane } from '@polyforge/pf-core/workflow';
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

const WIList: GoType<{ items: wire.WIView[] | null }> = go.struct('cli.itemList[WIView]', () => [go.field('items', go.slice(wire.WIView))]);

/** Go workflowLanesCheck: the row. */
export async function workflowLanesCheck(r: DoctorRun): Promise<Row> {
  if (!r.sockOK) return ['skip', 'not run: the daemon does not answer, so its lane set is unknown (`pf workflows validate <lane-dir>` judges a lane directly)'];
  const root = r.status.workflows_dir;
  if (root === '') return ['skip', 'not run: the daemon reports no workflows dir'];
  let builtin;
  try {
    builtin = new LaneSet(root, '').lanes();
  } catch (err) {
    return ['fail', `the lane set ${root} is unreadable: ${errorText(err)}`];
  }
  const bad: string[] = [];
  for (const l of builtin) for (const e of l.errors) bad.push(contractErrorText(e));
  if (bad.length > 0) {
    return [
      'fail',
      `${bad.length} contract error(s) in the lane set ${root} (contract ${ContractVersion}): ${bad.join('; ')} — \`pf workflows validate\` prints them; a claim of a work item on such a lane is refused`,
    ];
  }
  let ok = `${builtin.length} lane(s) in ${root} load under workflow contract ${ContractVersion}`;
  const warns: string[] = [];
  const userBad: string[] = [];
  let userOK = 0;
  for (const ws of r.cfg.mapping.workspaces()) {
    let lanes;
    try {
      lanes = LaneSet.forWorkspace(root, ws).userLanes();
    } catch (err) {
      userBad.push(`the user lanes of ${ws} are unreadable: ${errorText(err)}`);
      continue;
    }
    for (const l of lanes) {
      if (l.errors.length === 0) {
        userOK++;
        continue;
      }
      for (const e of l.errors) userBad.push(contractErrorText(e));
    }
  }
  if (userOK > 0) ok += `, and ${userOK} user lane(s) of the mapped workspaces`;
  if (userBad.length > 0) {
    warns.push(
      `${userBad.length} contract error(s) in the mapped workspaces' user lanes: ${userBad.join('; ')} — only such a lane is unavailable (a claim of a work item on it is refused); \`pf workflows validate --workspace <dir>\` prints them`,
    );
  }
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
        const l = decode(WIList, (raw ?? Buffer.from('null')).toString('utf8'));
        items.push(...(l?.items ?? []));
      }
    } catch (err) {
      unread.push(`${p} (${errorText(err)})`);
    }
  }
  const rows = missingLanes(projectLaneSets(root, r.cfg.mapping), items);
  if (rows !== null) warns.push(missingLanesText(rows));
  if (warns.length > 0) return ['warn', ok + '; ' + warns.join('; ')];
  if (unread.length > 0) return ['pass', ok + '; no work item in preparation on a missing lane among the projects read — not read: ' + unread.join(', ')];
  return ['pass', ok + '; no work item in preparation is bound to a missing lane'];
}

/**
 * lanesAvailableCheck: the `lanes available` row — every mapped project has a lane to run work items on: one of the
 * host's installed lanes or a user lane of its workspace (warn naming the projects without). Skip while the station
 * does not answer.
 */
export function lanesAvailableCheck(r: DoctorRun): Row {
  if (!r.sockOK) return ['skip', 'not run: the daemon does not answer, so its lane set is unknown'];
  const root = r.status.workflows_dir;
  if (root === '') return ['skip', 'not run: the daemon reports no workflows dir'];
  const sets = projectLaneSets(root, r.cfg.mapping);
  const none: string[] = [];
  const counts: number[] = [];
  for (const p of r.cfg.mapping.projects()) {
    const set = sets(p);
    let n: number;
    try {
      n = set.builtinLanes().filter((l) => l.lane !== null && l.errors.length === 0).length
        + set.userLanes().filter((l) => l.lane !== null && l.errors.length === 0 && !l.shadowed).length;
    } catch (err) {
      return ['fail', `the lane set ${root} is unreadable: ${errorText(err)}`];
    }
    counts.push(n);
    if (n === 0) none.push(p);
  }
  if (none.length > 0) {
    return ['warn', `no lane to run work items on in ${none.length} mapped project(s): ${none.join(', ')} — add one in the workspace (.polyforge/workflows/) or on the host page (工作流)`];
  }
  return ['pass', `every mapped project has a lane to run work items on (${Math.min(...counts)}–${Math.max(...counts)} lane(s) each)`];
}
