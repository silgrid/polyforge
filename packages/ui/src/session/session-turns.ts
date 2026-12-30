import type { Harness, ModelRef } from '@polyforge/contract';
import { formatDuration } from '../kit/format.ts';

export type TurnRow = {
  role?: 'user' | 'assistant' | 'notice';
  tool?: boolean;
  agent?: boolean;
  held?: boolean;
  silent?: boolean;
  thinking?: boolean;
  timestamp?: number;
  model?: ModelRef;
  harness?: Harness;
  compaction?: boolean;
  error?: boolean;
  account?: boolean;
  pending?: boolean;
  failed?: boolean;
};

type TurnHead = { model?: ModelRef; harness?: Harness };

type Heading<T> = { head?: TurnHead; switched: ReadonlySet<T> };

type TurnLayout<T> = Heading<T> & { final?: T } & (
  | { kind: 'flat'; rows: T[] }
  | {
    kind: 'turn';
    anchor?: T;
    process: T[];
    finalSwitchedFolded: boolean;
    switchedFolded: ReadonlySet<T>;
    shown: T[];
    current: T[];
    wake?: { rows: T[]; shown: T[]; open: boolean };
    after: T[];
    woken: number;
    compacted: number;
    messages: number;
    tools: number;
    agents: number;
    durationMs?: number;
    answered: boolean;
    open: boolean;
  });

export const isAnchor = (row: TurnRow) => row.role === 'user' || Boolean(row.account);

const sameRecordedModel = (a: ModelRef, b: ModelRef) => a.id === b.id && (!a.provider || !b.provider || a.provider === b.provider);

const isReply = (row: TurnRow) => !row.tool && !row.silent && row.role === 'assistant';
const working = (row: TurnRow) => Boolean(row.tool || row.agent);
const tally = (rows: readonly TurnRow[]) => ({ tools: rows.filter(row => row.tool).length, agents: rows.filter(row => row.agent).length });

function answerOf<T extends TurnRow>(rows: readonly T[]): { final?: T; after: T[] } {
  const at = rows.findLastIndex(isReply);
  if (at < 0) return { after: [] };
  const after = rows.slice(at + 1);
  return { final: rows[at], after: after.some(row => working(row) || row.error) ? after : [] };
}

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

function roundAnswer<T extends TurnRow>(round: readonly T[]): T | undefined {
  const lastReply = round.findLastIndex(isReply);
  return lastReply > round.findLastIndex(working) ? round[lastReply] : undefined;
}

function heading<T extends TurnRow>(body: readonly T[], harness?: Harness, runtimeModel?: ModelRef): Heading<T> {
  const switched = new Set<T>();
  if (!body.some(row => working(row) || isReply(row))) return { switched };
  const recorded = body.find(row => isReply(row) && row.model)?.model;
  let shown = recorded;
  for (const row of body) {
    if (!isReply(row) || !row.model) continue;
    if (shown && !sameRecordedModel(shown, row.model)) switched.add(row);
    shown = row.model;
  }
  return { head: { model: recorded ?? runtimeModel, ...(harness && { harness }) }, switched };
}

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
    const anchor = isAnchor(segment[0]) ? segment[0] : undefined;
    const body = anchor ? segment.slice(1) : segment;
    const head = heading(body, segment.find(row => row.harness)?.harness, last && running ? runtimeModel : undefined);
    const rounds = splitRounds(body);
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
      ...tally(process),
      answered, open: !answered,
    };
  });
}

const roundsStarted = (rounds: readonly TurnRow[][], by: (row: TurnRow) => boolean) => rounds.slice(1).filter(round => round.some(by)).length;

