import type { ModelRef } from '@polyforge/contract';
import { formatDuration } from '../kit/format.ts';
/**
 * long-ok: how the rounds of a turn are laid out.
 * Each user message anchors a turn; a finished turn folds its process under one line, its answer the last reply with
 * text. Thinking alone after the answer folds with the process, and so does the answer's own thinking. A turn that
 * stopped on a call still folds under that reply; the rows after it show after it.
 * A round the agent runs without a user message (background work that ended woke it, or the runtime started it)
 * continues the turn before it: its reply becomes the turn's answer, and the answer before it part of the process.
 * A notice row (a run of them: one wake) or a compaction row starts a round. A folded round still shows its last reply:
 * it is often written to the owner. The rounds woken since the last answer leave the turn before them as it stood and
 * fold under a line of their own; once a wake answers, the turn folds as one.
 */

export type TurnRow = {
  /** A tool row has none. */
  role?: 'user' | 'assistant' | 'notice';
  tool?: boolean;
  /** Thinking alone: it folds with the process, is never the answer and counts as no message. */
  silent?: boolean;
  /** As the answer, its thinking goes into the fold, which it makes even with no process. */
  thinking?: boolean;
  timestamp?: number;
  model?: ModelRef;
  compaction?: boolean;
  /** A notice row that says why the turn's model failed: the end of its round, neither a wake nor a round's start. */
  error?: boolean;
  /** It says which account the message after it goes to: it stands between two turns, part of neither. */
  account?: boolean;
  /** The reply being written, with no text yet: it heads its turn but has nothing to show beside a wake's line. */
  pending?: boolean;
  /** A wake's line does not hide it. */
  failed?: boolean;
};

/** `model`: the turn's first recorded model, else the runtime's while it runs. */
type TurnHead = { model?: ModelRef };

/**
 * `head` stands before the first row after the anchor in a flat turn, over the answer after the fold line in a folded
 * one. `switched` holds the replies that show their model, read in order.
 */
type Heading<T> = { head?: TurnHead; switched: ReadonlySet<T> };

/**
 * `final`: the turn's answer, once the turn has ended (woken again, it stays until a wake answers). Only the answer's
 * actions row holds the time.
 */
type TurnLayout<T> = Heading<T> & { final?: T } & (
  | { kind: 'flat'; rows: T[] }
  | {
    kind: 'turn';
    anchor?: T;
    process: T[];
    /** Whether the final answer shows its model with the process folded: it follows the head then. */
    finalSwitchedFolded: boolean;
    /** With the process folded, the replies shown (`shown`, `current`, `final`) that show their model. */
    switchedFolded: ReadonlySet<T>;
    /**
     * The last reply of each round before the current one, also in `process`: with the process folded they show after
     * the head.
     */
    shown: T[];
    /** The last round of a turn no background work woke: open whether the process is folded or not. */
    current: T[];
    /**
     * The rounds woken since the last answer. `shown`: what of them shows with their line folded, all of them when
     * there is nothing to fold. `open`: the wake is still running, its rows stay spread, no line over them.
     */
    wake?: { rows: T[]; shown: T[]; open: boolean };
    /** The rows after the answer of a turn that stopped on a call, outside the fold. */
    after: T[];
    woken: number;
    compacted: number;
    /** Folded in `process`, without `shown`. */
    messages: number;
    tools: number;
    durationMs?: number;
    answered: boolean;
    /** A turn of one round that ended without an answer, or was stopped. */
    open: boolean;
  });

export const isAnchor = (row: TurnRow) => row.role === 'user' || Boolean(row.account);

/** A history row may not name the provider. Not harness-options' sameModel, which needs the providers equal. */
const sameRecordedModel = (a: ModelRef, b: ModelRef) => a.id === b.id && (!a.provider || !b.provider || a.provider === b.provider);

const isReply = (row: TurnRow) => !row.tool && !row.silent && row.role === 'assistant';
const working = (row: TurnRow) => Boolean(row.tool);

/** The rows after the last reply show after it when a call or an error is among them; thinking alone folds. */
function answerOf<T extends TurnRow>(rows: readonly T[]): { final?: T; after: T[] } {
  const at = rows.findLastIndex(isReply);
  if (at < 0) return { after: [] };
  const after = rows.slice(at + 1);
  return { final: rows[at], after: after.some(row => working(row) || row.error) ? after : [] };
}

/** The head's model counts as shown first. */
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

function splitRounds<T extends TurnRow>(body: readonly T[]): T[][] {
  const rounds: T[][] = [[]];
  body.forEach((row, index) => {
    if (opensRound(row) && index > 0 && !opensRound(body[index - 1])) rounds.push([]);
    rounds.at(-1)!.push(row);
  });
  return rounds;
}

/** Its last reply, with no tool call after it. */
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
 * this connection; its process stays open. `inWake`: the rows begin inside a wake whose notice they do not hold.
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
 * The turn before the wakes stays as it had ended. With no reply in it, it folds but for its error, as nothing else of
 * it waits to be read. A compaction inside a wake is part of it.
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
 * Without an answer in the last round (running, stopped, ended without one) the earlier rounds fold and the last stays
 * open after the fold, the same live and read back. With one, everything but the answer, and the calls after it, folds.
 * The answer comes from the last round alone. Wakes that have not answered lay out apart (wakeLayout).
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

/** 「思考过程」 when no part is left: a fold of the answer's thinking alone. */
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

/** As its notice names it; `title` only where the work's name is known, `kind` with its trailing space (「子 Agent 」). */
export type WakeCause = { title?: string; kind?: string; state?: string };

/**
 * In three parts: the name is cut short first, how the work ended never. `started`: background work these rounds
 * started that has not ended, which the line never calls done.
 */
export function wakeLabel({ causes, started, tools }: { causes: readonly WakeCause[]; started: readonly string[]; tools: number }): { title: string; state: string; rest: string } {
  const last = causes.at(-1), several = causes.length > 1;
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
