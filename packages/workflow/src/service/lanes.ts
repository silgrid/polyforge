import { statSync } from 'node:fs';
import { join } from 'node:path';
import { workedBySession, type LaneHeader, type LanePin } from '@polyforge/contract';
import { wistatus } from '@polyforge/contract/host';
import type { cli as wire } from '@polyforge/contract/host';
import { laneRegistry, workflow, type LaneRoots } from './index.ts';
import { isBuiltinName } from './installed.ts';

export type InspectedLane = {
  name: string;
  source: string;
  dir: string;
  header: LaneHeader | null;
  errors: string[];
  hash?: string;
  builtin?: boolean;
  /** A custom lane whose name the host package also ships: the custom one runs until it is renamed. */
  sameNameAsBuiltin?: boolean;
};

export interface LaneOfSource {
  /** null when the station does not answer */
  laneRoots(): Promise<LaneRoots | null>;
  /** the routed Cell's AIHub, for a lane pinned to the registry */
  aihub(): Promise<{ doRaw(method: string, path: string, body?: unknown): Promise<Buffer | null> }>;
}

/** A lane that does not load is listed with its contract errors, not skipped. */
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

/** A lane with contract errors is skipped. */
export async function laneHeaders(roots: LaneRoots): Promise<LaneHeader[]> {
  return (await inspectLanes(roots)).flatMap(l => l.header ?? []);
}

// Missing or unreadable lanes never exempt a work item from preparation.
export function requiresAcceptance(lane: LaneHeader | null) { return lane?.acceptance !== 'none'; }

/** Null when the host has none of that name, or it is unreadable. */
export async function laneFor(roots: LaneRoots | null, bundle: string): Promise<LaneHeader | null> {
  if (!roots) return null;
  try { return (await workflow(roots).lanes.read(bundle)).header; } catch { return null; }
}

/** Null when no station answers. A registry-pinned lane reads the registry through the Cell's AIHub. */
export async function laneOf(c: LaneOfSource, bundle: string, pin?: LanePin): Promise<LaneHeader | null> {
  const roots = await c.laneRoots();
  if (!roots || !pin) return laneFor(roots, bundle);
  try {
    const registry = pin.source === 'registry' ? laneRegistry(await c.aihub()) : undefined;
    return (await workflow({ ...roots, registry }).lanes.read(bundle, pin)).header;
  } catch { return null; }
}

export interface LaneMissing { id: string; slug?: string; bundle: string; code: string }

/**
 * Work items in preparation whose lane this host does not have (WFC-123): a claim refuses them and they stay queued.
 * null = none, or the lanes are unreadable, which is the doctor row's own report.
 */
export async function missingLanes(roots: LaneRoots, items: readonly Partial<wire.WIView>[]): Promise<LaneMissing[] | null> {
  let names: Set<string>;
  try { names = new Set((await workflow(roots).lanes.list()).map(l => l.name)); } catch { return null; }
  const out = items.flatMap(({ id = '', slug = '', status = '', bundle_name: bundle }) =>
    wistatus.PrepStatuses.includes(status) && bundle && !workedBySession(bundle) && !names.has(bundle) ? [{ id, slug, bundle, code: 'WFC-123' }] : []);
  if (!out.length) return null;
  return out.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
}

export function missingLanesText(rows: readonly LaneMissing[]): string {
  const parts = rows.map((m) => `${m.slug || m.id} (lane ${m.bundle})`);
  return `WFC-123: ${rows.length} queued work item(s) bound to a lane this host does not have — a claim refuses them and they stay queued: ${parts.join(', ')}; re-bind each to a lane of this host (pf file edit <wi> --bundle <lane>) or cancel it`;
}
