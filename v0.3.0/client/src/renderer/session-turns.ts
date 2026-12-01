/**
 * A transcript's turns, as pi-web lays them out (ChatWindow, message-display.ts): each user message anchors a turn,
 * and a finished turn folds its process — the replies and tool calls before its final answer — under one line.
 *
 * The workstation's history keeps a reply's text and each tool call as rows of their own, so the final answer is the
 * turn's last reply with no tool row after it (pi-web's splitFinalAssistantBlocks over our rows). A notice — background
 * work that ended and woke the agent — anchors a turn as a prompt does (pi-web isMessageGroupAnchor).
 */
export type TurnRow = {
  /** A message's role, or a notice row; a tool row has none. */
  role?: 'user' | 'assistant' | 'notice';
  tool?: boolean;
  /** A sub-agent still running that the live turn reports on: it stays outside the fold until it ends. */
  active?: boolean;
  timestamp?: number;
};

export type TurnLayout<T> =
  | { kind: 'flat'; rows: T[] }
  | {
    kind: 'turn';
    anchor?: T;
    process: T[];
    outside: T[];
    final?: T;
    /** Replies and tool calls folded in `process`. */
    messages: number;
    tools: number;
    durationMs?: number;
    /** The turn ended with an answer: its process starts folded. */
    answered: boolean;
  };

/**
 * `running`: the last turn is still in progress (it stays flat). `interrupted`: the last turn was stopped or failed in
 * this connection; its process stays open, as pi-web keeps it open over an error.
 */
export function layoutTurns<T extends TurnRow>(rows: readonly T[], { running, interrupted }: { running: boolean; interrupted: boolean }): TurnLayout<T>[] {
  const segments: T[][] = [];
  for (const row of rows) {
    if (row.role === 'user' || row.role === 'notice' || !segments.length) segments.push([row]);
    else segments.at(-1)!.push(row);
  }
  return segments.map((segment, index): TurnLayout<T> => {
    const last = index === segments.length - 1;
    if (last && running) return { kind: 'flat', rows: segment };
    // A page that starts inside a turn has no anchor; its rows still form a turn, without a duration.
    const anchor = segment[0].role === 'user' || segment[0].role === 'notice' ? segment[0] : undefined;
    const body = anchor ? segment.slice(1) : segment;
    const lastTool = body.findLastIndex(row => row.tool);
    const lastReply = body.findLastIndex(row => !row.tool && row.role === 'assistant');
    if (lastReply < 0) return { kind: 'flat', rows: segment };
    const final = lastReply > lastTool ? body[lastReply] : undefined;
    const before = final ? body.slice(0, lastReply) : body;
    const outside = before.filter(row => row.tool && row.active);
    const process = before.filter(row => !(row.tool && row.active));
    if (!process.length) return { kind: 'flat', rows: segment };
    const durationMs = anchor?.timestamp !== undefined && final?.timestamp !== undefined && final.timestamp >= anchor.timestamp
      ? final.timestamp - anchor.timestamp : undefined;
    return {
      kind: 'turn', anchor, process, outside, final, durationMs,
      messages: process.filter(row => !row.tool && row.role === 'assistant').length,
      tools: process.filter(row => row.tool).length,
      answered: Boolean(final) && !(last && interrupted),
    };
  });
}

/** A turn's length in whole seconds: 14 秒, then 3 分 5 秒, then 1 小时 2 分 5 秒 (pi-web formatTurnDuration). */
export function formatTurnDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return `${minutes} 分 ${seconds} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分 ${seconds} 秒`;
}

/** The fold's line: 「N 条消息 · M 次工具调用 · 耗时 X」, leaving out the parts that are zero or unknown. */
export function processLabel({ messages, tools, durationMs }: { messages: number; tools: number; durationMs?: number }): string {
  return [
    messages ? `${messages} 条消息` : '',
    tools ? `${tools} 次工具调用` : '',
    durationMs !== undefined ? `耗时 ${formatTurnDuration(durationMs)}` : '',
  ].filter(Boolean).join(' · ');
}
