import type { Message } from '@polyforge/contract';

/** How a row names itself in the thread (`data-message-key`). */
export const messageKey = (message: Message, index: number) => message.entryId !== undefined ? `entry-${message.entryId}` : `index-${index}`;

// Reading positions survive the remount that a tab switch causes.
export type ReadingPosition = { follow: boolean; top: number; anchor?: { key: string; offset: number } };
export const readingPositions = new Map<string, ReadingPosition>();

export function readPosition(el: HTMLElement, follow: boolean): ReadingPosition {
  if (follow) return { follow, top: el.scrollTop };
  const top = el.getBoundingClientRect().top;
  const items = el.querySelectorAll<HTMLElement>('[data-message-key^="entry-"]');
  // Only messages with a history entry: another is keyed by its index, which a return to the session does not find.
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (items[middle].getBoundingClientRect().bottom <= top) low = middle + 1;
    else high = middle;
  }
  const item = items[low];
  return { follow, top: el.scrollTop, anchor: item ? { key: item.dataset.messageKey!, offset: item.getBoundingClientRect().top - top } : undefined };
}
