// The recalled-memories snapshot of a claim. The AIHub call is made here with the Cell's own credential: the spawned agents
// hold no AIHub credential or URL, and no route serves this.

import { byteText } from '@polyforge/kernel';
import { answerStrings, pageItems } from '@polyforge/contract/host';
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
    return pageItems(JSON.parse(byteText(raw)), 'the memory search', (hit) => {
      const found = answerStrings(hit, ['id', 'type', 'title', 'content_excerpt'], 'a memory');
      return { id: found.id ?? '', type: found.type ?? '', title: found.title ?? '', excerpt: found.content_excerpt ?? '' };
    });
  };
}
