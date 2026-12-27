import type { ModelRef } from '@polyforge/contract';
import { formatDuration } from '../kit/format.ts';
/**
 * A transcript's turns, as pi-web lays them out (ChatWindow, message-display.ts): each user message anchors a turn,
 * and a finished turn folds its process — the replies and tool calls before its final answer — under one line.
 *
 * The final answer is the turn's last reply with text (pi-web findFinalAssistantIndex). Thinking alone after it folds
 * with the process, and so does the answer's own thinking, so a folded turn shows its answer's text alone. A turn that
 * stopped on a call still folds under that reply; the rows after it show after it, as pi-web renders a group's messages
 * past its final one.
 *
 * Only a user message anchors a turn. A round the agent runs without one — woken by background work that ended (its
 * notice row), or any other round the runtime starts by itself — continues the turn before it: its notice stays in
 * place, its reply becomes the turn's answer, and the answer before it becomes part of the process (owner ruling D24;
 * pi-web isMessageGroupAnchor starts a turn there instead).
 *
 * A notice row (a run of them: one wake) or a compaction row starts a round of the turn. The rounds before the current
 * one fold under one line 「已唤醒 N 次 · …」, each still showing its last reply (it is often written to the owner, as
 * pi-web shows each wake's answer). The rounds woken since the last answer, running or ended without one, leave the turn
 * before them as it stood and fold under a line of their own after it: only their words and what failed show beside that
 * line. Once a wake answers, the turn folds as one, the last reply of each round shown before its answer.
 *
 * Each model call of a turn is a reply row of its own, so a turn reads as one reply under one head: the harness and
 * the model. A turn in progress (or with nothing folded) shows it right after the anchor; a folded turn shows it after
 * the fold line, right over its answer, where pi-web puts the model label of a reply (owner 2026-12-03). The replies
 * continue it; one whose model differs from the reply shown before it marks the switch.
 */

export type TurnRow = {
  /** A message's role, or a notice row; a tool row has none. */
  role?: 'user' | 'assistant' | 'notice';
  tool?: boolean;
  /** A reply that says nothing — its thinking alone: it folds with the process, is never the answer and counts as no message. */
  silent?: boolean;
  /** A reply whose thinking shows: as the answer, its thinking goes into the fold, which it makes even with no process. */
  thinking?: boolean;
  timestamp?: number;
  /** The model that wrote a reply, as recorded with it. */
  model?: ModelRef;
  /** A notice row that marks a compaction of the context rather than a wake. */
  compaction?: boolean;
  /** A notice row that says why the turn's model failed: the end of its round, neither a wake nor a round's start. */
  error?: boolean;
  /** A notice row that says which account the message after it goes to: it stands between two turns, part of neither. */
  account?: boolean;
  /** The reply being written, with no text yet: it heads its turn but has nothing to show beside a wake's line. */
  pending?: boolean;
  /** Work that failed: a wake's line does not hide it. */
  failed?: boolean;
};

/** The head of a turn with any reply or tool call; `model`: its first recorded model, else the runtime's while it runs. */
type TurnHead = { model?: ModelRef };

/**
 * `head`: the turn's one head — before the first row after the anchor in a flat turn, over the answer after the fold line
 * in a folded one. `switched` holds the replies that show their model, read in order.
 */
type Heading<T> = { head?: TurnHead; switched: ReadonlySet<T> };

/**
 * `final`: the turn's answer — its last reply with text, once the turn has ended (woken again, it stays until a wake
 * answers). Only the answer's
 * actions row holds 复制 and the time; the replies before it hold 复制 alone, under their text as well.
 */
