// lanes.ts — the pf-side lane wiring: the daemon's lane facts over the
// engine socket (GET /status), and the routed Cell's lane of one bound
// ticket, its lane_pin normalized the claim's way (polyforge#286 dev.29
// C2, one copy since CDEDUP). The lane reads and parsing themselves are
// the workflow package's (@polyforge/workflow); the doctor rows that
// judge them live with the host package's ladder.

import { socket as routes, LANE_FORMAT, type LaneHeader as Lane, type LanePin } from '@polyforge/contract';
import { type api, type cli as wire, wistatus } from '@polyforge/contract/host';
import { proxyClient, type DoctorRun, type Row } from '@polyforge/host';
import { errorText } from '@polyforge/kernel';
import { lanePin } from '@polyforge/workitem';
import {
  inspectLanes, laneHeaders, laneOf as laneOfSet, missingLanes, missingLanesText, projectLaneSets, requiresAcceptance, workspaceFor,
} from '@polyforge/workflow';
import type { CliContext } from '../kernel/context.ts';
import type { EngineTransport } from '../kernel/op.ts';
import { objectOf, stringField, workItems } from './response.ts';
import { stationClient } from '../transport/index.ts';

export { requiresAcceptance };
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
  return readDaemonFacts(cli.engineFor(''));
}

/**
 * pf's laneOf: the workflow package's lane of one bound ticket over the
 * routed Cell — the ticket's lane_pin normalized (an invalid pin reads no
 * lane, as the claim's own validation would refuse it).
 */
export async function laneOf(cli: CliContext, project: string, bundle: string, pin?: api.LanePin | null): Promise<Lane | null> {
  let normalized: LanePin | undefined;
  try {
    normalized = pin ? lanePin(pin) : undefined;
  } catch {
    return null;
  }
  return laneOfSet(cli, project, bundle, normalized);
}

export const laneOfCreate = laneOf;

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
        const raw = await client.listWorkItemsFilteredRaw({ project: p, status: st });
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
