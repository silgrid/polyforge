import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { LaneFields, LaneHeader, LanePin } from '@polyforge/contract';
import { workflow, type LaneRegistry, type LaneRoots } from './index.ts';

export type InspectedLane = {
  name: string;
  source: string;
  dir: string;
  header: LaneHeader | null;
  md?: string;
  errors: string[];
  hash?: string;
  builtin?: boolean;
};

export interface LaneOfSource {
  laneRoots(): Promise<LaneRoots | null>;
  registry?(): Promise<LaneRegistry>;
}

export async function inspectLanes(roots: LaneRoots, fields?: LaneFields): Promise<InspectedLane[]> {
  if (!statSync(roots.factory).isDirectory()) {
    throw Object.assign(new Error(`${roots.factory}: not a directory`), { code: 'ENOTDIR', path: roots.factory });
  }
  return (await workflow({ ...roots, fields }).lanes.inspect()).map(({ entry: { name, source, hash, builtin, header, error }, md }) => {
    const dir = join(builtin ? roots.factory : roots.custom, name);
    return {
      name, source, dir, header: error ? null : header ?? null, errors: error ? [`${join(dir, 'LANE.md')}: ${error}`] : [],
      ...(md !== undefined ? { md } : {}), ...(hash ? { hash } : {}), ...(builtin ? { builtin } : {}),
    };
  });
}

export async function laneHeaders(roots: LaneRoots, fields?: LaneFields): Promise<LaneHeader[]> {
  return (await inspectLanes(roots, fields)).flatMap(l => l.header ?? []);
}

export async function laneFor(roots: LaneRoots | null, bundle: string, fields?: LaneFields): Promise<LaneHeader | null> {
  if (!roots) return null;
  try { return (await workflow({ ...roots, fields }).lanes.read(bundle)).header; } catch { return null; }
}

export async function laneOf(c: LaneOfSource, bundle: string, pin?: LanePin, fields?: LaneFields): Promise<LaneHeader | null> {
  const roots = await c.laneRoots();
  if (!roots || !pin) return laneFor(roots, bundle, fields);
  try {
    const registry = pin.source === 'registry' ? await c.registry?.() : undefined;
    return (await workflow({ ...roots, registry, fields }).lanes.read(bundle, pin)).header;
  } catch { return null; }
}
