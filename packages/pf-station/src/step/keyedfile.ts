// keyedfile.ts — the station's keyed filing, through the Cell's own credentials (polyforge#286 dev.29 E1; Go:
// internal/polyforge/daemon/keyedfile.go): fileKeyed files a work item on a lane, not submitted, idempotent by the
// ticket's key (a line of its body), looked up before filing — a step's pending `pf step hub file` (stepHubSink,
// stephub.ts). Nothing here submits what it files.
//
// Reachability: station code only. No route serves the writes directly; a step reaches them only as the pending
// writes of its `pf step hub` calls, made by the station when its round hands off done (a step process holds no
// AIHub key and no machine key).

import * as gostd from '@polyforge/pf-core/gostd';
import { decode, go, type GoType, type api } from '@polyforge/pf-core/contract';
import { WrappedError } from '@polyforge/pf-core/errors';
import type { AihubClient, Relation } from '@polyforge/pf-core/aihub';

/**
 * Go ticketKeyLine: the line a filed ticket's body carries its key in. A stored marker, not a lane concept: a data
 * format already written into the content of existing tickets, by which fileKeyed finds a filed ticket again. Its
 * literal stays as it is — renamed, the next batch would re-file duplicate fix tickets.
 */
export function ticketKeyLine(key: string): string {
  return 'integration-ticket-key: ' + key;
}

/** Go api.DisplayName: the slug when the work item has one, else its id. */
function displayName(slug: string, id: string): string {
  return slug !== '' ? slug : id;
}

const Created: GoType<{ id?: string; slug?: string }> = go.struct('', () => [go.field('id', go.string), go.field('slug', go.string)]);

/**
 * Go fileKeyed: files a work item of project on lane (not submitted), idempotent by key — a work item of the
 * project on that lane whose body carries the key's line (ticketKeyLine) is answered instead of filing another;
 * the filed body carries the line. An empty key files unconditionally. Its relations ride the create (AIHub writes
 * them in the create transaction).
 */
export async function fileKeyed(
  c: Pick<AihubClient, 'listWorkItems' | 'createWorkItem'> & Partial<Pick<AihubClient, 'createWorkItemStamped'>>,
  project: string,
  lane: string,
  key: string,
  goal: string,
  content: string,
  priority: string,
  labels: string[] | null,
  pin: api.LanePin | null = null,
  source = '',
  relations: Relation[] | null = null,
): Promise<string> {
  const bundle = lane;
  if (key !== '') {
    const line = ticketKeyLine(key);
    let items;
    try {
      items = await c.listWorkItems({ project, bundle, limit: 1000 });
    } catch (e) {
      throw new WrappedError(`looking up the ticket ${key} before filing it: `, e);
    }
    for (const it of items ?? []) {
      if (it.content != null && it.content.includes(line)) return displayName(it.slug ?? '', it.id ?? '');
    }
    content = content.replace(/\n+$/, '') + '\n\n' + line + '\n';
  }
  const req = {
    project, goal, content, priority, labels, bundle_name: bundle,
    ...(pin !== null ? { lane_pin: pin } : {}),
    ...(relations !== null && relations.length > 0 ? { relations } : {}),
  };
  // the station's stamp rides a signed create; without one (a test client) the create is plain
  const raw = source !== '' && c.createWorkItemStamped ? await c.createWorkItemStamped(req, source) : await c.createWorkItem(req);
  let wi: { id?: string; slug?: string } = {};
  let err = '<nil>';
  if (raw === null) err = 'unexpected end of JSON input';
  else {
    try {
      wi = decode(Created, gostd.decodeGoString(raw)) ?? {};
    } catch (e) {
      err = (e as Error).message;
    }
  }
  if (err !== '<nil>' || !wi.id) throw new Error(`the created ticket's answer is unreadable: ${err}`);
  return displayName(wi.slug ?? '', wi.id);
}
