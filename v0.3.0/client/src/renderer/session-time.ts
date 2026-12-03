// The sidebar's time line under each session title, after pi-web's formatRelativeTime (lib/i18n/format.ts): a
// relative time in seconds, minutes, hours or days ("5分钟前", "45天前"; no weeks or months), the absolute time in its
// tooltip. Under a minute, and a time slightly ahead of this clock (the host's clock may differ), read 「刚刚」.
import { useSyncExternalStore } from 'react';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const relative = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'always' });

export function relativeTime(at: number, now: number): string {
  const ago = now - at;
  if (ago < minute) return '刚刚';
  const [unit, size] = ago < hour ? ['minute', minute] as const : ago < day ? ['hour', hour] as const : ['day', day] as const;
  return relative.format(-Math.round(ago / size), unit);
}

const pad = (value: number) => String(value).padStart(2, '0');

/** The local date and time to the second, as the tooltip shows it: 2026-12-02 14:03:05. */
export function absoluteTime(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// One clock for every row: it ticks every 30 s while anything reads it, so the relative times move on by themselves.
const tickMs = 30_000;
let now = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!timer) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      for (const notify of listeners) notify();
    }, tickMs);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) { clearInterval(timer); timer = undefined; }
  };
}

/** The shared clock's time, at most 30 s old. */
export function useNow(): number {
  return useSyncExternalStore(subscribe, () => now);
}
