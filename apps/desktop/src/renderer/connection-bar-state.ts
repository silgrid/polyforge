// What the page's one connection bar (ConnectionBar.tsx) shows, from the connection state (shared/connection-status.ts)
// and the time: nothing for a drop that is back within 2 s (5 s while only short requests are down), 「网络断开，正在
// 重连…」 after that, and 「已重新连接」 for a moment once every link is up again; while it shows nothing, the HTTP/1.1
// hint (poolHint). Pure: the component feeds it and sleeps until `wake`.

/** A drop shorter than this shows nothing. */
export const showAfterMs = 2_000;
/**
 * The same while only short requests go unanswered: on a mobile link one request can stall for a few seconds while the
 * event stream, retransmitted, carries on.
 */
export const requestShowAfterMs = 5_000;
/** How long 「已重新连接」 stays. */
export const restoredMs = 2_000;

export type BarPhase = 'hidden' | 'down' | 'restored';
export type BarState = { phase: BarPhase; until: number };

export const hiddenBar: BarState = Object.freeze({ phase: 'hidden', until: 0 }) as BarState;

/**
 * The bar at `now`, given whether the page is down and since when; `wake`: when to ask again (the 3 s passing, the
 * 「已重新连接」 ending), undefined when nothing changes by time alone.
 */
export function nextBar(bar: BarState, connection: { down: boolean; since: number; sources?: readonly string[] }, now: number):
  { state: BarState; wake?: number } {
  if (connection.down) {
    if (bar.phase === 'down') return { state: bar };
    const requestsOnly = Boolean(connection.sources?.length) && connection.sources!.every(source => source === 'request');
    const shownAt = connection.since + (requestsOnly ? requestShowAfterMs : showAfterMs);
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

/** HTTP/1.1's connections per origin, shared by every tab of a browser profile. */
export const http1Connections = 6;

/** The protocol the page loaded over: the navigation's; unknown on a plain http page means HTTP/1.1 (the host serves it so). */
export function protocolOf(navigation: string | undefined, locationProtocol: string): string | null {
  if (navigation) return navigation;
  return locationProtocol === 'http:' ? 'http/1.1' : null;
}

/**
 * The HTTP/1.1 hint (polyforge#286 dev.31, OD-DP6): `streams`, this login's event streams on the host as the page's own
 * stream's first frame counted them (kit/browser page-stream.ts loginStreams), at five or more leave this browser one of the
 * six connections at most; null on another protocol, an unknown one, or without a count.
 */
export function poolHint(protocol: string | null, streams: number | null): string | null {
  if (protocol !== 'http/1.1' || streams === null || streams < http1Connections - 1) return null;
  return `本浏览器已开 ${streams} 个主机页面，HTTP/1.1 下可能卡住，请关闭多余的标签页或窗口`;
}
