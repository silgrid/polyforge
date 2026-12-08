// lanepin.ts — a work item's lane pin (polyforge#286 dev.31 REG-HOST; design inv/dev31/workflow-design.md §5.3
// rules 1–2; docs/reference/workflow-contract.md, "Pinned lanes"): which lane a work item runs, written when it is
// bound to a lane (the station's create and re-bind proxy, a step's keyed filing) and frozen by its first claim.
//
//   {source: builtin, name}                 the claiming host's Bundle lane, else its installed official lane of that name
//   {source: public, name, version, hash}   one public workflow version, fetched by its content hash
//   {source: workspace, name, hash}         a workspace's user lane (hash: its directory's content when bound)

import * as fs from 'node:fs';
import type { LanePin } from '../contract/gen/api.ts';
import { join } from '../gostd/filepath.ts';
import { contentHash, SourceBuiltin } from './snapshot.ts';
import { SourcePublic, SourceWorkspace, loadLane, type InstalledLane, type LaneSet } from './laneset.ts';
import { asLoadError } from './contract.ts';
import { officialHere } from './official.ts';
import { lanePresent } from './workflow.ts';
import type { Lane } from './load.ts';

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

/** pinFor: the pin of the lane name as set resolves it, null when the set does not carry it (or its directory is unreadable). */
export function pinFor(set: LaneSet, name: string): LanePin | null {
  const r = set.resolve(name);
  if (!r.ok) return null;
  if (r.source === SourceBuiltin) return { source: SourceBuiltin, name };
  if (r.source === SourcePublic) {
    const inst = set.installedLane(name);
    return inst === null ? null : { source: SourcePublic, name, version: inst.version, hash: inst.hash };
  }
  if (r.source === SourceWorkspace) {
    try {
      return { source: SourceWorkspace, name, hash: laneDirHash(r.dir) };
    } catch {
      return null;
    }
  }
  return null;
}

/** LaneBinding: what a bind of a work item to a lane carries — its pin and whether the lane holds one open item per project. */
export interface LaneBinding {
  pin: LanePin | null;
  /** the lane declares `exclusive: true` (any source: built-in, installed public, user) */
  exclusive: boolean;
}

/** bindingFor: the pin of the lane name as set resolves it and its `exclusive` declaration (false when it does not load). */
export function bindingFor(set: LaneSet, name: string): LaneBinding {
  const pin = pinFor(set, name);
  if (pin === null) return { pin: null, exclusive: false };
  let exclusive = false;
  try {
    const { lane, error } = set.load(name);
    exclusive = error === null && lane !== null && lane.exclusive;
  } catch {
    exclusive = false;
  }
  return { pin, exclusive };
}

/**
 * pinnedLaneDir: where the lane a pin names is read in set — a built-in pin the set's built-in lane (else its stand-in
 * install, builtinStandIn, from the directory publicDir answers), a workspace pin
 * the set's user lane, a public pin the directory publicDir answers for its version (null when absent there, or when
 * a built-in lane carries the name: not selectable here). null when the set does not carry it.
 */
export function pinnedLaneDir(set: LaneSet, bundle: string, pin: LanePin, publicDir: (name: string, hash: string) => string | null): { dir: string; source: string } | null {
  if (set.builtin === '') return null;
  if (pin.source === SourceBuiltin) {
    if (lanePresent(set.builtin, bundle)) return { dir: join(set.builtin, bundle), source: SourceBuiltin };
    const inst = builtinStandIn(set, bundle);
    const dir = inst === null ? null : publicDir(inst.name, inst.hash);
    return dir === null ? null : { dir, source: SourcePublic };
  }
  if (pin.source === SourceWorkspace) return set.user !== '' && lanePresent(set.user, bundle) ? { dir: join(set.user, bundle), source: SourceWorkspace } : null;
  if (pin.source !== SourcePublic || lanePresent(set.builtin, bundle)) return null;
  const dir = publicDir(pin.name, pin.hash ?? '');
  return dir === null ? null : { dir, source: SourcePublic };
}

/**
 * builtinStandIn: what a built-in pin of name runs when this host's Bundle ships no such lane — the project's install
 * of that name, provided the Bundle's official set names its content hash (this release's or an earlier one's), so it
 * is the lane a release shipped under that name. null otherwise: the work item stays queued.
 */
export function builtinStandIn(set: LaneSet, name: string): InstalledLane | null {
  if (set.builtin === '' || lanePresent(set.builtin, name)) return null;
  const inst = set.installedLane(name);
  return inst !== null && officialHere(set.builtin, inst.hash) !== null ? inst : null;
}

/** pinnedLane: the lane a pin names, loaded over set's built-in shared tree; null when not carried or it does not load. */
export function pinnedLane(set: LaneSet, bundle: string, pin: LanePin, publicDir: (name: string, hash: string) => string | null): Lane | null {
  const r = pinnedLaneDir(set, bundle, pin, publicDir);
  if (r === null) return null;
  try {
    const { lane, errors } = loadLane(r.dir, r.source, set.shared());
    return asLoadError(r.dir, errors) === null ? lane : null;
  } catch {
    return null;
  }
}

/** pinText: a pin as a person reads it — builtin:develop, public:my-lane@v3, workspace:mine#sha256:… */
export function pinText(pin: LanePin | null | undefined): string {
  if (pin === null || pin === undefined) return 'none';
  if (pin.source === SourcePublic) return `public:${pin.name}@v${pin.version ?? 0}`;
  if (pin.source === SourceWorkspace) return `workspace:${pin.name}#${pin.hash ?? ''}`;
  return `${pin.source}:${pin.name}`;
}

/** samePin: two pins name the same lane version (absent = absent). */
export function samePin(a: LanePin | null | undefined, b: LanePin | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  return a.source === b.source && a.name === b.name && Number(a.version ?? 0) === Number(b.version ?? 0) && (a.hash ?? '') === (b.hash ?? '');
}
