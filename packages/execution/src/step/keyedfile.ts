// Files a work item without submitting it. Station code only: a step reaches it through the pending writes of its
// `pf step hub` calls, made when its round hands off done (a step process holds no AIHub or machine key).

import { hubFields } from './hub-data.ts';
import type { api } from '@polyforge/contract/host';
import { WrappedError } from '@polyforge/kernel';
import type { AihubClient, Relation } from '@polyforge/hub';
import { displayName } from '@polyforge/workitem';

/** Already written into existing tickets, by which fileKeyed finds them again: renamed, the next batch would file duplicates. */
export function ticketKeyLine(key: string): string {
  return 'integration-ticket-key: ' + key;
}


/**
 * A work item of the project and lane whose body carries the key's line is answered instead of filing another; an empty
 * key files unconditionally. The relations ride the create, so AIHub writes them in the same transaction.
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
      if (it.content?.split('\n').includes(line)) return displayName(it.slug ?? '', it.id ?? '');
    }
    content = content.replace(/\n+$/, '') + '\n\n' + line + '\n';
  }
  const req = {
    project, goal, content, priority, labels, bundle_name: bundle,
    ...(relations !== null && relations.length > 0 ? { relations } : {}),
  };
  // the station's stamp rides a signed create; without one (a test client) the create is plain
  const raw = source !== '' && c.createWorkItemStamped ? await c.createWorkItemStamped(req, source) : await c.createWorkItem(req);
  let wi: { id?: string; slug?: string } = {};
  let err = '<nil>';
  if (raw === null) err = 'unexpected end of JSON input';
  else {
    try {
      wi = hubFields(raw, ['id', 'slug']);
    } catch (e) {
      err = (e as Error).message;
    }
  }
  if (err !== '<nil>' || !wi.id) throw new Error(`the created ticket's answer is unreadable: ${err}`);
  return displayName(wi.slug ?? '', wi.id);
}
