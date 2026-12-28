export const showAfterMs = 2_000;
export const requestShowAfterMs = 5_000;
export const restoredMs = 2_000;

export type BarPhase = 'hidden' | 'down' | 'restored';
export type BarState = { phase: BarPhase; until: number };

export const hiddenBar: BarState = Object.freeze({ phase: 'hidden', until: 0 }) as BarState;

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

export function barCopy(phase: BarPhase, pending: number): { text: string; retry: string; pending: string } {
  if (phase === 'restored') return { text: '已重新连接', retry: '', pending: '' };
  return { text: '网络断开，正在重连…', retry: '立即重试', pending: pending > 0 ? `${pending} 条消息待发送` : '' };
}

export const http1Connections = 6;

export function protocolOf(navigation: string | undefined, locationProtocol: string): string | null {
  if (navigation) return navigation;
  return locationProtocol === 'http:' ? 'http/1.1' : null;
}

export function poolHint(protocol: string | null, streams: number | null): string | null {
  if (protocol !== 'http/1.1' || streams === null || streams < http1Connections - 1) return null;
  return `本浏览器已开 ${streams} 个主机页面，HTTP/1.1 下可能卡住，请关闭多余的标签页或窗口`;
}
