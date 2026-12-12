import type { History } from '../../../../packages/contract/src/index.ts';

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
  const kept = keepRows(previous, Math.max(0, overlap));
  return {
    ...previous,
    entryIds: [...kept.entryIds, ...tail.entryIds],
    messages: [...kept.messages, ...tail.messages],
    tools: [...kept.tools, ...tail.tools],
    notices: [...kept.notices ?? [], ...tail.notices ?? []],
  };
}

/** The history before row `entryId` (「从此处编辑」 shows the session as it continues). */
export function historyBefore(history: History, entryId: string): History {
  const at = history.entryIds.indexOf(entryId);
  return at < 0 ? history : { ...history, ...keepRows(history, at) };
}

/** The first `count` rows of `history`, each message, call and notice as its own object; a message without a row goes. */
function keepRows(history: History, count: number): Pick<History, 'entryIds' | 'messages' | 'tools' | 'notices'> {
  const entryIds = history.entryIds.slice(0, count);
  const kept = new Set(entryIds);
  return {
    entryIds,
    messages: history.messages.filter(item => item.entryId !== undefined && kept.has(item.entryId)),
    tools: history.tools.filter(item => kept.has(item.entryId)),
    notices: history.notices?.filter(item => kept.has(item.entryId)),
  };
}
