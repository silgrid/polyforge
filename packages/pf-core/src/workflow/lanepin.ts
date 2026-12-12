// lanepin.ts — a work item's lane pin (docs/reference/workflow-contract.md, "Pinned lanes"): which lane version a
// work item runs, written by its first claim on the host that executes it and frozen from then on.
//
//   {source: installed, name, hash}   a lane of the executing host's installed lanes (hash: its content when claimed)
//   {source: workspace, name, hash}   a workspace's user lane (hash: its content when claimed)
//
// A stored pin of an earlier release (builtin, public) runs the same-named installed lane; a claim records the change.
// That reading goes once no unclaimed work item can carry such a pin (the store refuses to write one).

import * as fs from 'node:fs';
import type { LanePin } from '../../../contract/index.ts';
import { join } from '../gostd/filepath.ts';
import { contentHash, SourceInstalled } from './snapshot.ts';
import { SourceWorkspace, loadLane, type LaneSet } from './laneset.ts';
import { asLoadError } from './contract.ts';
import { lanePresent } from './workflow.ts';
import type { Lane } from './load.ts';

/** SourceBuiltinPin: the pin source of a built-in lane, which stored pins of earlier releases carry (read, never written). */
export const SourceBuiltinPin = 'builtin';

/** SourcePublicPin: the pin source of a lane an earlier release's AIHub registry served (read, never written). */
export const SourcePublicPin = 'public';

/** laneDirFiles: every regular file under a lane directory, as lane-relative slash paths. */
export function laneDirFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const rel = join(e.parentPath, e.name).slice(dir.length + 1);
    out.push(rel.split('\\').join('/'));
  }
  return out;
}

/** laneDirHash: a lane directory's content hash (snapshot.ts contentHash over every regular file under it). */
export function laneDirHash(dir: string): string {
  return contentHash(dir, laneDirFiles(dir));
}

/** pinFor: the pin a first claim writes for the lane name as set resolves it; null when the set does not carry it (or it is unreadable). */
export function pinFor(set: LaneSet, name: string): LanePin | null {
  const r = set.resolve(name);
  if (!r.ok || (r.source !== SourceInstalled && r.source !== SourceWorkspace)) return null;
  try {
    return { source: r.source, name, hash: laneDirHash(r.dir) };
  } catch {
    return null;
  }
}

/** laneExclusive: the lane name as set resolves it declares `exclusive: true` (false when it does not load). */
export function laneExclusive(set: LaneSet, name: string): boolean {
  try {
    const { lane, error } = set.load(name);
    return error === null && lane !== null && lane.exclusive;
  } catch {
    return false;
  }
}

/**
 * pinnedLaneDir: where the lane a pin names is read in set — a workspace pin the set's user lane, any other the
 * installed lane of its name (an installed pin's hash may differ: the lane runs as it is here and the claim records
 * it). null when the set does not carry it, or for a source this pf does not know.
 */
export function pinnedLaneDir(set: LaneSet, bundle: string, pin: LanePin): { dir: string; source: string } | null {
  if (set.builtin === '') return null;
  if (pin.source === SourceWorkspace) return set.user !== '' && lanePresent(set.user, bundle) ? { dir: join(set.user, bundle), source: SourceWorkspace } : null;
  if (pin.source !== SourceInstalled && pin.source !== SourceBuiltinPin && pin.source !== SourcePublicPin) return null;
  return lanePresent(set.builtin, bundle) ? { dir: join(set.builtin, bundle), source: SourceInstalled } : null;
}

/** pinnedLane: the lane a pin names, loaded over set's shared tree; null when not carried or it does not load. */
export function pinnedLane(set: LaneSet, bundle: string, pin: LanePin): Lane | null {
  const r = pinnedLaneDir(set, bundle, pin);
  if (r === null) return null;
  try {
    const { lane, errors } = loadLane(r.dir, r.source, set.shared());
    return asLoadError(r.dir, errors) === null ? lane : null;
  } catch {
    return null;
  }
}

/** pinText: a pin as a person reads it — installed:develop#sha256:…, workspace:mine#sha256:… (builtin:develop, public:x@v3 stored earlier) */
export function pinText(pin: LanePin | null | undefined): string {
  if (pin === null || pin === undefined) return 'none';
  if (pin.source === SourcePublicPin) return `public:${pin.name}@v${pin.version ?? 0}`;
  if (pin.source === SourceInstalled || pin.source === SourceWorkspace) return `${pin.source}:${pin.name}#${pin.hash ?? ''}`;
  return `${pin.source}:${pin.name}`;
}

/** samePin: two pins name the same lane version (absent = absent). */
export function samePin(a: LanePin | null | undefined, b: LanePin | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  return a.source === b.source && a.name === b.name && Number(a.version ?? 0) === Number(b.version ?? 0) && (a.hash ?? '') === (b.hash ?? '');
}
