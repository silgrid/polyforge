import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { History, Lease, Message } from '@polyforge/contract';
import { readingPositions, readPosition } from './reading-position.ts';
import type { ReadingPosition } from './reading-position.ts';
import type { GoTo } from './session-panel-props.ts';
import { turnGiven } from './ticket-input.ts';
import type { ToolRuns } from './tool-runs.ts';
import type { TrackTurn, Turn } from './TurnRail.tsx';

/** A folded tool card's line and the gap after it, on the high side. */
const foldedRowHeight = 48;
/** `joined`: the thread holds the rows asked for. `refused`: whether the host would not give them; absent when none were read. */
export type OlderPage = { joined: boolean; refused?: boolean };

const atEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 80;

/** Where the thread stands, and what moves it. `cached`: rows show before the first read ends. */
export function useThreadScroll({ positionKey, cached, history, live, streaming, tools, loading, paging, status, offline, turns, goTo, input, older }: {
  positionKey: string; cached: boolean; history: History; live: Message[]; streaming: boolean; tools: ToolRuns; loading: boolean; paging: boolean;
  status: Lease; offline: boolean; turns: readonly Turn[]; goTo?: GoTo; input: RefObject<HTMLTextAreaElement | null>;
  older: (from?: string) => Promise<OlderPage> | undefined;
}) {
  const thread = useRef<HTMLElement>(null);
  // `distant`: more than a quarter of a screen from the newest message; `unseen`: more came since.
  const [distant, setDistant] = useState(false);
  const [unseen, setUnseen] = useState(false);
  const [olderSentinel, setOlderSentinel] = useState<HTMLElement | null>(null);
  const [turnTarget, setTurnTarget] = useState<string>();
  // Its earlier rows are being read; once they are drawn the thread jumps to it.
  const [seeking, setSeeking] = useState<string>();
  const turnPrefix = useId();
  const rail = useRef<HTMLElement>(null);
  const trackTurn = useRef<TrackTurn>(null);
  const restoring = useRef(readingPositions.get(positionKey));
  const follow = useRef(restoring.current?.follow ?? true);
  const savePosition = useRef(0);
  // Where the reader left the thread: a taller box pulls scrollTop back before its observer runs.
  const scrolled = useRef(0);
  const beforePrepend = useRef<ReadingPosition & { height: number } | null>(null);
  // The host refused the last earlier page: only the reader asks for it again.
  const olderRefused = useRef(false);
  // The streaming row grew since the size observer last ran (followReply).
  const streamGrew = useRef(false);
  useLayoutEffect(() => {
    const el = thread.current;
    if (!el) return;
    const before = beforePrepend.current;
    const saved = restoring.current;
    // The scrollTop that puts `place`'s message back where it stood, if it is drawn.
    const topFor = ({ anchor }: ReadingPosition) => {
      const target = anchor && [...el.querySelectorAll<HTMLElement>('[data-message-key]')].find(item => item.dataset.messageKey === anchor.key);
      return target && el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset;
    };
    if (before) {
      // By the message being read, as newer rows may be drawn under it at once; with none, by how much taller the thread is.
      const pulled = scrolled.current - before.top;
      el.scrollTop = follow.current ? el.scrollHeight : topFor(before) ?? before.top + el.scrollHeight - before.height;
      scrolled.current = el.scrollTop + pulled;
      beforePrepend.current = null;
    } else if (saved && (!loading || cached)) {
      // Return to the message that was at the top when this tab was last shown.
      restoring.current = undefined;
      el.scrollTop = saved.follow ? el.scrollHeight : topFor(saved) ?? saved.top;
      trackTurn.current?.();
    } else if (follow.current) el.scrollTop = el.scrollHeight;
    streamGrew.current = false;
    // `status`: the at-work line comes and goes with it.
  }, [history, live, streaming, tools, loading, status]);
  // The view does not render for the streaming row's own chunks. Following them is the size observer's, after the
  // frame's layout: a read of scrollHeight here would lay the whole transcript out once more for every chunk.
  const followReply = useCallback(() => {
    if (!thread.current) return;
    if (follow.current) streamGrew.current = true;
    else setUnseen(true);
  }, []);
  useEffect(() => () => cancelAnimationFrame(savePosition.current), []);
  useLayoutEffect(() => {
    const el = thread.current;
    if (!el) return;
    // A following thread takes its new tail into view when its own box changed, but for its content only when the
    // streaming row grew: content that changes on its own (a diagram drawn late, a card the reader opens) is not
    // followed, so the control just clicked stays under the pointer. The frame's edge, not the thread's own: a
    // keyboard's slide (mobile-shell.ts) moves the thread inside its frame.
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
        // What stands above the thread grew or shrank: the message being read keeps its place on the screen.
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
  // 1.5 viewports ahead.
  useEffect(() => {
    const root = thread.current;
    if (!olderSentinel || !root || offline) return;
    let near = false;
    const read = () => {
      // An earlier page that arrived but is not drawn yet: these are the old rows' places. This runs again once it is.
      if (!near || beforePrepend.current) return;
      // Rows folded under a wake's line keep the top as far as if they showed: a page that folds into one line does not
      // read on by itself. A reader who scrolls up from the bottom reads on as ever.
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
    // `paging` renews the observer when a page read ends, so a sentinel still in reach asks for the next one.
  }, [olderSentinel, history, paging, offline]);

  // New rows or a new reply while the thread is read further up mark 「回到最新消息」.
  const last = live.at(-1)?.entryId ?? history.entryIds.at(-1);
  const shown = useRef({ last, streaming });
  useEffect(() => {
    if (!follow.current && (last !== shown.current.last || streaming && !shown.current.streaming)) setUnseen(true);
    shown.current = { last, streaming };
  }, [last, streaming]);
  function measureDistance(el: HTMLElement) {
    // The phone's note takes its line from the slide; the reader's distance from the bottom is to the slide's foot.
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
  /** Before earlier rows are drawn above it. */
  function keepPlace() {
    const el = thread.current;
    if (el) beforePrepend.current = { ...readPosition(el, false), height: el.scrollHeight };
  }
  /** Whether the thread now holds them. */
  async function readOlder(from?: string) {
    const page = await older(from);
    if (page?.refused !== undefined) olderRefused.current = page.refused;
    return Boolean(page?.joined);
  }
  function followEnd() {
    follow.current = true;
    setSeeking(undefined);
  }
  /** Once something beside the messages changed the thread's height: only a reader who is at its end moves. */
  function stayAtEnd() {
    if (thread.current && follow.current && !restoring.current) thread.current.scrollTop = thread.current.scrollHeight;
  }

  /** A turn not loaded is read back to first. */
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
    // A read of seconds may end while the reader types.
    if (!seeking || document.activeElement !== input.current) target.focus({ preventScroll: true });
    // Not scrollIntoView, which would scroll the frames around the thread too. The message's own frame shows whole.
    el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top - 4;
    // Its own scroll event finds the thread where this left it: the turn asked for stays the current one.
    scrolled.current = el.scrollTop;
    follow.current = atEnd(el);
    trackTurn.current?.(key);
  }
  // The rows read back to it are drawn, and the thread has its place back (the layout effect that restores it is above).
  useLayoutEffect(() => {
    if (seeking !== undefined && turns.some(turn => turn.key === seeking && turn.message)) jumpToTurn(seeking);
  }, [turns, seeking]);
  const went = useRef<GoTo>(undefined);
  useLayoutEffect(() => {
    if (!goTo || loading || went.current === goTo) return;
    went.current = goTo;
    if (goTo.turn === undefined) return jumpToLatest();
    const start = turns.find(({ text }) => turnGiven(text) === goTo.turn);
    if (start) void goToTurn(start);
  }, [goTo, loading, turns]);

  return { thread, rail, trackTurn, follow, distant, unseen, seeking, turnPrefix, turnTarget, setOlderSentinel, followReply, onScroll, keepPlace,
    readOlder, followEnd, stayAtEnd, jumpToLatest, goToTurn };
}
