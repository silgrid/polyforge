// lanes.ts — the two lane rows of `pf doctor`: the package lane seeds and
// each mapped workspace's installed lane set load under the workflow contract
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
  let seeds;
  try {
    seeds = await r.ports.laneInspect(root);
  } catch (err) {
    return ['fail', `the package lane seeds in ${root} are unreadable: ${errorText(err)}`];
  }
  const seedBad = seeds.flatMap(l => l.errors);
  if (seedBad.length) return ['fail', `${seedBad.length} contract error(s) in the package lane seeds in ${root} (contract ${LANE_FORMAT}): ${seedBad.join('; ')} — \`pf workflows validate\` prints them; a claim of a work item on such a lane is refused`];
  let ok = `${seeds.length} lane(s) in ${root} load under workflow contract ${LANE_FORMAT} (package seeds)`;
  const warns: string[] = [];
  const installedBad: string[] = [];
  const stateNotes: string[] = [];
  let installedOK = 0;
  for (const ws of r.cfg.mapping.workspaces()) {
    let rows;
    try {
      rows = await r.ports.laneInspect(root, ws);
    } catch (err) {
      installedBad.push(`the installed lanes of ${ws} are unreadable: ${errorText(err)}`);
      continue;
    }
    const state = (rows as { state?: string; manifest?: string }).state;
    if (state === 'uninitialized') {
      stateNotes.push(`${ws}: workflows are not initialized (${(rows as { manifest?: string }).manifest ?? 'manifest missing'})`);
    } else if (state === 'empty') {
      stateNotes.push(`${ws}: initialized with no installed lanes`);
    }
    for (const lane of rows) {
      if (lane.header) installedOK++;
      else if (lane.errors.length) installedBad.push(...lane.errors.map(e => `${ws}: ${e}`));
    }
  }
  if (installedOK) ok += `, and ${installedOK} installed lane(s) across the mapped workspaces`;
  if (stateNotes.length) warns.push(`workspace state: ${stateNotes.join('; ')}`);
  if (installedBad.length) warns.push(`${installedBad.length} contract error(s) in the mapped workspaces' installed lanes: ${installedBad.join('; ')} — only such a lane is unavailable (a claim of a work item on it is refused); \`pf workflows validate --workspace <dir>\` prints them`);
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
  if (none.length) return ['warn', `no lane to run work items on in ${none.length} mapped project(s): ${none.join(', ')} — add one in the workspace (.polyforge/workflows/) or on the host page (工作流), or reinstall a built-in lane`];
  return ['pass', `every mapped project has a lane to run work items on (${Math.min(...counts)}–${Math.max(...counts)} lane(s) each)`];
}