type TurnLayout<T> = Heading<T> & { final?: T } & (
  | { kind: 'flat'; rows: T[] }
  | {
    kind: 'turn';
    anchor?: T;
    process: T[];
    /** With the process folded the final answer follows the head: whether it shows its model then. */
    finalSwitchedFolded: boolean;
    /** With the process folded, the replies shown (`shown`, `current`, `final`) that show their model. */
    switchedFolded: ReadonlySet<T>;
    /** The last reply of each round before the current one, in `process`: with the process folded they show after the head. */
    shown: T[];
    /** The last round of a turn no background work woke, after the fold: open whether the process is folded or not. */
    current: T[];
    /** The rounds woken since the last answer, folded after it once ended, and what of them shows with their line
     * folded: all of them when there is nothing to fold, and no line. `open`: the wake is still running, its rows
     * stay spread in order, no line over them. */
    wake?: { rows: T[]; shown: T[]; open: boolean };
    /** The rows after the answer of a turn that stopped on a call: shown after it, outside the fold. */
    after: T[];
    /** Rounds a wake started, and rounds a compaction started. */
    woken: number;
    compacted: number;
    /** Replies (other than `shown`) and tool calls folded in `process`. */
    messages: number;
    tools: number;
    durationMs?: number;
    /** The turn ended with an answer: its process starts folded. */
    answered: boolean;
    /** The process starts open: a turn of one round that ended without an answer, or was stopped. */
    open: boolean;
  });

export const isAnchor = (row: TurnRow) => row.role === 'user' || Boolean(row.account);

/**
 * The same model as a history row records it: the same id, and the same provider where both name one (a row may not).
 * Not harness-options' sameModel, which needs the providers equal.
 */
const sameRecordedModel = (a: ModelRef, b: ModelRef) => a.id === b.id && (!a.provider || !b.provider || a.provider === b.provider);

const isReply = (row: TurnRow) => !row.tool && !row.silent && row.role === 'assistant';
const working = (row: TurnRow) => Boolean(row.tool);

/**
 * Rows' answer, as pi-web findFinalAssistantIndex: their last reply. The rows after it show after it when a call or an
 * error is among them; thinking alone folds.
 */
function answerOf<T extends TurnRow>(rows: readonly T[]): { final?: T; after: T[] } {
  const at = rows.findLastIndex(isReply);
  if (at < 0) return { after: [] };
  const after = rows.slice(at + 1);
  return { final: rows[at], after: after.some(row => working(row) || row.error) ? after : [] };
}

/** The replies of `visible`, in order, whose model differs from the one shown before them (the head's first). */
function switchedAmong<T extends TurnRow>(visible: readonly T[], headModel?: ModelRef): Set<T> {
  const switched = new Set<T>();
  let shown = headModel;
  for (const row of visible) {
    if (!isReply(row) || !row.model) continue;
    if (shown && !sameRecordedModel(shown, row.model)) switched.add(row);
    shown = row.model;
  }
  return switched;
}

const opensRound = (row: TurnRow) => row.role === 'notice' && !row.error;
const isWake = (row: TurnRow) => opensRound(row) && !row.compaction;

/** A turn's body in rounds: a notice row (or a run of them) starts one, as a compaction row does. */
function splitRounds<T extends TurnRow>(body: readonly T[]): T[][] {
  const rounds: T[][] = [[]];
  body.forEach((row, index) => {
    if (opensRound(row) && index > 0 && !opensRound(body[index - 1])) rounds.push([]);
    rounds.at(-1)!.push(row);
  });
  return rounds;
}

/** A round's last reply with no tool call after it. */
function roundAnswer<T extends TurnRow>(round: readonly T[]): T | undefined {
  const lastReply = round.findLastIndex(isReply);
  return lastReply > round.findLastIndex(working) ? round[lastReply] : undefined;
}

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
 * runs with, which heads the turn in progress until a reply records its own. `inWake`: the rows begin inside a wake whose
 * notice they do not hold.
 */
