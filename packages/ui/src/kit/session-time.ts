// The relative times the pages write, after pi-web's formatRelativeTime (lib/i18n/format.ts). The session rows' one
// style ("5分钟前", "45天前"; no weeks or months), under a minute 「刚刚」; and the work rows' page style: a 45-second
// 「刚刚」, 昨天 for a day, a plain date past 30 days — one formatter, each style's words unchanged.
import { useSyncExternalStore } from 'react';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const relative = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'always' });
const pageRelative = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });
const pageDay = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' });

export function relativeTime(at: number, now: number, style: 'row' | 'page' = 'row'): string {
  if (style === 'page') {
    const ago = at - now;
    const size = Math.abs(ago);
    if (size < 45_000) return '刚刚';
    if (size < hour) return pageRelative.format(Math.round(ago / minute), 'minute');
    if (size < day) return pageRelative.format(Math.round(ago / hour), 'hour');
    if (size < 30 * day) return pageRelative.format(Math.round(ago / day), 'day');
    return pageDay.format(new Date(at));
  }
  const ago = now - at;
  if (ago < minute) return '刚刚';
  const [unit, size] = ago < hour ? ['minute', minute] as const : ago < day ? ['hour', hour] as const : ['day', day] as const;
  return relative.format(-Math.round(ago / size), unit);
}

/** How close to the message before it a phone's message says no time (polyforge#318, UI audit S-B1). */
export const quietTimeGap = 10 * minute;

/**
 * The messages a phone writes no time under (polyforge#318): of those that write one — a prompt, a turn's answer (its last
 * reply before the next prompt) — each less than quietTimeGap after the last time written. A tap on one still shows it
 * with its actions (SessionMessage).
 */
export function quietTimes<T extends { role: string; timestamp?: number }>(messages: readonly T[]): Set<T> {
  const answers = new Set<T>();
  let answered = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === 'user') answered = false;
    else if (message.role === 'assistant' && !answered) {
      answers.add(message);
      answered = true;
    }
  }
  const quiet = new Set<T>();
  let shown: number | undefined;
  for (const message of messages) {
    if (message.timestamp === undefined || (message.role !== 'user' && !answers.has(message))) continue;
    if (shown !== undefined && message.timestamp - shown < quietTimeGap) quiet.add(message);
    else shown = message.timestamp;
  }
  return quiet;
}

const pad = (value: number) => String(value).padStart(2, '0');

/** The local date and time to the second, as the tooltip shows it: 2026-12-02 14:03:05. */
export function absoluteTime(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// One clock per cadence, shared by everything that reads it, ticking while anything does: the sidebar's relative times
// move on every 30 s, a running task's elapsed time every second. Read while nothing ticks it, it is renewed once it is
// a cadence old, so a reader that just started never shows an old time.
type Clock = { now: number; timer?: ReturnType<typeof setInterval>; subscribe: (listener: () => void) => () => void; read: () => number };
const clocks = new Map<number, Clock>();

function clock(everyMs: number): Clock {
  const known = clocks.get(everyMs);
  if (known) return known;
  const listeners = new Set<() => void>();
  const made: Clock = {
    now: Date.now(),
    subscribe(listener) {
      listeners.add(listener);
      if (!made.timer) {
        made.now = Date.now();
        made.timer = setInterval(() => {
          made.now = Date.now();
          for (const notify of listeners) notify();
        }, everyMs);
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) { clearInterval(made.timer); made.timer = undefined; }
      };
    },
    read() {
      if (!made.timer && Date.now() - made.now >= everyMs) made.now = Date.now();
      return made.now;
    },
  };
  clocks.set(everyMs, made);
  return made;
}

const still = () => () => undefined;

/** The time on the shared clock of `everyMs` (30 s by default), at most that old; `ticking` false holds it still. */
export function useNow(everyMs = 30_000, ticking = true): number {
  const source = clock(everyMs);
  return useSyncExternalStore(ticking ? source.subscribe : still, source.read);
}
