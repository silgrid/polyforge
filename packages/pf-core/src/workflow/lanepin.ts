// lanepin.ts — a work item's lane pin (polyforge#286 dev.31 REG-HOST; design inv/dev31/workflow-design.md §5.3
// rules 1–2; docs/reference/workflow-contract.md, "Pinned lanes"): which lane a work item runs, written when it is
// bound to a lane (the station's create and re-bind proxy, a step's keyed filing) and frozen by its first claim.
//
//   {source: builtin, name}                 the claiming host's Bundle lane
//   {source: public, name, version, hash}   one public workflow version, fetched by its content hash
//   {source: workspace, name, hash}         a workspace's user lane (hash: its directory's content when bound)

import * as fs from 'node:fs';
import type { LanePin } from '../contract/gen/api.ts';
import { join } from '../gostd/filepath.ts';
import { contentHash, SourceBuiltin } from './snapshot.ts';
import { SourcePublic, SourceWorkspace, type LaneSet } from './laneset.ts';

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