export function layoutTurns<T extends TurnRow>(rows: readonly T[], { running, interrupted, runtimeModel, inWake }: {
  running: boolean; interrupted: boolean; runtimeModel?: ModelRef; inWake?: boolean;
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
    const rounds = splitRounds(body);
    // A page may begin at a wake's notice, or inside the wake.
    const wakesAt = rounds.flatMap((round, at) => (at > 0 || !anchor) && (round.some(isWake) || (inWake && !index && !at)) ? [at] : []);
    const said = (at: number, end?: number) => Boolean(roundAnswer(rounds.slice(at, end).flat()));
    if (wakesAt.length && ((last && running) || !said(wakesAt.at(-1)!))) {
      const since = wakesAt[wakesAt.findLastIndex((at, n) => n < wakesAt.length - 1 && said(at, wakesAt[n + 1])) + 1]!;
      return wakeLayout(rounds, since, { anchor, head, running: last && running });
    }
    if (rounds.length > 1) return roundsLayout(rounds, { anchor, segment, head, last, running, interrupted });
    if (last && running) return { kind: 'flat', rows: segment, ...head };
    const { final, after } = answerOf(body);
    if (!final) return { kind: 'flat', rows: segment, ...head };
    const process = body.filter(row => row !== final && !after.includes(row));
    if (!process.length && !final.thinking) return { kind: 'flat', rows: segment, final, ...head };
    const durationMs = anchor?.timestamp !== undefined && final.timestamp !== undefined && final.timestamp >= anchor.timestamp
      ? final.timestamp - anchor.timestamp : undefined;
    const switchedFolded = switchedAmong([final], head.head?.model);
    const answered = !(last && interrupted);
    return {
      kind: 'turn', anchor, process, final, durationMs, ...head,
      finalSwitchedFolded: switchedFolded.has(final), switchedFolded, shown: [], current: [], after, woken: 0, compacted: 0,
      messages: process.filter(isReply).length,
      tools: process.filter(row => row.tool).length,
      answered, open: !answered,
    };
  });
}

const roundsStarted = (rounds: readonly TurnRow[][], by: (row: TurnRow) => boolean) => rounds.slice(1).filter(round => round.some(by)).length;

/**
 * A turn whose wakes since round `since` have not answered: the turn before them as it had ended — with no reply in it,
 * folded but for its error, as nothing else of it waits to be read — and those wakes after it. A compaction inside a wake is part of it.
 */
function wakeLayout<T extends TurnRow>(rounds: T[][], since: number, { anchor, head, running }: { anchor?: T; head: Heading<T>; running: boolean }): TurnLayout<T> {
  const earlier = rounds.slice(0, since).flat();
  const [before] = layoutTurns(anchor ? [anchor, ...earlier] : earlier, { running: false, interrupted: false });
  const rows = rounds.slice(since).flat();
  const shown = rows.filter(row => row.failed || (isReply(row) && !row.pending));
  const { final } = before ?? {};
  const base = before?.kind === 'turn' && final ? before : {
    process: final ? [] : earlier.filter(row => !row.error), final, after: final ? earlier.slice(earlier.indexOf(final) + 1) : [], shown: [], durationMs: undefined,
    woken: final ? 0 : roundsStarted(rounds, isWake), compacted: final ? 0 : roundsStarted(rounds, row => Boolean(row.compaction)),
    messages: 0, tools: final ? 0 : earlier.filter(row => row.tool).length, answered: Boolean(final), open: false,
  };
  const switchedFolded = switchedAmong([...base.shown, ...(final ? [final] : []), ...shown], head.head?.model);
  return { ...base, kind: 'turn', anchor, ...head, current: final ? [] : earlier.filter(row => row.error), wake: { rows, shown, open: running }, switchedFolded,
    finalSwitchedFolded: Boolean(final && switchedFolded.has(final)) };
}

/**
 * A turn of several rounds. Running, stopped before an answer, or ended with no reply in its last round: the
 * rounds before the last one fold, the last one stays open after the fold — the same live and read back. Ended with an
 * answer: everything but the answer, and the calls after it, folds. Either way, folded, each earlier round's last reply
 * and error show after the head; the fold starts folded. The answer comes from the last round alone, as pi-web starts a group at
 * each wake. Wakes that have not answered lay out apart (wakeLayout).
 */
