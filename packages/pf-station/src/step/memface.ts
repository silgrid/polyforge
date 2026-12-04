// memface.ts — the claim-time memory adapter: the station-side half of the recalled-memories snapshot
// (polyforge#286 dev.29 E1; Go: internal/polyforge/daemon/memface.go). The AIHub call is made HERE, with the
// Cell's own credential: the spawned agents hold no AIHub credential, no AIHub URL and no direct server path. The
// runtime's materialize (runtime Config.memoryRecall) writes the answer as the static snapshot.
//
// Reach: station code only; no route serves it and no step agent reaches it.

import { GoValues } from '@polyforge/pf-core/aihub';
import { gotext } from '@polyforge/pf-core/config';
import { decode, go, type GoType } from '@polyforge/pf-core/contract';
import type { RecalledMemory } from '@polyforge/pf-engine/runtime/state';
import type { StepHub } from './types.ts';

/** Go snapshotExcerptRunes: each hit's excerpt bound — the static snapshot carries short prefixes. */
export const snapshotExcerptRunes = 1200;

/** Go memSearchHit: one search answer row with the excerpt extension. */
export interface MemSearchHit {
  id?: string;
  type?: string;
  title?: string | null;
  content_excerpt?: string;
}
const MemSearchHit: GoType<MemSearchHit> = go.struct('daemon.memSearchHit', () => [
  go.field('id', go.string),
  go.field('type', go.string),
  go.field('title', go.ptr(go.string)),
  go.field('content_excerpt', go.string),
]);
const SearchAnswer: GoType<{ items?: MemSearchHit[] | null }> = go.struct('', () => [go.field('items', go.slice(MemSearchHit))]);

/**
 * Go recallSnapshot: the claim-time seam — goal+content (and the work item's own project, so the search is scoped
 * to exactly that project) in, the top-K hits (identity + bounded excerpt) out. Failures reject; materialize
 * degrades them to a noticed empty list.
 */
export function recallSnapshot(hub: Pick<StepHub, 'doRaw'>): (query: string, project: string, topK: number) => Promise<RecalledMemory[]> {
  return async (query, project, topK) => {
    const hits = await memSearch(hub, query, project, topK, snapshotExcerptRunes);
    return hits.map((h) => ({ id: h.id ?? '', type: h.type ?? '', title: h.title ?? '', excerpt: h.content_excerpt ?? '' }));
  };
}

/**
 * Go memSearch: one bounded memory search against AIHub, the excerpted hits decoded. project, when non-empty,
 * scopes the search to that project. Ranked any-term mode: the claim query is a whole goal, which the default
 * every-token-must-match search would rarely answer.
 */
export async function memSearch(hub: Pick<StepHub, 'doRaw'>, query: string, project: string, topK: number, excerptRunes: number): Promise<MemSearchHit[]> {
  const v = new GoValues().set('q', query).set('match', 'any');
  if (project !== '') v.set('project', project);
  if (topK > 0) v.set('limit', String(topK));
  v.set('excerpt', String(excerptRunes));
  const raw = await hub.doRaw('GET', '/api/v1/memories/search?' + v.encode());
  if (raw === null) return [];
  return (decode(SearchAnswer, gotext.decodeGoString(raw))?.items ?? []).map((h) => h ?? {});
}
