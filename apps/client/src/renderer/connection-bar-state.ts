// What the page's one connection bar (ConnectionBar.tsx) shows, from the connection state (shared/connection-status.ts)
// and the time: nothing for a drop that is back within 3 s, 「网络断开，正在重连…」 after that, and 「已重新连接」 for a
// moment once every link is up again. Pure: the component feeds it and sleeps until `wake`.

/** A drop shorter than this shows nothing. */
export const showAfterMs = 3_000;
/** How long 「已重新连接」 stays. */
export const restoredMs = 2_000;

export type BarPhase = 'hidden' | 'down' | 'restored';
export type BarState = { phase: BarPhase; until: number };

export const hiddenBar: BarState = Object.freeze({ phase: 'hidden', until: 0 }) as BarState;

/**
 * The bar at `now`, given whether the page is down and since when; `wake`: when to ask again (the 3 s passing, the
 * 「已重新连接」 ending), undefined when nothing changes by time alone.
 */
export function nextBar(bar: BarState, connection: { down: boolean; since: number }, now: number): { state: BarState; wake?: number } {
  if (connection.down) {
    if (bar.phase === 'down') return { state: bar };
    const shownAt = connection.since + showAfterMs;
    return now >= shownAt ? { state: { phase: 'down', until: 0 } } : { state: hiddenBar, wake: shownAt };
  }
  if (bar.phase === 'down') {
    const until = now + restoredMs;
    return { state: { phase: 'restored', until }, wake: until };
  }
  if (bar.phase === 'restored' && now < bar.until) return { state: bar, wake: bar.until };
  return { state: hiddenBar };
}

/** The bar's words: one sentence, its button, and the messages waiting to go (none when 0). */
export function barCopy(phase: BarPhase, pending: number): { text: string; retry: string; pending: string } {
  if (phase === 'restored') return { text: '已重新连接', retry: '', pending: '' };
  return { text: '网络断开，正在重连…', retry: '立即重试', pending: pending > 0 ? `${pending} 条消息待发送` : '' };
}
