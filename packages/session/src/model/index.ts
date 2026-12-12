import { historyNotice, historyTool, message, type HistoryNotice, type HistoryTool, type Message } from '@polyforge/contract';

export type Row =
  | { kind: 'message'; message: Message & { entryId: string } }
  | { kind: 'notice'; notice: HistoryNotice }
  | { kind: 'tool'; tool: HistoryTool };

export type RecordPage = { rows: Row[]; hasMore: boolean; before?: string };

// A tool has two cursors, but just one visible call. Keep pagination on raw entries.
export function recordPage(page: { messages: unknown[]; entryIds: string[]; hasMore: boolean; oldestEntryId?: string }): RecordPage {
  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const [i, entryId] of page.entryIds.entries()) {
    const value = page.messages[i];
    const tool = historyTool(value, entryId);
    if (tool) {
      if (!seen.has(tool.key)) rows.push({ kind: 'tool', tool });
      seen.add(tool.key);
      continue;
    }
    const notice = historyNotice(value, entryId);
    if (notice) rows.push({ kind: 'notice', notice });
    else {
      const row = message(value);
      if (row) rows.push({ kind: 'message', message: { ...row, entryId } });
    }
  }
  return { rows, hasMore: page.hasMore, before: page.oldestEntryId };
}
