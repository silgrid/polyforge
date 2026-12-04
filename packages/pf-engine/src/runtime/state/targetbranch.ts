// targetbranch.ts — the work item's fixed target branch
// runtime-state/target-branch.json (polyforge#286 dev.29 D1a; Go:
// internal/polyforge/runtime/targetbranch.go). A sub-ticket whose parent's
// lane declares children_branch works on the substituted branch
// (polyforge#80); a work item whose OWN lane declares `epic` checks out
// the children branch of its own seq, recorded as `checkout` with no
// `target` (polyforge#117). The FIRST claim computes it — from the hub and
// the daemon's lane set, never the capsule's lane snapshot — and writes it
// before the task repos are cloned; every later claim reads the fixed
// value. A claim that must compute it and cannot is refused naming why
// (DAEMON-507), never a silent fall-back to the default branch.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TargetBranchJSON } from '@polyforge/pf-core/capsule';
import { decode, go, marshal, type GoType } from '@polyforge/pf-core/contract';
import { gotext } from '@polyforge/pf-core/config';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { PfError } from '@polyforge/pf-core/errors';
import { childrenBranchTarget, validBranchName, type Lane } from '@polyforge/pf-core/workflow';
import type { JobCore, RuntimeCore } from './core.ts';
import { isNotExist } from './state.ts';

/** The fixed file's shape: a sub-ticket's target and parent, or an epic's own checkout. */
export interface targetBranchRecord {
  target?: string;
  parent?: string;
  checkout?: string;
}
export const targetBranchRecord: GoType<targetBranchRecord> = go.struct('runtime.targetBranchRecord', () => [
  go.field('target', go.string, 'omitempty'),
  go.field('parent', go.string, 'omitempty'),
  go.field('checkout', go.string, 'omitempty'),
]);

/** The lane reads the computation makes (runtime.go, D1d binds them). */
export interface LaneReads {
  /** Runtime.readLane (runtime.go:1314): null when the set lacks it or no workflows dir; rejects with the loader's wrapped refusal */
  readLane(project: string, bundle: string): Promise<Lane | null>;
  /** Runtime.laneSet(project).Load(bundle) (runtime.go:1266): the set's load of bundle, its error unwrapped */
  laneSetLoad(project: string, bundle: string): Promise<{ lane: Lane | null; error: Error | null }>;
}

/** api.DisplayName: the slug when set, else the id. */
function displayName(slug: string, id: string): string {
  return slug !== '' ? slug : id;
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** targetBranchErr: the typed refusal of a claim that cannot fix its target branch (DAEMON-507). */
export function targetBranchErr(j: JobCore, detail: string): PfError {
  return new PfError('DAEMON-507', `work item ${j.wi}: the sub-ticket's target branch could not be fixed: ${detail}`);
}

async function writeRecord(j: JobCore, path: string, rec: targetBranchRecord): Promise<void> {
  try {
    await writeAsync(path, Buffer.from(marshal(targetBranchRecord, rec) + '\n'), 0o644);
  } catch (err) {
    throw targetBranchErr(j, `${TargetBranchJSON} cannot be written: ${msg(err)}`);
  }
}

/**
 * Runtime.fixTargetBranch: the work item's checkout branch, fixed into the
 * capsule when it does not carry the file yet ("" when the work item has
 * none). A sub-ticket's from its parent and the parent's lane, an epic's
 * from its own lane and seq; a claim that cannot is refused (DAEMON-507).
 */
export async function fixTargetBranch(r: RuntimeCore, j: JobCore, lanes: LaneReads): Promise<string> {
  const path = join(j.capsuleDir, TargetBranchJSON);
  let raw: string | null = null;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if (!isNotExist(err)) throw targetBranchErr(j, `${TargetBranchJSON} is unreadable: ${msg(err)}`);
  }
  if (raw !== null) {
    let fixed: targetBranchRecord | null | undefined;
    try {
      fixed = decode(targetBranchRecord, raw);
    } catch (err) {
      throw targetBranchErr(j, `${TargetBranchJSON} does not parse: ${msg(err)}`);
    }
    if (fixed?.checkout) return fixed.checkout;
    return fixed?.target ?? '';
  }
  const parentID = j.item?.parent_id ?? '';
  if (parentID !== '') {
    const checkout = await fixSubTicketBranch(r, j, path, parentID, lanes);
    if (checkout !== '') return checkout;
  }
  if (j.item && j.bundleName !== '') {
    let lane: Lane | null;
    try {
      lane = await lanes.readLane(j.project, j.bundleName);
    } catch (err) {
      throw targetBranchErr(j, `the item's own lane ${j.bundleName} does not load: ${msg(err)}`);
    }
    if (lane?.epic) {
      if (lane.childrenBranch === '') {
        throw targetBranchErr(j, `the epic lane ${j.bundleName} declares no children_branch to name the checkout branch`);
      }
      const checkout = childrenBranchTarget(lane.childrenBranch, j.item.seq, j.item.project);
      if (!validBranchName(checkout)) {
        throw targetBranchErr(j, `the lane ${j.bundleName} names the checkout branch ${gotext.goQuote(checkout)} for this epic, which is not a legal git branch name`);
      }
      await writeRecord(j, path, { checkout });
      return checkout;
    }
  }
  return '';
}

/**
 * fixSubTicketBranch: a sub-ticket's fixed branch ("" when its parent's
 * lane declares none, or the parent is bound to no lane), written at path.
 */
export async function fixSubTicketBranch(r: RuntimeCore, j: JobCore, path: string, parentID: string, lanes: LaneReads): Promise<string> {
  let parent;
  try {
    parent = await r.hub.getWorkItem(parentID);
  } catch (err) {
    throw targetBranchErr(j, `the parent ${parentID} cannot be read: ${msg(err)}`);
  }
  const bundle = parent.bundle_name ?? '';
  if (bundle === '') return '';
  const who = displayName(parent.slug, parent.id);
  const { lane, error } = await lanes.laneSetLoad(parent.project, bundle);
  if (error) throw targetBranchErr(j, `the lane ${bundle} of the parent ${who} does not load: ${msg(error)}`);
  if (!lane) {
    throw targetBranchErr(j, `the lane ${bundle} of the parent ${who} is not in this daemon's lane set (nothing is claimed; re-bind the parent to an installed lane)`);
  }
  if (lane.childrenBranch === '') return '';
  const target = childrenBranchTarget(lane.childrenBranch, parent.seq, parent.project);
  if (!validBranchName(target)) {
    throw targetBranchErr(j, `the lane ${bundle} of the parent ${who} names the branch ${gotext.goQuote(target)}, which is not a legal git branch name`);
  }
  await writeRecord(j, path, { target, parent: who });
  return target;
}
