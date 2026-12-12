// epicchildren.ts — Go: internal/polyforge/runtime/epicchildren.go (polyforge#286 dev.29 D1f): the epic's children
// snapshot (runtime-state/children.json, polyforge#117 Q5). An epic's FIRST claim writes it — every child's id,
// slug, status and its landing record verbatim, version 1 — and it is IMMUTABLE while the epic runs: a re-claim
// over unchanged children keeps the file byte for byte. A re-claim whose children changed writes the NEXT version
// beside a resume marker (runtime-state/epic-resume.json) that orders the driver to re-run the steps from the
// lane's resume_reset onward. The shape is the Go/Python dual contract:
//
//	{"version": <n>, "children": [{"id", "slug", "status", "landing"}]}
//
// The children sort by seq. A claim that cannot read the children refuses naming why (DAEMON-507).

import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { writeAsync, PfError, errorText } from '@polyforge/kernel';
import { ChildrenJSON, EpicChildren, EpicResume, EpicResumeJSON, TargetBranchJSON, type EpicChild } from '../../capsule/index.ts';
import type * as capsule from '../../capsule/index.ts';
import { GoRawJSON } from '../../../../kernel/src/index.ts';
import { ERROR_CODES, decode, go, marshal, type GoType, type api } from '../../../../contract/index.ts';
import type { JobCore, RuntimeCore } from '../../../../pf-engine/src/runtime/state/index.ts';
import { isNotExist, readFileAsync } from '@polyforge/pf-core/gostd';
import type { SceneHost } from './host.ts';

/** childWrapAttr is the hub attrs key a wrapped child's landing record lives under (copied VERBATIM). */
const childWrapAttr = 'integration';

/**
 * Runtime.writeEpicChildren snapshots j's children when the capsule is an epic's: the first claim writes version 1,
 * an unchanged re-claim keeps the file, a changed one writes the resume marker and then the next version. A hub read
 * that fails refuses the claim (DAEMON-507).
 */
export async function writeEpicChildren(r: RuntimeCore, host: SceneHost, j: JobCore): Promise<void> {
  if (!(await capsuleIsEpic(j.capsuleDir))) return; // not an epic: no snapshot
  const p = path.join(j.capsuleDir, ChildrenJSON);
  let current: api.WorkItem[] | null;
  try {
    current = await r.hub.listChildren(j.wi);
  } catch (err) {
    throw epicChildrenErr(j, `the children cannot be read: ${errorText(err)}`);
  }
  const next: EpicChildren = { version: 0, children: snapshotChildren(current) };
  let existing = false;
  let raw: string | null = null;
  try {
    raw = (await readFileAsync(p)).toString('utf8');
  } catch (err) {
    if (!isNotExist(err)) throw epicChildrenErr(j, `${ChildrenJSON} is unreadable: ${errorText(err)}`);
  }
  if (raw !== null) {
    existing = true;
    let have: EpicChildren;
    try {
      have = decode(EpicChildren, raw);
    } catch (err) {
      throw epicChildrenErr(j, `${ChildrenJSON} does not parse: ${errorText(err)}`);
    }
    if (sameChildren(have, next)) return; // unchanged: the reviewed baseline stays byte for byte
    next.version = Number(have.version ?? 0) + 1;
  } else {
    next.version = 1;
  }
  // A CHANGED set resets the lane; the marker is written BEFORE the snapshot advances (a crash between the two
  // leaves the OLD snapshot, and the next claim writes the same marker again).
  if (existing) {
    let lane;
    try {
      lane = await host.readLane(j.project, j.bundleName);
    } catch (err) {
      throw epicChildrenErr(j, `the item's own lane ${j.bundleName} does not load: ${errorText(err)}`);
    }
    if (lane === null) {
      throw epicChildrenErr(j, `the item's own lane ${j.bundleName} is not in this daemon's lane set, so its resume_reset cannot be read`);
    }
    if (lane.resumeReset === '') {
      throw epicChildrenErr(j, `the item's own lane ${j.bundleName} declares no resume_reset step for the changed-children marker`);
    }
    const marker = marshal(EpicResume, { reset_from: lane.resumeReset, snapshot_version: next.version });
    try {
      await writeAsync(path.join(j.capsuleDir, EpicResumeJSON), Buffer.from(marker + '\n'), 0o644);
    } catch (err) {
      throw epicChildrenErr(j, `${EpicResumeJSON} cannot be written: ${errorText(err)}`);
    }
  }
  try {
    await writeAsync(p, Buffer.from(marshal(EpicChildren, next) + '\n'), 0o644);
  } catch (err) {
    throw epicChildrenErr(j, `${ChildrenJSON} cannot be written: ${errorText(err)}`);
  }
}

