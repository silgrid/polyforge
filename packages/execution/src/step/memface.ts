// memface.ts — the claim-time memory adapter: the station-side half of the recalled-memories snapshot
// (polyforge#286 dev.29 E1; Go: internal/polyforge/daemon/memface.go). The AIHub call is made HERE, with the
// Cell's own credential: the spawned agents hold no AIHub credential, no AIHub URL and no direct server path. The
// runtime's materialize (runtime Config.memoryRecall) writes the answer as the static snapshot.
//
// Reach: station code only; no route serves it and no step agent reaches it.

import { byteText } from '@polyforge/kernel';
import { OrderedObject, parseOrdered } from '@polyforge/contract/host';
import { hubStrings, queryText } from './hub-data.ts';
import type { RecalledMemory } from '@polyforge/memory';
import type { StepHub } from './types.ts';

/** Go snapshotExcerptRunes: each hit's excerpt bound — the static snapshot carries short prefixes. */
const snapshotExcerptRunes = 1200;

/**
 * Go recallSnapshot: the claim-time seam — goal+content (and the work item's own project, so the search is scoped
 * to exactly that project) in, the top-K hits (identity + bounded excerpt) out. Failures reject; materialize
 * degrades them to a noticed empty list. The search is the raw route's, not the client's keyword retrieval: the
 * snapshot's excerpts run longer than a search answer's.
 */
export function recallSnapshot(hub: Pick<StepHub, 'doRaw'>): (query: string, project: string, topK: number) => Promise<RecalledMemory[]> {
  return async (query, project, topK) => {
    const v = new URLSearchParams({ q: query, match: 'any' });
    if (project !== '') v.set('project', project);
    if (topK > 0) v.set('limit', String(topK));
    v.set('excerpt', String(snapshotExcerptRunes));
    const raw = await hub.doRaw('GET', '/api/v1/memories/search?' + queryText(v));
    if (raw === null) return [];
    const doc = parseOrdered(byteText(raw));
    if (doc === null) return [];
    if (!(doc instanceof OrderedObject)) throw new Error('expected a memory search answer');
    const items = doc.entries.findLast(([key]) => key.toLowerCase() === 'items')?.[1] ?? [];
    if (!Array.isArray(items)) throw new Error('expected memory search items');
    return items.map((hit) => {
      const found = hubStrings(hit, ['id', 'type', 'title', 'content_excerpt']);
      return { id: found.id ?? '', type: found.type ?? '', title: found.title ?? '', excerpt: found.content_excerpt ?? '' };
    });
  };
}
