// lanes.ts — the `workflow lanes` doctor row (polyforge#286 dev.29 C8; Go:
// internal/polyforge/cli/verbs_workflow.go workflowLanesCheck,
// missingLanes, missingLanesText, projectLaneSets). The station's built-in
// lanes load through the one lane loader (fail naming every defect), every
// mapped workspace's user lanes load (warn naming every defect), and no
// queued work item of a mapped project is bound to a lane its workspace's
// lane set does not carry (warn listing each, WFC-123). Skip while the
// station does not answer. missingLanes, missingLanesText and
// projectLaneSets are src/shared/lanes.ts.

import { cli, decode, go, type GoType } from '@polyforge/pf-core/contract';
import { ContractVersion, contractErrorText, LaneSet } from '@polyforge/pf-core/workflow';
import { missingLanes, missingLanesText, projectLaneSets } from '../../shared/lanes.ts';
import { proxyClient, type DoctorRun } from './ladder.ts';
import type { Row } from './report.ts';

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** render.go itemList[WIView]. */
const WIList: GoType<{ items: cli.WIView[] | null }> = go.struct('cli.itemList[WIView]', () => [go.field('items', go.slice(cli.WIView))]);

/** Go workflowLanesCheck: the row. */
export async function workflowLanesCheck(r: DoctorRun): Promise<Row> {
  if (!r.sockOK) return ['skip', 'not run: the daemon does not answer, so its lane set is unknown (`pf workflows validate <lane-dir>` judges a lane directly)'];
  const root = r.status.workflows_dir;
  if (root === '') return ['skip', 'not run: the daemon reports no workflows dir'];
  let builtin;
  try {
    builtin = new LaneSet(root, '').lanes();
  } catch (err) {
    return ['fail', `the lane set ${root} is unreadable: ${errText(err)}`];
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
      userBad.push(`the user lanes of ${ws} are unreadable: ${errText(err)}`);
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
  const items: cli.WIView[] = [];
  const unread: string[] = [];
  for (const p of r.cfg.mapping.projects()) {
    try {
      const raw = await client.listWorkItemsRaw(p, 'queued', 0);
      const l = decode(WIList, (raw ?? Buffer.from('null')).toString('utf8'));
      items.push(...(l?.items ?? []));
    } catch (err) {
      unread.push(`${p} (${errText(err)})`);
    }
  }
  const rows = missingLanes(projectLaneSets(root, r.cfg.mapping), items);
  if (rows !== null) warns.push(missingLanesText(rows));
  if (warns.length > 0) return ['warn', ok + '; ' + warns.join('; ')];
  if (unread.length > 0) return ['pass', ok + '; no queued work item on a missing lane among the projects read — not read: ' + unread.join(', ')];
  return ['pass', ok + '; no queued work item is bound to a missing lane'];
}
