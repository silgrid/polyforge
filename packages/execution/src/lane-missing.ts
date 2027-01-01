import { TICKET_LANE_FIELDS, workedBySession } from '@polyforge/contract';
import { wistatus, type cli as wire } from '@polyforge/contract/host';
import { workflow, type LaneRoots } from '@polyforge/workflow/host';

export interface LaneMissing { id: string; slug?: string; bundle: string; code: string }

export async function missingLanes(roots: LaneRoots, items: readonly Partial<wire.WIView>[]): Promise<LaneMissing[] | null> {
  let names: Set<string>;
  try { names = new Set((await workflow({ ...roots, fields: TICKET_LANE_FIELDS }).lanes.list()).map(l => l.name)); } catch { return null; }
  const out = items.flatMap(({ id = '', slug = '', status = '', bundle_name: bundle }) =>
    wistatus.PrepStatuses.includes(status) && bundle && !workedBySession(bundle) && !names.has(bundle) ? [{ id, slug, bundle, code: 'WFC-123' }] : []);
  if (!out.length) return null;
  return out.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
}

export function missingLanesText(rows: readonly LaneMissing[]): string {
  const parts = rows.map((m) => `${m.slug || m.id} (lane ${m.bundle})`);
  return `WFC-123: ${rows.length} queued work item(s) bound to a lane this host does not have — a claim refuses them and they stay queued: ${parts.join(', ')}; re-bind each to a lane of this host (pf file edit <wi> --bundle <lane>) or cancel it`;
}
