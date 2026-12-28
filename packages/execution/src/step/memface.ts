// The recalled-memories snapshot of a claim. The AIHub call is made here with the Cell's own credential: the spawned agents
// hold no AIHub credential or URL, and no route serves this.

import { byteText } from '@polyforge/kernel';
import { OrderedObject, parseOrdered } from '@polyforge/contract/host';
import { hubStrings } from './hub-data.ts';
import type { RecalledMemory } from '@polyforge/memory';
import type { StepHub } from './types.ts';

/** The bound of each hit's excerpt, in characters. */
const snapshotExcerptRunes = 1200;

/**
 * The search is scoped to the work item's own project. A failure rejects: the caller degrades it to an empty list with a
 * notice. It takes the raw route, not the client's keyword retrieval, whose excerpts are shorter than the snapshot's.
 */
export function recallSnapshot(hub: Pick<StepHub, 'recallMemories'>): (query: string, project: string, topK: number) => Promise<RecalledMemory[]> {
  return async (query, project, topK) => {
    const raw = await hub.recallMemories(query, project, topK, snapshotExcerptRunes);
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
