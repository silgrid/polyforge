// lanes.ts — the two lane rows of `pf doctor`: the host's one lane set (the
// host package's built-in lanes and the custom ones) loads under the workflow
// contract (workflow lanes), and there is a lane to run work items on (lanes
// available). The lane reads themselves are the workflow package's — this
// package cannot see it (arch.tsv), so the reads come in through the
// doctor's ports, wired by the CLI.

import { LANE_FORMAT } from '@polyforge/contract';
import { cli as wire, wistatus } from '@polyforge/contract/host';
import { errorText } from '@polyforge/kernel';
import { proxyClient, type DoctorRun } from './ladder.ts';
import type { Row } from './report.ts';

export async function workflowLanesCheck(r: DoctorRun): Promise<Row> {
  if (!r.sockOK) return ['skip', 'not run: the daemon does not answer, so its lane set is unknown (`pf workflows validate <lane-dir>` judges a lane directly)'];
  const roots = r.status.lane_roots;
  if (!roots) return ['skip', 'not run: the daemon reports no workflows dir'];
  let lanes;
  try {
    lanes = await r.ports.laneInspect(roots);
  } catch (err) {
    return ['fail', `the lanes in ${roots.factory} and ${roots.custom} are unreadable: ${errorText(err)}`];
  }
  const errorsOf = (builtin: boolean) => lanes.filter(l => !!l.builtin === builtin).flatMap(l => l.errors);
  const builtinBad = errorsOf(true), customBad = errorsOf(false);
  if (builtinBad.length) return ['fail', `${builtinBad.length} contract error(s) in the built-in lanes in ${roots.factory} (contract ${LANE_FORMAT}): ${builtinBad.join('; ')} — \`pf workflows validate\` prints them; a claim of a work item on such a lane is refused`];
  const good = lanes.filter(l => !l.errors.length);
  const builtins = good.filter(l => l.builtin).length;
  const ok = `${builtins} built-in lane(s) in ${roots.factory} and ${good.length - builtins} custom lane(s) in ${roots.custom} load under workflow contract ${LANE_FORMAT}`;
  const warns: string[] = [];
  if (customBad.length) warns.push(`${customBad.length} contract error(s) in the custom lanes: ${customBad.join('; ')} — only such a lane is unavailable (a claim of a work item on it is refused); \`pf workflows validate\` prints them`);
  const sameName = lanes.filter(l => l.sameNameAsBuiltin).map(l => l.name);
  if (sameName.length) warns.push(`custom lane(s) with the name of a built-in one: ${sameName.join(', ')} — the custom one is used until it is renamed`);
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
  const missing = await r.ports.laneMissingText(roots, items);
  if (missing !== null) warns.push(missing);
  if (warns.length > 0) return ['warn', ok + '; ' + warns.join('; ')];
  if (unread.length > 0) return ['pass', ok + '; no work item in preparation on a missing lane among the projects read — not read: ' + unread.join(', ')];
  return ['pass', ok + '; no work item in preparation is bound to a missing lane'];
}

export async function lanesAvailableCheck(r: DoctorRun): Promise<Row> {
  if (!r.sockOK) return ['skip', 'not run: the daemon does not answer, so its lane set is unknown'];
  const roots = r.status.lane_roots;
  if (!roots) return ['skip', 'not run: the daemon reports no workflows dir'];
  let count;
  try {
    count = (await r.ports.laneHeaders(roots)).length;
  } catch (err) {
    return ['fail', `the lanes in ${roots.factory} and ${roots.custom} are unreadable: ${errorText(err)}`];
  }
  if (!count) return ['warn', `no lane to run work items on — ${roots.factory} has no built-in lane that loads; add a custom one on the host page (工作流)`];
  return ['pass', `this host has ${count} lane(s) to run work items on`];
}
