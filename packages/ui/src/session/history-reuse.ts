import type { History } from '@polyforge/contract';

/**
 * The rows render by identity (SessionMessage.tsx MessageRow, SessionTools.tsx ToolCard): what `next` holds unchanged
 * stays `previous`'s own object, so a read at a turn's start or end renders only the rows it adds or changes, not the
 * whole tail.
 */
export function reuseHistory(previous: History, next: History): History {
  if (previous === next) return next;
  return {
    ...next,
    messages: reuse(previous.messages, next.messages, message => message.entryId),
    tools: reuse(previous.tools, next.tools, tool => `${tool.entryId}\n${tool.key}`),
    ...(next.notices ? { notices: reuse(previous.notices ?? [], next.notices, notice => notice.entryId) } : {}),
  };
}

function reuse<T extends object>(previous: readonly T[], next: T[], key: (item: T) => string | undefined): T[] {
  const held = new Map<string, { item: T; text: string }>();
  for (const item of previous) {
    const id = key(item);
    if (id !== undefined) held.set(id, { item, text: JSON.stringify(item) });
  }
  let same = previous.length === next.length;
  const result = next.map((item, index) => {
    const id = key(item);
    const old = id === undefined ? undefined : held.get(id);
    const kept = old && old.text === JSON.stringify(item) ? old.item : item;
    if (kept !== previous[index]) same = false;
    return kept;
  });
  return same ? previous as T[] : result;
}
