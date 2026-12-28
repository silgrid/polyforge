import { byteText } from '@polyforge/kernel';
import { answerStrings, pageItems } from '@polyforge/contract/host';
import type { RecalledMemory } from '@polyforge/memory';
import type { StepHub } from './types.ts';

const snapshotExcerptRunes = 1200;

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