/** snapshotChildren answers the snapshot's children of the hub's list: the landing record verbatim, sorted by seq. */
function snapshotChildren(items: readonly api.WorkItem[] | null): EpicChild[] {
  const sorted = [...(items ?? [])];
  sorted.sort((a, b) => Number(a.seq) - Number(b.seq)); // Array.prototype.sort is stable (sort.SliceStable)
  return sorted.map((wi) => {
    const c: EpicChild = { id: wi.id, slug: wi.slug, status: wi.status };
    const attrs = wi.attrs;
    if (attrs !== null && attrs !== undefined && Object.hasOwn(attrs, childWrapAttr)) {
      const wrap = attrs[childWrapAttr];
      if (wrap !== null && wrap !== undefined) {
        try {
          c.landing = new GoRawJSON(marshal(go.any, wrap));
        } catch {
          // json.Marshal failed: no landing (Go drops the error)
        }
      }
    }
    return c;
  });
}

/**
 * sameChildren answers whether the existing snapshot and the next one carry the same children (the version apart):
 * a missing landing and an explicit null are the one absence.
 */
function sameChildren(have: EpicChildren, next: EpicChildren): boolean {
  const a = have.children ?? [];
  const b = next.children ?? [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if ((x.id ?? '') !== (y.id ?? '') || (x.slug ?? '') !== (y.slug ?? '') || (x.status ?? '') !== (y.status ?? '') ||
      wrapKey(x.landing) !== wrapKey(y.landing)) {
      return false;
    }
  }
  return true;
}

/** wrapKey: the landing record's raw JSON, an absent one (nil or the null literal) as the one empty spelling. */
function wrapKey(raw: unknown): string {
  const s = raw instanceof GoRawJSON ? raw.text : raw === undefined || raw === null ? '' : JSON.stringify(raw);
  return s === '' || s === 'null' ? '' : s;
}

interface targetBranchView {
  target: string;
  checkout: string;
}
const targetBranchView: GoType<targetBranchView> = go.struct('runtime.targetBranchView', () => [
  go.field('target', go.string),
  go.field('checkout', go.string),
]);

/** capsuleIsEpic: the capsule's target-branch record names an epic (the checkout key and no target). */
async function capsuleIsEpic(capsuleDir: string): Promise<boolean> {
  try {
    const rec = decode(targetBranchView, await fsp.readFile(path.join(capsuleDir, TargetBranchJSON), 'utf8'));
    return (rec.checkout ?? '') !== '' && (rec.target ?? '') === '';
  } catch {
    return false;
  }
}

/** epicChildrenErr builds the typed refusal of a claim that cannot snapshot its children (DAEMON-507). */
function epicChildrenErr(j: JobCore, detail: string): PfError {
  return new PfError(ERROR_CODES.ErrDaemonSpawnFail, `work item ${j.wi}: the epic's children snapshot could not be written: ${detail}`);
}

/**
 * epicChildrenProvider answers the hub read of j's children the driver calls before every dispatch
 * (AgentStartInput.epicChildren); null on a capsule that is not an epic's. Async because the epic test reads
 * runtime-state/target-branch.json.
 */
export async function epicChildrenProvider(r: RuntimeCore, j: JobCore): Promise<(() => Promise<capsule.EpicChild[] | null>) | null> {
  if (!(await capsuleIsEpic(j.capsuleDir))) return null;
  return async () => snapshotChildren(await r.hub.listChildren(j.wi));
}
