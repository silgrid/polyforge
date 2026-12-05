import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ClientAppBridge } from '../shared/client-app-bridge.ts';
import { connectionLink, connectionSnapshot, retryConnections, subscribeConnection } from '../shared/connection-status.ts';
import { barCopy, hiddenBar, nextBar } from './connection-bar-state.ts';
import type { BarState } from './connection-bar-state.ts';
import { Button } from './ui/index.ts';
import './connection-bar.css';

/** A page on this machine's loopback (the Mac app's local host) reaches its host without any network. */
const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * The page's one connection bar (polyforge#286 CONN-BAR; lanes/D29/CONN-BAR/interface.md), the same on a phone, in the
 * Mac app and in a browser: at the top of the page, under the toolbar, 「网络断开，正在重连…」 with 「立即重试」 (and the
 * messages waiting to go) once some link to the host has been down for 3 s, then 「已重新连接」 for a moment. Every place
 * that talks to the host reports to shared/connection-status.ts instead of saying it itself; this bar also reports the
 * system's network and, in the Android app, the app's own recovery (window.polyforgeClient.onConnection).
 */
export function ConnectionBar() {
  const connection = useSyncExternalStore(subscribeConnection, connectionSnapshot);
  const [bar, setBar] = useState<BarState>(hiddenBar);
  // Bumped when the bar's time comes (the 3 s, the end of 「已重新连接」).
  const [woken, setWoken] = useState(0);
  useEffect(() => {
    const next = nextBar(bar, connection, performance.now());
    if (next.state !== bar) setBar(next.state);
    if (next.wake === undefined) return;
    const timer = setTimeout(() => setWoken(count => count + 1), Math.max(0, next.wake - performance.now()));
    return () => clearTimeout(timer);
  }, [connection, bar, woken]);
  useEffect(watchSystem, []);

  if (bar.phase === 'hidden') return null;
  const copy = barCopy(bar.phase, connection.pending);
  return <div className="connection-bar" role="status" data-phase={bar.phase} data-sources={connection.sources.join(' ')}
    title={connection.detail || undefined}>
    <span>{copy.text}</span>
    {copy.pending && <span className="connection-bar-pending">{copy.pending}</span>}
    {copy.retry && <Button size="small" onClick={retryConnections}>{copy.retry}</Button>}
  </div>;
}

/**
 * The system's network as the `browser` link (not on a loopback page), its coming back as a retry of every link down,
 * and the Android app's recovery as the `shell` link, whose retry asks the app to check now.
 */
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