function roundsLayout<T extends TurnRow>(rounds: T[][], { anchor, segment, head, last, running, interrupted }: {
  anchor?: T; segment: T[]; head: Heading<T>; last: boolean; running: boolean; interrupted: boolean;
}): TurnLayout<T> {
  const live = last && running;
  const earlier = rounds.slice(0, -1);
  const body = rounds.flat();
  // Stopped, the last round stays open as it ran instead.
  const closing: { final?: T; after: T[] } = live || (last && interrupted) ? { after: [] } : answerOf(rounds.at(-1)!);
  const final = closing.final ?? (live ? undefined : roundAnswer(body));
  // An answer of an earlier round, or of one that failed: the errors since follow it.
  const after = closing.final ? closing.after : final ? body.slice(body.indexOf(final)).filter(row => row.error) : [];
  const opened = live || !final;
  const process = opened ? earlier.flat() : body.filter(row => row !== final && !after.includes(row));
  const shown = earlier.flatMap(round => {
    const answer = roundAnswer(round);
    return round.filter(row => row !== final && !after.includes(row) && (row === answer || row.error));
  });
  const current = opened ? rounds.at(-1)! : [];
  if (!process.length && !final?.thinking) return { kind: 'flat', rows: segment, ...(final ? { final } : {}), ...head };
  const durationMs = anchor?.timestamp !== undefined && final?.timestamp !== undefined && final.timestamp >= anchor.timestamp
    ? final.timestamp - anchor.timestamp : undefined;
  const switchedFolded = switchedAmong([...shown, ...current, ...(final ? [final] : [])], head.head?.model);
  const answered = Boolean(final) && !(last && interrupted);
  return {
    kind: 'turn', anchor, process, final, durationMs, ...head,
    finalSwitchedFolded: Boolean(final && switchedFolded.has(final)), switchedFolded, shown, current, after,
    woken: roundsStarted(rounds, isWake), compacted: roundsStarted(rounds, row => Boolean(row.compaction)),
    messages: process.filter(row => isReply(row) && !shown.includes(row)).length,
    tools: process.filter(row => row.tool).length,
    answered, open: false,
  };
}

/**
 * The fold's line: 「已唤醒 W 次 · 上下文压缩 C 次 · N 条消息 · M 次工具调用 · 耗时 X」, leaving out the parts that are zero
 * or unknown; 「思考过程」 when nothing is left (a fold of the answer's thinking alone).
 */
export function processLabel({ messages, tools, durationMs, woken = 0, compacted = 0 }: {
  messages: number; tools: number; durationMs?: number; woken?: number; compacted?: number;
}): string {
  return [
    woken ? `已唤醒 ${woken} 次` : '',
    compacted ? `上下文压缩 ${compacted} 次` : '',
    messages ? `${messages} 条消息` : '',
    tools ? `${tools} 次工具调用` : '',
    durationMs !== undefined ? `耗时 ${formatDuration(durationMs)}` : '',
  ].filter(Boolean).join(' · ') || '思考过程';
}

/** What woke a turn, as its notice names it: the work where its name is known, what it was (「子 Agent 」, 「后台任务」), how it ended. */
export type WakeCause = { title?: string; kind?: string; state?: string };

/**
 * The wakes' line 「开发版频道 · 子 Agent 已完成 · 合入检查 已启动 · 3 次工具调用」 in its three parts: the name, cut short
 * first, how the work ended, never cut, and the rest. `started`: background work these rounds started that has not
 * ended, which the line never calls done.
 */
export function wakeLabel({ causes, started, tools }: { causes: readonly WakeCause[]; started: readonly string[]; tools: number }): { title: string; state: string; rest: string } {
  const last = causes.at(-1), several = causes.length > 1;
  // Several say how many ended how; each one's exit code is on its own card.
  const states = causes.flatMap(cause => cause.state?.replace(/（.*$/u, '') ?? []);
  const tally = [...new Set(states)].map(state => ({ state, count: states.filter(other => other === state).length }));
  const ended = !several ? `${last?.kind ?? ''}${last?.state ?? ''}`
    : `等 ${causes.length} 项${tally.map(({ state, count }, at) => `${at ? '、' : ' · '}${count === causes.length ? '' : `${count} 项`}${state}`).join('')}`;
  const title = last?.title ?? (several ? last?.kind?.trim() ?? '' : '');
  const more = [started.length > 1 ? `${started.length} 个后台任务已启动` : started.length ? `${started[0]} 已启动` : '',
    tools ? `${tools} 次工具调用` : ''].filter(Boolean).join(' · ');
  if (!title && !ended && !more) return { title: '处理过程', state: '', rest: '' };
  return { title, state: ended && title ? `${several ? ' ' : ' · '}${ended}` : ended, rest: more && (title || ended) ? ` · ${more}` : more };
}
