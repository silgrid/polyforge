import type { History, HistoryTool, Message } from '@polyforge/contract';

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
    ...(tail.turns && { turns: tail.turns }),
  };
}

/**
 * The page of rows before `before`, joined to the shown rows: whole while they still start at that cursor, else up to
 * their first row, which they reach back to after a longer read of the latest ones. Undefined when the two do not meet.
 */
export function joinEarlier(page: History, shown: History, before: string): History | undefined {
  const overlap = page.entryIds.indexOf(shown.entryIds[0] ?? '');
  if (overlap < 0 && shown.before !== before) return;
  const earlier = overlap < 0 ? page : keepRows(page, overlap);
  return {
    ...page,
    entryIds: [...earlier.entryIds, ...shown.entryIds],
    messages: [...earlier.messages, ...shown.messages],
    tools: [...earlier.tools, ...shown.tools],
    notices: [...earlier.notices ?? [], ...shown.notices ?? []],
    ...(shown.turns && { turns: shown.turns }),
  };
}

/** A row the page saw live since its last read, in order: the history will hold it as a message or a call. */
export type HeardRow = { message: Message & { entryId: string } } | { tool: Omit<HistoryTool, 'entryId'> };

/**
 * A history read again while the page shows a turn that background work woke: a wake longer than the tail would push its
 * own notice and the answer before it off the page. The shown rows from that answer's round on stay (all of them with
 * `all`: the page has read earlier ones), then the rows heard live before the tail's first, then the tail. A tail that
 * holds all of it, or meets neither a shown nor a heard row (a session rewritten meanwhile), is returned as it is.
 */
export function keepWake(previous: History, heard: readonly HeardRow[], tail: History, all: boolean): History {
  const start = wakeStart(previous);
  if (start === undefined || !tail.hasMore) return tail;
  const from = all ? 0 : start;
  const overlap = previous.entryIds.indexOf(tail.entryIds[0] ?? '');
  if (overlap >= 0 && overlap <= from) return tail;
  const held = new Set([...tail.entryIds, ...tail.tools.map(tool => tool.key)]);
  const between = overlap >= 0 ? 0 : heard.findIndex(row => held.has('tool' in row ? row.tool.key : row.message.entryId));
  if (between < 0) return tail;
  const kept = keepRows(previous, overlap < 0 ? previous.entryIds.length : overlap, from);
  const gap = heard.slice(0, between);
  // A call's own row is not known to the page: its key stands for it.
  const tools = gap.flatMap(row => 'tool' in row ? [{ ...row.tool, entryId: `heard-${row.tool.key}` }] : []);
  return {
    entryIds: [...kept.entryIds, ...gap.map(row => 'tool' in row ? `heard-${row.tool.key}` : row.message.entryId), ...tail.entryIds],
    messages: [...kept.messages, ...gap.flatMap(row => 'message' in row ? [row.message] : []), ...tail.messages],
    tools: [...kept.tools, ...tools, ...tail.tools],
    notices: [...kept.notices ?? [], ...tail.notices ?? []],
    hasMore: from > 0 || previous.hasMore, before: from > 0 ? previous.entryIds[from] : previous.before,
    ...(from === 0 && previous.wake && { wake: previous.wake }),
    ...(tail.turns && { turns: tail.turns }),
  };
}

type Heard = string | (Message & { entryId: string });

/** The rows that came live since the history was last read, a call by its key, for keepWake to join to it. */
export class HeardRows {
  private rows: Heard[] = [];
  private losses = 0;
  /** The losses up to the last read that succeeded: a later one leaves a gap before the rows. */
  private covered = 0;

  add(row: Heard) {
    if (!this.rows.includes(row)) this.rows.push(row);
  }

  /** Rows may have gone by unheard. */
  lose() {
    this.rows = [];
    this.losses++;
  }

  /** The rows that follow the last read with none missing between. */
  get following(): readonly Heard[] {
    return this.losses === this.covered ? this.rows : [];
  }

  /** A read starts; the returned function takes the history it made, once it succeeded. */
  read(): (loaded: History) => void {
    const before = new Set(this.rows), { losses } = this;
    return loaded => {
      this.covered = losses;
      const held = new Set([...loaded.entryIds, ...loaded.tools.map(tool => tool.key)]);
      this.rows = this.rows.filter(row => !before.has(row) && !held.has(typeof row === 'string' ? row : row.entryId));
    };
  }
}

/** Where the round opens whose answer the last wakes came after; undefined when no wake followed the last user message. */
function wakeStart({ entryIds, messages, tools, notices = [] }: History): number | undefined {
  const rows = new Map<string, 'user' | 'reply' | 'call' | 'wake'>();
  for (const message of messages) {
    if (message.entryId && (message.role === 'user' || message.text.trim())) rows.set(message.entryId, message.role === 'user' ? 'user' : 'reply');
  }
  for (const tool of tools) rows.set(tool.entryId, 'call');
  for (const notice of notices) if (!['compaction', 'error', 'account'].includes(notice.source)) rows.set(notice.entryId, 'wake');
  const user = entryIds.findLastIndex(id => rows.get(id) === 'user');
  let opener = Math.max(0, user), start: number | undefined, last: string | undefined;
  for (let at = user + 1; at < entryIds.length; at++) {
    const row = rows.get(entryIds[at]!);
    if (!row) continue;
    if (row === 'wake' && last !== 'wake') {
      if (start === undefined || last === 'reply') start = opener;
      opener = at;
    }
    last = row;
  }
  return start;
}

/** The history before row `entryId` (「从此处编辑」 shows the session as it continues); a message the host has not listed yet cuts no turn. */
export function historyBefore(history: History, entryId: string): History {
  const at = history.entryIds.indexOf(entryId);
  if (at < 0) return history;
  const turn = history.turns?.findIndex(item => item.entryId === entryId) ?? -1;
  return { ...history, ...keepRows(history, at), ...(turn >= 0 && { turns: history.turns!.slice(0, turn) }) };
}

/**
 * What a return to the session draws of `history`, from a question on: its last 100 rows, or more when the reader is
 * further up. `reading` is the first message under the thread's top; the calls that end the turn before may stand over
 * it, so the rows start at the turn of the row before. Earlier ones are read again when asked for.
 */
export function recentHistory(history: History, reading?: string): History {
  const at = reading === undefined ? -1 : history.entryIds.indexOf(reading);
  const turns = new Set(history.messages.flatMap(message => message.role === 'user' ? message.entryId ?? [] : []));
  const latest = Math.max(0, history.entryIds.length - 100);
  const from = history.entryIds.findLastIndex((id, index) => index <= (at < 0 ? latest : Math.min(Math.max(0, at - 1), latest)) && turns.has(id));
  if (from <= 0) return history;
  return { ...history, ...keepRows(history, history.entryIds.length, from), hasMore: true, before: history.entryIds[from], wake: undefined };
}

/** Rows `from` to `end` of `history`, each message, call and notice as its own object; a message without a row goes. */
function keepRows(history: History, end: number, from = 0): Pick<History, 'entryIds' | 'messages' | 'tools' | 'notices'> {
  const entryIds = history.entryIds.slice(from, end);
  const kept = new Set(entryIds);
  return {
    entryIds,
    messages: history.messages.filter(item => item.entryId !== undefined && kept.has(item.entryId)),
    tools: history.tools.filter(item => kept.has(item.entryId)),
    notices: history.notices?.filter(item => kept.has(item.entryId)),
  };
}
