// epicguard.ts — Go: internal/polyforge/driver/epicguard.go (polyforge#286 dev.29 D2a; polyforge#117 AC2/Q5).
// The re-check: before EVERY dispatch the driver compares the hub's current children (Config.epicChildren) with
// the claim's immutable snapshot (capsule ChildrenJSON); a child that failed or was canceled, one the snapshot
// does not carry, one gone from the live set, or a status that moved parks the workflow blocked on the driver's
// own authority (the caller's blocked transition) — no question asked. The resume reset: a changed snapshot wrote
// capsule EpicResumeJSON; the plan pass lands it as ONE owner-class rewind to the step it names (charged to no
// budget) and the marker is consumed. A marker whose target is not behind the current step resets nothing.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capsule } from '@polyforge/pf-core';
import { decode } from '@polyforge/pf-core/contract';
import type { DriverCore } from './core.ts';
import { applyOwnerRewindLocked, ownerRewindTargets } from './ownerrewind.ts';
import { clipRunes, type AppliedInfo, type TransitionRequest } from './transition.ts';

/** the resume reset's event: the snapshot version that moved, the step the lane re-runs from */
export const EvEpicResume = 'epic_resume';

/** Go: epicChildrenPath — the capsule's snapshot path. */
export function epicChildrenPath(capsuleDir: string): string {
  return join(capsuleDir, capsule.ChildrenJSON);
}

/** Go: epicResumePath — the capsule's resume marker path. */
export function epicResumePath(capsuleDir: string): string {
  return join(capsuleDir, capsule.EpicResumeJSON);
}

/** Go's `%v` of an error from os.ReadFile/json.Unmarshal, as near as Node words it. */
function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Go: readEpicChildren — the capsule's snapshot, null when it is not there at all; present-but-unreadable rejects
 * (the claim wrote the file, so a torn one is the machine's to fix, never a pass).
 */
export async function readEpicChildren(capsuleDir: string): Promise<capsule.EpicChildren | null> {
  let raw: string;
  try {
    raw = await readFile(epicChildrenPath(capsuleDir), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error("the epic's children snapshot is unreadable: " + errText(e), { cause: e });
  }
  try {
    return decode(capsule.EpicChildren, raw);
  } catch (e) {
    throw new Error("the epic's children snapshot does not parse: " + errText(e), { cause: e });
  }
}

/**
 * Go: epicChildrenBlocked — why the dispatch of stepID may not run over the epic's children as they stand ("" =
 * it may): the hub read, the snapshot read or the comparison.
 */
export async function epicChildrenBlocked(d: DriverCore, stepID: string): Promise<string> {
  const read = d.cfg.epicChildren;
  if (!read) return ''; // not an epic, or the lane runs no re-check
  let snap: capsule.EpicChildren | null;
  try {
    snap = await readEpicChildren(d.wi.capsuleDir);
  } catch (e) {
    return `step ${stepID}: the epic's children re-check could not read the claim's snapshot: ${errText(e)}`;
  }
  if (snap === null) return ''; // no snapshot: the capsule is not an epic's
  let live: capsule.EpicChild[] | null;
  try {
    live = await read();
  } catch (e) {
    return `step ${stepID}: the epic's children cannot be read from the work-item service: ${errText(e)}`;
  }
  const byID = new Map<string, capsule.EpicChild>();
  for (const c of snap.children ?? []) byID.set(c.id ?? '', c);
  const liveIDs = new Set<string>();
  for (const c of live ?? []) {
    liveIDs.add(c.id ?? '');
    const had = byID.get(c.id ?? '');
    if (had === undefined) {
      return `step ${stepID}: the epic's children changed: ${epicChildName(c)} (in the live set, not the claim's snapshot) — the epic is blocked for the owner`;
    }
    if ((had.status ?? '') !== (c.status ?? '')) {
      return `step ${stepID}: the epic's children changed: ${epicChildName(c)} is ${c.status ?? ''} (the claim's snapshot has it ${had.status ?? ''}) — the epic is blocked for the owner`;
    }
  }
  for (const c of snap.children ?? []) {
    if (!liveIDs.has(c.id ?? '')) {
      return `step ${stepID}: the epic's children changed: ${epicChildName(c)} is no longer among the epic's children — the epic is blocked for the owner`;
    }
  }
  return '';
}

/** Go: epicChildName — the child's slug, else its id. */
export function epicChildName(c: capsule.EpicChild): string {
  return (c.slug ?? '') !== '' ? c.slug! : (c.id ?? '');
}

/**
 * Go: epicResumePending — the resume marker the plan pass must land (null = none); a marker that does not parse,
 * or names no step, rejects (the claim wrote it atomically; a torn one is the machine's).
 */
export async function epicResumePending(d: DriverCore): Promise<capsule.EpicResume | null> {
  let raw: string;
  try {
    raw = await readFile(epicResumePath(d.wi.capsuleDir), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error("the epic's resume marker is unreadable: " + errText(e), { cause: e });
  }
  let marker: capsule.EpicResume;
  try {
    marker = decode(capsule.EpicResume, raw);
  } catch (e) {
    throw new Error("the epic's resume marker does not parse: " + errText(e), { cause: e });
  }
  if ((marker.reset_from ?? '') === '') throw new Error("the epic's resume marker names no step to reset from");
  return marker;
}

/**
 * Go: applyEpicResumeLocked — the resume marker as an owner-class rewind to the step it names: nothing to reset
 * when that step is not behind the current one — the marker is consumed either way.
 */
export function applyEpicResumeLocked(d: DriverCore, req: TransitionRequest, info: AppliedInfo): void {
  const rw = req.ownerRewind ?? null;
  if (rw === null) throw new Error('driver: an epic resume write carries no rewind request');
  for (const t of ownerRewindTargets(d.workflow, d.exec) ?? []) {
    if (t === rw.to) {
      applyOwnerRewindLocked(d, { kind: req.kind, ownerRewind: rw }, info);
      info.extra.push({ kind: EvEpicResume, body: { spawn_n: d.spawnN, to: rw.to, reason: clipRunes(rw.reason, 2000) } });
      return;
    }
  }
  // nothing to reset: the marker is stale for this position, consumed without a move
}
