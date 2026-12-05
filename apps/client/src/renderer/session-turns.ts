/**
 * A transcript's turns, as pi-web lays them out (ChatWindow, message-display.ts): each user message anchors a turn,
 * and a finished turn folds its process — the replies and tool calls before its final answer — under one line.
 *
 * The workstation's history keeps a reply's text and each tool call as rows of their own, so the final answer is the
 * turn's last reply with no tool row after it (pi-web's splitFinalAssistantBlocks over our rows).
 *
 * Only a user message anchors a turn. A round the agent runs without one — woken by background work that ended (its
 * notice row), or any other round the runtime starts by itself — continues the turn before it: its notice stays in
 * place, its reply becomes the turn's answer, and the answer before it becomes part of the process (owner ruling D24;
 * pi-web isMessageGroupAnchor starts a turn there instead).
 *
 * Each model call of a turn is a reply row of its own, so a turn reads as one reply under one head: the harness and
 * the model. A turn in progress (or with nothing folded) shows it right after the anchor; a folded turn shows it after
 * the fold line, right over its answer, where pi-web puts the model label of a reply (owner 2026-12-03). The replies
 * continue it; one whose model differs from the reply shown before it marks the switch.
 */
import type { ModelRef } from '../shared/harness-options.ts';

export type TurnRow = {
  /** A message's role, or a notice row; a tool row has none. */
  role?: 'user' | 'assistant' | 'notice';
  tool?: boolean;
  /** A sub-agent still running that the live turn reports on: it stays outside the fold until it ends. */
  active?: boolean;
  timestamp?: number;
  /** The model that wrote a reply, as recorded with it. */
  model?: ModelRef;
};

/** The head of a turn with any reply or tool call; `model`: its first recorded model, else the runtime's while it runs. */
type TurnHead = { model?: ModelRef };

/**
 * `head`: the turn's one head — before the first row after the anchor in a flat turn, over the answer after the fold line
 * in a folded one. `switched` holds the replies that show their model, read in order.
 */
type Heading<T> = { head?: TurnHead; switched: ReadonlySet<T> };

/**
 * `final`: the turn's answer — its last reply with no tool call after it, once the turn is no longer in progress. Only
 * the answer keeps its actions row (复制 and the time) under it; the replies before it float 复制 instead.
 */
type TurnLayout<T> = Heading<T> & { final?: T } & (
  | { kind: 'flat'; rows: T[] }
  | {
    kind: 'turn';
    anchor?: T;
    process: T[];
    outside: T[];
    /** With the process folded the final answer follows the head: whether it shows its model then. */
    finalSwitchedFolded: boolean;
    /** Replies and tool calls folded in `process`. */
    messages: number;
    tools: number;
    durationMs?: number;
    /** The turn ended with an answer: its process starts folded. */
    answered: boolean;
  });

export const isAnchor = (row: TurnRow) => row.role === 'user';

/**
 * The same model as a history row records it: the same id, and the same provider where both name one (a row may not).
 * Not harness-options' sameModel, which needs the providers equal.
 */
const sameRecordedModel = (a: ModelRef, b: ModelRef) => a.id === b.id && (!a.provider || !b.provider || a.provider === b.provider);

const isReply = (row: TurnRow) => !row.tool && row.role === 'assistant';

function heading<T extends TurnRow>(body: readonly T[], runtimeModel?: ModelRef): Heading<T> {
  const switched = new Set<T>();
  if (!body.some(row => row.tool || isReply(row))) return { switched };
  const recorded = body.find(row => isReply(row) && row.model)?.model;
  let shown = recorded;
  for (const row of body) {
    if (!isReply(row) || !row.model) continue;
    if (shown && !sameRecordedModel(shown, row.model)) switched.add(row);
    shown = row.model;
  }
  return { head: { model: recorded ?? runtimeModel }, switched };
}

/**
 * `running`: the last turn is still in progress (it stays flat). `interrupted`: the last turn was stopped or failed in
 * this connection; its process stays open, as pi-web keeps it open over an error. `runtimeModel`: the model the runtime
 * runs with, which heads the turn in progress until a reply records its own.
 */
export function layoutTurns<T extends TurnRow>(rows: readonly T[], { running, interrupted, runtimeModel }: {
  running: boolean; interrupted: boolean; runtimeModel?: ModelRef;
}): TurnLayout<T>[] {
  const segments: T[][] = [];
  for (const row of rows) {
    if (isAnchor(row) || !segments.length) segments.push([row]);
    else segments.at(-1)!.push(row);
  }
  return segments.map((segment, index): TurnLayout<T> => {
    const last = index === segments.length - 1;
    // A page that starts inside a turn has no anchor; its rows still form a turn, without a duration.
    const anchor = isAnchor(segment[0]) ? segment[0] : undefined;
    const body = anchor ? segment.slice(1) : segment;
    const head = heading(body, last && running ? runtimeModel : undefined);
    if (last && running) return { kind: 'flat', rows: segment, ...head };
    const lastTool = body.findLastIndex(row => row.tool);
    const lastReply = body.findLastIndex(isReply);
    if (lastReply < 0) return { kind: 'flat', rows: segment, ...head };
    const final = lastReply > lastTool ? body[lastReply] : undefined;
    const flat = { kind: 'flat' as const, rows: segment, final, ...head };
    const before = final ? body.slice(0, lastReply) : body;
    const outside = before.filter(row => row.tool && row.active);
    const process = before.filter(row => !(row.tool && row.active));
    if (!process.length) return flat;
    const durationMs = anchor?.timestamp !== undefined && final?.timestamp !== undefined && final.timestamp >= anchor.timestamp
      ? final.timestamp - anchor.timestamp : undefined;
    const headModel = head.head?.model;
    return {
      kind: 'turn', anchor, process, outside, final, durationMs, ...head,
      finalSwitchedFolded: Boolean(final?.model && headModel && !sameRecordedModel(headModel, final.model)),
      messages: process.filter(isReply).length,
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
