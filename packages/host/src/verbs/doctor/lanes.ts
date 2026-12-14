// lanes.ts — the two lane rows of `pf doctor`: the daemon's installed lane
// set and the mapped workspaces' own lanes load under the workflow contract
// (workflow lanes), and every mapped project has a lane to run work items
// on (lanes available). The lane reads themselves are the workflow
// package's — this package cannot see it (arch.tsv), so the reads come in
// through the doctor's ports, wired by the CLI.

import { LANE_FORMAT } from '@polyforge/contract';
import { cli as wire, wistatus } from '@polyforge/contract/host';
import { errorText } from '@polyforge/kernel';
import type { Plan } from '@polyforge/settings';
import { proxyClient, type DoctorRun } from './ladder.ts';
import type { Row } from './report.ts';

/** The mapping's workspace of one project ('' when it maps none): the set the project's own lanes load from. */
function workspaceFor(mapping: Plan, project: string) {
  try { return mapping.workspaceFor(project); } catch { return ''; }
}

export async function workflowLanesCheck(r: DoctorRun): Promise<Row> {
  if (!r.sockOK) return ['skip', 'not run: the daemon does not answer, so its lane set is unknown (`pf workflows validate <lane-dir>` judges a lane directly)'];
  const root = r.status.workflows_dir;
  if (!root) return ['skip', 'not run: the daemon reports no workflows dir'];
  let builtin;
  try {
    builtin = await r.ports.laneInspect(root);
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
      for (const lane of await r.ports.laneInspect(root, ws)) {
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
        items.push(...r.ports.workItems(raw?.toString('utf8') ?? 'null'));
      }
    } catch (err) {
      unread.push(`${p} (${errorText(err)})`);
    }
  }
  const missing = await r.ports.laneMissingText(root, r.cfg.mapping, items);
  if (missing !== null) warns.push(missing);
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
      const n = (await r.ports.laneHeaders(root, workspaceFor(r.cfg.mapping, p))).length;
      counts.push(n);
      if (!n) none.push(p);
    } catch (err) {
      return ['fail', `the lane set ${root} is unreadable: ${errorText(err)}`];
    }
  }
  if (none.length) return ['warn', `no lane to run work items on in ${none.length} mapped project(s): ${none.join(', ')} — add one in the workspace (.polyforge/workflows/) or on the host page (工作流)`];
  return ['pass', `every mapped project has a lane to run work items on (${Math.min(...counts)}–${Math.max(...counts)} lane(s) each)`];
}
