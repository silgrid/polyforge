import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { CardFailure, CardRow, CardsReply, CardsTruncated, Transport } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { TopicContext } from '@polyforge/ui/kit';
import { call, connectionLost, useAfterOutage } from '@polyforge/ui/kit/browser';
import type { ButlerPending, ButlerRow } from './butler-client.ts';

/** The shared `GET /api/polyforge/cards` read: the top bar's counts and the panel's cards use this one copy. */
export type CardsRead = {
  rows?: CardRow[];
  loading: boolean;
  error?: string;
  failures: CardFailure[];
  /** The lists the 队列 tab has only the latest 200 tickets of. */
  truncated: CardsTruncated[];
  unconfigured?: boolean;
  /** Reads again; settles once that read is shown, with its cards and what it could not read, unless it failed. */
  reload: () => Promise<{ rows: CardRow[]; failures: CardFailure[] } | undefined>;
};

/** Whether a read left the ticket's project out: a card missing from it does not say that the ticket ended. */
export const unreadIn = (failures: readonly CardFailure[], { profile, project }: CardProject) =>
  failures.some(item => item.profile === profile && (!item.project || item.project === project));

export type CardProject = { profile: string; project: string };

/** The ticket 「开聊」 and 「再聊聊」 are about, as its card has it. */
export type TicketChatTarget = Pick<CardRow, 'profile' | 'project' | 'workspace'> & { wi: string; slug: string };
/** Opens the session choice for a ticket's talk; the shell owns everything after the click, its failures included. */
export type OpenTicketChat = (ticket: TicketChatTarget) => void;

/**
 * Reads the host's cards while connected and subscribes to every change that may rewrite them: the host, each
 * project's work items and ticket butlers, and the owner's mailbox. Other changes (another machine's, an analysis finishing) are read on the
 * timer: every 15 s while the panel is open, every 60 s while it is closed.
 */
export function useCards(transport: Transport, connectionKey: string | undefined, open: boolean,
  projects: readonly CardProject[], revision = 0): CardsRead {
  const [reply, setReply] = useState<CardsReply>();
  const [callError, setCallError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const outage = useAfterOutage();
  const subscribe = useContext(TopicContext);
  const currentKey = useRef<string | undefined>(connectionKey);
  const generation = useRef(0);
  const reading = useRef<ReturnType<CardsRead['reload']>>(undefined);
  const queued = useRef(false);
  const latest = useRef({ transport, lost: outage.lost });
  latest.current = { transport, lost: outage.lost };
  const refresh = useCallback(() => {
    const key = currentKey.current;
    if (!key) return Promise.resolve(undefined);
    if (reading.current) { queued.current = true; return reading.current; }
    const current = generation.current;
    return reading.current = (async () => {
      let read: Awaited<ReturnType<CardsRead['reload']>>;
      try {
        do {
          queued.current = false;
          try {
            const result = await call(latest.current.transport, 'jobs', { key });
            if (currentKey.current !== key || generation.current !== current) return;
            setReply(result);
            read = result.cards ? { rows: result.cards, failures: result.failures } : undefined;
            setCallError(undefined);
            setLoading(false);
          } catch (error) {
            if (currentKey.current !== key || generation.current !== current) return;
            if (connectionLost(error)) latest.current.lost();
            else { setCallError(errorText(error)); setLoading(false); }
          }
        } while (queued.current && currentKey.current === key && generation.current === current);
        return read;
      } finally {
        if (generation.current === current) reading.current = undefined;
      }
    })();
  }, []);

  useEffect(() => {
    const changed = currentKey.current !== connectionKey;
    if (changed) {
      generation.current++;
      currentKey.current = connectionKey;
      reading.current = undefined;
      queued.current = false;
      setReply(undefined);
      setCallError(undefined);
      setLoading(Boolean(connectionKey));
    }
    if (connectionKey) void refresh();
  }, [connectionKey, revision, outage.again, refresh]);

  useEffect(() => () => { currentKey.current = undefined; generation.current++; }, []);

  const pairKey = projects.map(pair => `${pair.profile}\n${pair.project}`).join('|');
  const topicList = useMemo(() => [topics.host, topics.mailbox('owner'),
    ...projects.flatMap(pair => [topics.wi(pair.profile, pair.project), topics.butler(pair.profile, pair.project)])],
    [pairKey, projects.length]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!connectionKey || !subscribe) return;
    const stops = topicList.map(topic => subscribe(topic, () => void refresh()));
    return () => { for (const stop of stops) stop(); };
  }, [connectionKey, subscribe, topicList, refresh]);

  useEffect(() => {
    if (!connectionKey) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, open ? 15_000 : 60_000);
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [connectionKey, open, refresh]);

  return {
    rows: reply?.cards ?? undefined,
    loading,
    error: callError ?? (reply?.cards === null && !reply.unconfigured ? reply.error ?? '无法读取运行工单。' : reply?.error),
    failures: reply?.failures ?? [],
    truncated: reply?.truncated ?? [],
    unconfigured: reply?.unconfigured,
    reload: refresh,
  };
}

export type WaitingLine =
  | { kind: 'card'; key: string; row: CardRow }
  | { kind: 'ask'; key: string; row: ButlerRow; item: ButlerPending };
export type CardGroups = {
  waiting: WaitingLine[]; running: CardRow[]; queue: CardRow[];
  /** How many of `queue` wait for the owner: to be checked, to be confirmed, or not started. With `waiting` it is the top bar's red count. */
  queueAsks: number;
};

/** A ticket's question belongs to a card in the 卡住了，等你 group when its ref names that card's work item. */
const relatedToWaiting = (row: ButlerRow, item: ButlerPending, waiting: readonly CardRow[]) =>
  waiting.some(card => card.profile === row.cell && card.project === row.project
    && (card.wi === item.slug || card.slug === item.slug));

/**
 * The groups the panel shows. A question with no waiting card of its own (its ticket went back to a draft, or waits to
 * be confirmed) adds a line to 卡住了，等你.
 */
export function groupRunCards(rows: readonly CardRow[] | undefined, butlers: readonly ButlerRow[] | undefined): CardGroups {
  const waitingCards = (rows ?? []).filter(row => row.group === 'waiting');
  const waiting: WaitingLine[] = waitingCards.map(row => ({ kind: 'card', key: row.key, row }));
  for (const row of butlers ?? []) {
    for (const item of row.pending) {
      if (!relatedToWaiting(row, item, waitingCards)) waiting.push({ kind: 'ask', key: `ask:${row.cell}:${row.project}:${item.id}`, row, item });
    }
  }
  const queue = (rows ?? []).filter(row => row.group === 'queue');
  return {
    waiting,
    running: (rows ?? []).filter(row => row.group === 'running'),
    queue,
    queueAsks: queue.filter(row => ['awaiting_check', 'awaiting_analysis', 'start_failed'].includes(row.status)).length,
  };
}
