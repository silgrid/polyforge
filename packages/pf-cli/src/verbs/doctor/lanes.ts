// lanes.ts — the `workflow lanes` doctor row (polyforge#286 dev.29 C8; Go:
// internal/polyforge/cli/verbs_workflow.go workflowLanesCheck,
// missingLanes, missingLanesText, projectLaneSets). The station's built-in
// lanes load through the one lane loader (fail naming every defect), every
// mapped workspace's user lanes load (warn naming every defect), and no
// queued work item of a mapped project is bound to a lane its workspace's
// lane set does not carry (warn listing each, WFC-123). Skip while the
// station does not answer. (C7's `pf workflows` carries its own copy of
// missingLanes for `workflows show`; the doctor keeps this one rather than
// import another lane's internals.)

import { cli, decode, go, type GoType } from '@polyforge/pf-core/contract';
import type { Plan } from '@polyforge/pf-core/config';
import { CodeLaneMissing, ContractVersion, contractErrorText, LaneSet } from '@polyforge/pf-core/workflow';
import { proxyClient, type DoctorRun } from './ladder.ts';
import type { Row } from './report.ts';

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** One queued work item bound to a lane outside its project's lane set. */
interface LaneMissing {
  id: string;
  slug: string;
  bundle: string;
}

/** render.go itemList[WIView]. */
const WIList: GoType<{ items: cli.WIView[] | null }> = go.struct('cli.itemList[WIView]', () => [go.field('items', go.slice(cli.WIView))]);

/** Go projectLaneSets: the lane set of a project's work items (its workspace's; "" when unmapped). */
function projectLaneSets(root: string, m: Plan): (project: string) => LaneSet {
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

/** Go missingLanes: the queued items bound to a lane their project's lane set does not carry, in id order. */
function missingLanes(setOf: (project: string) => LaneSet, items: readonly cli.WIView[]): LaneMissing[] {
  const out: LaneMissing[] = [];
  for (const it of items) {
    const bundle = it.bundle_name ?? '';
    if (it.status !== 'queued' || bundle === '') continue;
    if (!setOf(it.project ?? '').resolve(bundle).ok) out.push({ id: it.id ?? '', slug: it.slug ?? '', bundle });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Go missingLanesText: the WFC-123 rows as one line. */
function missingLanesText(rows: readonly LaneMissing[]): string {
  const parts = rows.map((m) => `${m.slug === '' ? m.id : m.slug} (lane ${m.bundle})`);
  return `${CodeLaneMissing}: ${rows.length} queued work item(s) bound to a lane outside their workspace's lane set — a claim refuses them and they stay queued: ${parts.join(', ')}; re-bind each to a lane of the set (pf file edit <wi> --bundle <lane>) or cancel it`;
}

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
  if (rows.length > 0) warns.push(missingLanesText(rows));
  if (warns.length > 0) return ['warn', ok + '; ' + warns.join('; ')];
  if (unread.length > 0) return ['pass', ok + '; no queued work item on a missing lane among the projects read — not read: ' + unread.join(', ')];
  return ['pass', ok + '; no queued work item is bound to a missing lane'];
}
