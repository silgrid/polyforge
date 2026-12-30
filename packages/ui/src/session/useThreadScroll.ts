import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { History, Lease, Message } from '@polyforge/contract';
import { readingPositions, readPosition } from './reading-position.ts';
import type { ReadingPosition } from './reading-position.ts';
import type { GoTo } from './session-panel-props.ts';
import { turnGiven } from './ticket-input.ts';
import type { ToolRuns } from './tool-runs.ts';
import type { TrackTurn, Turn } from './TurnRail.tsx';

const foldedRowHeight = 48;
export type OlderPage = { joined: boolean; refused?: boolean };

const atEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 80;

export function useThreadScroll({ positionKey, cached, history, live, streaming, tools, loading, historyFailed, paging, status, offline, turns, goTo, onCard, input, older }: {
  positionKey: string; cached: boolean; history: History; live: Message[]; streaming: boolean; tools: ToolRuns; loading: boolean; historyFailed: boolean; paging: boolean;
  status: Lease; offline: boolean; turns: readonly Turn[]; goTo?: GoTo; onCard: (key: string) => void; input: RefObject<HTMLTextAreaElement | null>;
  older: (from?: string) => Promise<OlderPage> | undefined;
}) {
  const thread = useRef<HTMLElement>(null);
  const [distant, setDistant] = useState(false);
  const [unseen, setUnseen] = useState(false);
  const [olderSentinel, setOlderSentinel] = useState<HTMLElement | null>(null);
  const [turnTarget, setTurnTarget] = useState<string>();
  const [seeking, setSeeking] = useState<string>();
  const turnPrefix = useId();
  const rail = useRef<HTMLElement>(null);
  const trackTurn = useRef<TrackTurn>(null);
  const restoring = useRef(readingPositions.get(positionKey));
  const follow = useRef(restoring.current?.follow ?? true);
  const savePosition = useRef(0);
  const scrolled = useRef(0);
  const beforePrepend = useRef<ReadingPosition & { height: number } | null>(null);
  const olderRefused = useRef(false);
  const streamGrew = useRef(false);
  useLayoutEffect(() => {
    const el = thread.current;
    if (!el) return;
    const before = beforePrepend.current;
    const saved = restoring.current;
    const topFor = ({ anchor }: ReadingPosition) => {
      const target = anchor && [...el.querySelectorAll<HTMLElement>('[data-message-key]')].find(item => item.dataset.messageKey === anchor.key);
      return target && el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset;
    };
    if (before) {
      const pulled = scrolled.current - before.top;
      el.scrollTop = follow.current ? el.scrollHeight : topFor(before) ?? before.top + el.scrollHeight - before.height;
      scrolled.current = el.scrollTop + pulled;
      beforePrepend.current = null;
    } else if (saved && (!loading || cached)) {
      restoring.current = undefined;
      el.scrollTop = saved.follow ? el.scrollHeight : topFor(saved) ?? saved.top;
      trackTurn.current?.();
    } else if (follow.current) el.scrollTop = el.scrollHeight;
    streamGrew.current = false;
  }, [history, live, streaming, tools, loading, status]);
  // A read of scrollHeight here would lay the whole transcript out once more for every chunk.
  const followReply = useCallback(() => {
    if (!thread.current) return;
    if (follow.current) streamGrew.current = true;
    else setUnseen(true);
  }, []);
  useEffect(() => () => cancelAnimationFrame(savePosition.current), []);
  useLayoutEffect(() => {
    const el = thread.current;
    if (!el) return;
    const frame = el.closest('.session-transcript-frame')!;
    let edge = frame.getBoundingClientRect().top;
    const observer = new ResizeObserver(entries => {
      const grew = streamGrew.current;
      streamGrew.current = false;
      if (!el.clientHeight) return;
      const moved = frame.getBoundingClientRect().top - edge;
      edge += moved;
      if (beforePrepend.current || restoring.current) return;
      if (!follow.current) {
        if (moved) el.scrollTop = scrolled.current + moved;
        return;
      }
      if (grew || entries.some(entry => entry.target === el)) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    const content = el.querySelector(':scope > .session-transcript');
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const root = thread.current;
    if (!olderSentinel || !root || offline) return;
    let near = false;
    const read = () => {
      if (!near || beforePrepend.current) return;
      const away = root.scrollHeight - root.scrollTop - root.clientHeight >= 80;
      const folded = [...root.querySelectorAll<HTMLElement>('.session-process[data-wake]')].reduce((rows, line) => rows + Number(line.dataset.wake), 0);
      const distance = root.getBoundingClientRect().top - olderSentinel.getBoundingClientRect().bottom + folded * foldedRowHeight;
      if (away || distance < root.clientHeight * 1.5) void readOlder();
    };
    const observer = new IntersectionObserver(entries => {
      near = entries.at(-1)!.isIntersecting;
      if (!olderRefused.current) read();
    }, { root, rootMargin: '150% 0px 0px 0px' });
    observer.observe(olderSentinel);
    root.addEventListener('scroll', read);
    return () => {
      observer.disconnect();
      root.removeEventListener('scroll', read);
    };
  }, [olderSentinel, history, paging, offline]);

  const last = live.at(-1)?.entryId ?? history.entryIds.at(-1);
  const shown = useRef({ last, streaming });
  useEffect(() => {
    if (!follow.current && (last !== shown.current.last || streaming && !shown.current.streaming)) setUnseen(true);
    shown.current = { last, streaming };
  }, [last, streaming]);
  function measureDistance(el: HTMLElement) {
    const room = el.parentElement?.clientHeight || el.clientHeight;
    const far = el.scrollHeight - el.scrollTop - room > room / 4;
    setDistant(far);
    if (!far) setUnseen(false);
  }
  function jumpToLatest() {
    const el = thread.current;
    if (!el) return;
    follow.current = true;
    setSeeking(undefined);
    setUnseen(false);
    el.scrollTo({ top: el.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }
  function onScroll(el: HTMLElement) {
    follow.current = atEnd(el);
    const moved = el.scrollTop !== scrolled.current;
    scrolled.current = el.scrollTop;
    measureDistance(el);
    if (restoring.current) return;
    cancelAnimationFrame(savePosition.current);
    savePosition.current = requestAnimationFrame(() => {
      if (!loading) readingPositions.set(positionKey, readPosition(el, follow.current));
      if (moved) trackTurn.current?.();
    });
  }
  function keepPlace() {
    const el = thread.current;
    if (el) beforePrepend.current = { ...readPosition(el, false), height: el.scrollHeight };
  }
  async function readOlder(from?: string) {
    const page = await older(from);
    if (page?.refused !== undefined) olderRefused.current = page.refused;
    return Boolean(page?.joined);
  }
  function followEnd() {
    follow.current = true;
    setSeeking(undefined);
  }
  function stayAtEnd() {
    if (thread.current && follow.current && !restoring.current) thread.current.scrollTop = thread.current.scrollHeight;
  }

  async function goToTurn({ key, entryId, message }: Turn) {
    if (message) return jumpToTurn(key);
    if (seeking === key) return;
    setSeeking(key);
    if (!await readOlder(entryId)) setSeeking(current => current === key ? undefined : current);
  }
  function jumpToTurn(key: string) {
    const el = thread.current;
    const target = document.getElementById(`${turnPrefix}-${key}`);
    if (!el || !target) return;
    setSeeking(undefined);
    setTurnTarget(key);
    if (!seeking || document.activeElement !== input.current) target.focus({ preventScroll: true });
    // Not scrollIntoView, which would scroll the frames around the thread too.
    el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top - 4;
    scrolled.current = el.scrollTop;
    follow.current = atEnd(el);
    trackTurn.current?.(key);
  }
  useLayoutEffect(() => {
    if (seeking !== undefined && turns.some(turn => turn.key === seeking && turn.message)) jumpToTurn(seeking);
  }, [turns, seeking]);
  const went = useRef<GoTo>(undefined);
  useLayoutEffect(() => {
    if (!goTo || loading || historyFailed || went.current === goTo) return;
    went.current = goTo;
    const { turn, letter } = goTo;
    if (letter !== undefined) {
      const told = turns.find(({ requestId }) => requestId === `refused:${letter}` || requestId === `undelivered:${letter}`);
      if (told) return void goToTurn(told);
      const card = [...history.tools, ...tools.previous, ...tools.current.values()].find(({ result }) => result?.includes(letter));
      return card ? onCard(card.key) : jumpToLatest();
    }
    if (turn === undefined) return jumpToLatest();
    const start = turns.find(({ text }) => turnGiven(text) === turn);
    if (start) void goToTurn(start);
  }, [goTo, loading, historyFailed, turns]);

  return { thread, rail, trackTurn, follow, distant, unseen, seeking, turnPrefix, turnTarget, setOlderSentinel, followReply, onScroll, keepPlace,
    readOlder, followEnd, stayAtEnd, jumpToLatest, goToTurn };
}
