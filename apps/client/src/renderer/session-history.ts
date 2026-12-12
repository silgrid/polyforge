import type { History } from '../shared/contract.ts';

/**
 * A history read again (its tail) while the page also shows earlier pages: the shown rows before the tail's first row,
 * then the tail, under the shown cursor to earlier pages (`before`, `hasMore`). A tail that holds the whole session, or
 * one that neither starts inside the shown rows nor shares their cursor, replaces them and is returned as it is.
 */
export function keepLoadedHistory(previous: History, tail: History): History {
  if (!tail.hasMore) return tail;
  const firstId = tail.entryIds[0];
  const overlap = firstId === undefined ? -1 : previous.entryIds.indexOf(firstId);
  if (tail.before !== previous.before && overlap < 0) return tail;
  const prefix = previous.entryIds.slice(0, Math.max(0, overlap));
  const keep = new Set(prefix);
  return {
    ...previous,
    entryIds: [...prefix, ...tail.entryIds],
    messages: [...previous.messages.filter(item => item.entryId && keep.has(item.entryId)), ...tail.messages],
    tools: [...previous.tools.filter(item => keep.has(item.entryId)), ...tail.tools],
    notices: [...(previous.notices ?? []).filter(item => keep.has(item.entryId)), ...tail.notices ?? []],
  };
}

/** The history before row `entryId` (「从此处编辑」 shows the session as it continues). */
export function historyBefore(history: History, entryId: string): History {
  const at = history.entryIds.indexOf(entryId);
  if (at < 0) return history;
  const kept = new Set(history.entryIds.slice(0, at));
  return {
    ...history,
    entryIds: history.entryIds.slice(0, at),
    messages: history.messages.filter(item => item.entryId !== undefined && kept.has(item.entryId)),
    tools: history.tools.filter(item => kept.has(item.entryId)),
    notices: history.notices?.filter(item => kept.has(item.entryId)),
  };
}

