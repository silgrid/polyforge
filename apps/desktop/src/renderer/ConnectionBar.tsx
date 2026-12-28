import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ClientAppBridge } from '../shared/client-app-bridge.ts';
import { connectionLink, connectionSnapshot, retryConnections, subscribeConnection, usePhone } from '@polyforge/ui/kit/browser';
import { loginStreams, onLoginStreams } from '@polyforge/ui/kit/browser';
import { barCopy, hiddenBar, nextBar, poolHint, protocolOf } from './connection-bar-state.ts';
import type { BarState } from './connection-bar-state.ts';
import { CloseIcon } from '@polyforge/ui/kit/components';
import { Button } from '@polyforge/ui/kit/components';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import './connection-bar.css';
import { revealSendQueue } from '@polyforge/ui/session/model';

/** A page on this machine's loopback (the Mac app's local host) reaches its host without any network. */
const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * The page's one connection bar: every place that talks to the host reports to ui/kit's connection-status.ts instead of
 * saying it itself. No 「立即重试」 on a phone, as every link tries again by itself. While it says nothing of the
 * connection, it carries the HTTP/1.1 hint (poolHint), whose count comes with the stream's first frame: no request and no
 * timer. Closed once, the hint stays closed for the page's life.
 */
export function ConnectionBar({ onCheck }: { onCheck?(): void } = {}) {
  const connection = useSyncExternalStore(subscribeConnection, connectionSnapshot);
  const streams = useSyncExternalStore(onLoginStreams, loginStreams);
  const [protocol] = useState(pageProtocol);
  const [hintClosed, setHintClosed] = useState(false);
  const [bar, setBar] = useState<BarState>(hiddenBar);
  const phone = usePhone();
  // Bumped when the bar's time comes (its delay before showing, the end of 「已重新连接」).
  const [woken, setWoken] = useState(0);
  useEffect(() => {
    const next = nextBar(bar, connection, performance.now());
    if (next.state !== bar) setBar(next.state);
    if (next.wake === undefined) return;
    const timer = setTimeout(() => setWoken(count => count + 1), Math.max(0, next.wake - performance.now()));
    return () => clearTimeout(timer);
  }, [connection, bar, woken]);
  useEffect(watchSystem, []);
  // The Mac app's hosts learn of a shown drop and its recovery; main probes once before marking the row disconnected.
  const reported = useRef(false);
  useEffect(() => {
    const down = bar.phase === 'down';
    if (down === reported.current) return;
    reported.current = down;
    const app = (window as Window & { polyforgeClient?: Partial<ClientAppBridge> }).polyforgeClient;
    app?.workstations?.reportConnection?.(down);
  }, [bar.phase]);

  if (bar.phase === 'hidden') {
    const hint = hintClosed ? null : poolHint(protocol, streams);
    if (!hint) return null;
    return <div className="connection-bar" role="status" data-phase="pool">
      <span>{hint}</span>
      <Button kind="icon" size="small" aria-label="关闭提示" icon={<CloseIcon />} onClick={() => setHintClosed(true)} />
    </div>;
  }
  const copy = barCopy(bar.phase, connection.pending);
  return <div className="connection-bar" role="status" data-phase={bar.phase} data-sources={connection.sources.join(' ')}
    title={connection.detail || undefined}>
    <span>{copy.text}</span>
    {/* The count opens the send queue of the session whose message waits longest. */}
    {copy.pending && <button type="button" className="connection-bar-pending" onClick={revealSendQueue}>{copy.pending}</button>}
    {copy.retry && !phone && <Button size="small" onClick={retryConnections}>{copy.retry}</Button>}
    {bar.phase === 'down' && onCheck && <Button size="small" onClick={onCheck}>{WORKSTATION_COPY.offline.check}</Button>}
  </div>;
}

/** Its navigation's, fixed for the page's life. */
function pageProtocol(): string | null {
  const navigation = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
  return protocolOf(navigation?.nextHopProtocol, location.protocol);
}

/** The network coming back retries every link that is down. In the Android app the `shell` link is the app's own recovery, and
 * its retry asks the app to check now. */
function watchSystem() {
  const stops: (() => void)[] = [];
  const browser = loopback.has(location.hostname) ? undefined : connectionLink('browser');
  const offline = () => browser?.down('offline');
  const online = () => {
    browser?.up();
    retryConnections();
  };
  // Only the events: navigator.onLine at load is false wherever the browser sees no interface but loopback (a container,
  // a test's network namespace) though the host answers; a page that really loaded offline has its other links down.
  window.addEventListener('offline', offline);
  window.addEventListener('online', online);
  stops.push(() => {
    window.removeEventListener('offline', offline);
    window.removeEventListener('online', online);
    browser?.dispose();
  });
  const app = (window as Window & { polyforgeClient?: Partial<ClientAppBridge> }).polyforgeClient;
  if (app?.onConnection) {
    const shell = connectionLink('shell', () => app.retryConnection?.());
    const stop = app.onConnection(down => down ? shell.down() : shell.up());
    stops.push(() => {
      stop();
      shell.dispose();
    });
  }
  return () => stops.forEach(stop => stop());
}
