// lanes.ts — the `workflow lanes` doctor row (polyforge#286 dev.29 C8; Go:
// internal/polyforge/cli/verbs_workflow.go workflowLanesCheck,
// missingLanes, missingLanesText, projectLaneSets). The station's built-in
// lanes load through the one lane loader (fail naming every defect), every
// mapped workspace's user lanes load (warn naming every defect), and no
// queued work item of a mapped project is bound to a lane its workspace's
// lane set does not carry (warn listing each, WFC-123; a lane neither
// built-in nor the workspace's is looked up among the project's installed
// public workflows, dev.31 REG-HOST), and no user lane is shadowed by a
// public workflow a project of its workspace installs (warn naming each:
// the install runs, the user lane never does). Skip while the station does
// not answer. missingLanes, missingLanesText and projectLaneSets are
// src/shared/lanes.ts.

import { cli, decode, go, type GoType, wistatus } from '@polyforge/pf-core/contract';
import { ContractVersion, contractErrorText, LaneSet, SourcePublic, type SetLane } from '@polyforge/pf-core/workflow';
import { hostLaneCache, installsReader, missingLanes, missingLanesText, projectLaneSets, type InstallsOf } from '../../shared/lanes.ts';
import { proxyClient, type DoctorRun } from './ladder.ts';
import type { Row } from './report.ts';
import { errorText } from '@polyforge/pf-core/errors';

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
  const installs = installsReader(async () => client, hostLaneCache(r.env));
  const shadowed = await shadowedUserLanes(r, root, installs);
  if (shadowed.length > 0) {
    warns.push(
      `${shadowed.length} user lane(s) shadowed by a public workflow their AIHub installs: ${shadowed.join('; ')} — the installed version runs and the user lane never does; rename the user lane (its directory and name) or uninstall the public workflow (pf workflows uninstall <name>)`,
    );
  }
  const items: cli.WIView[] = [];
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
  const rows = await missingLanes(projectLaneSets(root, r.cfg.mapping), items, installs);
  if (rows !== null) warns.push(missingLanesText(rows));
  if (warns.length > 0) return ['warn', ok + '; ' + warns.join('; ')];
  if (unread.length > 0) return ['pass', ok + '; no work item in preparation on a missing lane among the projects read — not read: ' + unread.join(', ')];
  return ['pass', ok + '; no work item in preparation is bound to a missing lane'];
}

/**
 * shadowedUserLanes: each mapped workspace's user lane whose name a public workflow its projects' AIHub installs
 * carries (and no built-in lane does): "<dir> (its AIHub installs <name>@v<N>)", once per lane. The installs are read
 * only for a workspace that has user lanes.
 */
async function shadowedUserLanes(r: DoctorRun, root: string, installs: InstallsOf): Promise<string[]> {
  const out: string[] = [];
  for (const ws of r.cfg.mapping.workspaces()) {
    let names: SetLane[];
    try {
      names = LaneSet.forWorkspace(root, ws).userLanes().filter((l) => !l.shadowed);
    } catch {
      continue;
    }
    if (names.length === 0) continue;
    for (const p of r.cfg.mapping.projects()) {
      let pws = '';
      try {
        pws = r.cfg.mapping.workspaceFor(p);
      } catch {
        continue;
      }
      if (pws !== ws) continue;
      const inst = await installs(p);
      if (inst.length === 0) continue;
      for (const l of LaneSet.forWorkspace(root, ws, inst).userLanes()) {
        if (l.shadowedBy !== SourcePublic) continue;
        const i = inst.find((x) => x.name === l.name)!;
        const line = `${l.dir} (its AIHub installs ${i.name}@v${i.version})`;
        if (!out.includes(line)) out.push(line);
      }
    }
  }
  return out;
}

/**
 * lanesAvailableCheck: the `lanes available` row — every mapped project has a lane to run work items on: a lane the
 * station's workflows dir ships, one its AIHub installs, or a user lane of its workspace. A host whose release ships
 * no lanes has none until the official ones are installed (warn naming the projects and that step). Skip while the
 * station does not answer; with the AIHub unreachable only a project with a shipped or user lane passes.
 */
export async function lanesAvailableCheck(r: DoctorRun): Promise<Row> {
  if (!r.sockOK) return ['skip', 'not run: the daemon does not answer, so its lane set is unknown'];
  const root = r.status.workflows_dir;
  if (root === '') return ['skip', 'not run: the daemon reports no workflows dir'];
  const installs = r.reachOK ? installsReader(async () => proxyClient(r), hostLaneCache(r.env)) : null;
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
    if (installs !== null) n += (await installs(p)).length;
    counts.push(n);
    if (n === 0) none.push(p);
  }
  if (none.length > 0) {
    const unread = installs === null ? ` (its AIHub was not read: ${r.reachMsg})` : '';
    return ['warn', `no lane to run work items on in ${none.length} mapped project(s): ${none.join(', ')}${unread} — this host's release ships no lanes; install the official ones: \`pf workflows market --init\` (the host page: 工作流 › 初始化车道)`];
  }
  return ['pass', `every mapped project has a lane to run work items on (${Math.min(...counts)}–${Math.max(...counts)} lane(s) each)`];
}
