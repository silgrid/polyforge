import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { LaneHeader, LanePin } from '@polyforge/contract';
import { workflow, type LaneRegistry, type LaneRoots } from './index.ts';
import { isBuiltinName } from './installed.ts';

export type InspectedLane = {
  name: string;
  source: string;
  dir: string;
  header: LaneHeader | null;
  errors: string[];
  hash?: string;
  builtin?: boolean;
  sameNameAsBuiltin?: boolean;
};

export interface LaneOfSource {
  laneRoots(): Promise<LaneRoots | null>;
  registry?(): Promise<LaneRegistry>;
}

export async function inspectLanes(roots: LaneRoots): Promise<InspectedLane[]> {
  if (!statSync(roots.factory).isDirectory()) {
    throw Object.assign(new Error(`${roots.factory}: not a directory`), { code: 'ENOTDIR', path: roots.factory });
  }
  return (await workflow(roots).lanes.list()).map(({ name, source, hash, builtin, header, error }) => {
    const dir = join(builtin ? roots.factory : roots.custom, name);
    return {
      name, source, dir, header: error ? null : header ?? null, errors: error ? [`${join(dir, 'LANE.md')}: ${error}`] : [],
      ...(hash ? { hash } : {}), ...(builtin ? { builtin } : isBuiltinName(roots.factory, name) ? { sameNameAsBuiltin: true } : {}),
    };
  });
}

export async function laneHeaders(roots: LaneRoots): Promise<LaneHeader[]> {
  return (await inspectLanes(roots)).flatMap(l => l.header ?? []);
}

export function requiresAcceptance(lane: LaneHeader | null) { return lane?.acceptance !== 'none'; }

export async function laneFor(roots: LaneRoots | null, bundle: string): Promise<LaneHeader | null> {
  if (!roots) return null;
  try { return (await workflow(roots).lanes.read(bundle)).header; } catch { return null; }
}

export async function laneOf(c: LaneOfSource, bundle: string, pin?: LanePin): Promise<LaneHeader | null> {
  const roots = await c.laneRoots();
  if (!roots || !pin) return laneFor(roots, bundle);
  try {
    const registry = pin.source === 'registry' ? await c.registry?.() : undefined;
    return (await workflow({ ...roots, registry }).lanes.read(bundle, pin)).header;
  } catch { return null; }
}