function wakeLayout<T extends TurnRow>(rounds: T[][], since: number, { anchor, head, running }: { anchor?: T; head: Heading<T>; running: boolean }): TurnLayout<T> {
  const earlier = rounds.slice(0, since).flat();
  const [before] = layoutTurns(anchor ? [anchor, ...earlier] : earlier, { running: false, interrupted: false });
  const rows = rounds.slice(since).flat();
  const shown = rows.filter(row => (row.failed && !row.agent) || row.held || (isReply(row) && !row.pending));
  const { final } = before ?? {};
  const base = before?.kind === 'turn' && final ? before : {
    process: final ? [] : earlier.filter(row => !row.error), final, after: final ? earlier.slice(earlier.indexOf(final) + 1) : [], shown: [], durationMs: undefined,
    woken: final ? 0 : roundsStarted(rounds, isWake), compacted: final ? 0 : roundsStarted(rounds, row => Boolean(row.compaction)),
    messages: 0, ...tally(final ? [] : earlier), answered: Boolean(final), open: false,
  };
  const switchedFolded = switchedAmong([...base.shown, ...(final ? [final] : []), ...shown], head.head?.model);
  return { ...base, kind: 'turn', anchor, ...head, current: final ? [] : earlier.filter(row => row.error), wake: { rows, shown, open: running }, switchedFolded,
    finalSwitchedFolded: Boolean(final && switchedFolded.has(final)) };
}

function roundsLayout<T extends TurnRow>(rounds: T[][], { anchor, segment, head, last, running, interrupted }: {
  anchor?: T; segment: T[]; head: Heading<T>; last: boolean; running: boolean; interrupted: boolean;
}): TurnLayout<T> {
  const live = last && running;
  const earlier = rounds.slice(0, -1);
  const body = rounds.flat();
  const closing: { final?: T; after: T[] } = live || (last && interrupted) ? { after: [] } : answerOf(rounds.at(-1)!);
  const final = closing.final ?? (live ? undefined : roundAnswer(body));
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
    ...tally(process),
    answered, open: false,
  };
}

export function processLabel({ messages, tools, agents = 0, durationMs, woken = 0, compacted = 0 }: {
  messages: number; tools: number; agents?: number; durationMs?: number; woken?: number; compacted?: number;
}): string {
  return [
    woken ? `已唤醒 ${woken} 次` : '',
    compacted ? `上下文压缩 ${compacted} 次` : '',
    messages ? `${messages} 条消息` : '',
    tools ? `${tools} 次工具调用` : '',
    agents ? `${agents} 个子 agent` : '',
    durationMs !== undefined ? `耗时 ${formatDuration(durationMs)}` : '',
  ].filter(Boolean).join(' · ') || '思考过程';
}

export type WakeCause = { title?: string; kind?: string; state?: string };

export function wakeLabel({ causes, started, tools, agents = 0 }: { causes: readonly WakeCause[]; started: readonly string[]; tools: number; agents?: number }): { title: string; state: string; rest: string } {
  const last = causes.at(-1), several = causes.length > 1;
  const states = causes.flatMap(cause => cause.state?.replace(/（.*$/u, '') ?? []);
  const tally = [...new Set(states)].map(state => ({ state, count: states.filter(other => other === state).length }));
  const ended = !several ? `${last?.kind ?? ''}${last?.state ?? ''}`
    : `等 ${causes.length} 项${tally.map(({ state, count }, at) => `${at ? '、' : ' · '}${count === causes.length ? '' : `${count} 项`}${state}`).join('')}`;
  const title = last?.title ?? (several ? last?.kind?.trim() ?? '' : '');
  const more = [started.length > 1 ? `${started.length} 个后台任务已启动` : started.length ? `${started[0]} 已启动` : '',
    tools ? `${tools} 次工具调用` : '', agents ? `${agents} 个子 agent` : ''].filter(Boolean).join(' · ');
  if (!title && !ended && !more) return { title: '处理过程', state: '', rest: '' };
  return { title, state: ended && title ? `${several ? ' ' : ' · '}${ended}` : ended, rest: more && (title || ended) ? ` · ${more}` : more };
}
