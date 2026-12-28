import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { clientApp } from './client-workstations.ts';
import { connectionLink, connectionSnapshot, retryConnections, subscribeConnection, usePhone } from '@polyforge/ui/kit/browser';
import { loginStreams, onLoginStreams } from '@polyforge/ui/kit/browser';
import { barCopy, hiddenBar, nextBar, poolHint, protocolOf } from './connection-bar-state.ts';
import type { BarState } from './connection-bar-state.ts';
import { CloseIcon } from '@polyforge/ui/kit/components';
import { Button } from '@polyforge/ui/kit/components';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import './connection-bar.css';
import { revealSendQueue } from '@polyforge/ui/session/model';

const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function ConnectionBar({ onCheck }: { onCheck?(): void } = {}) {
  const connection = useSyncExternalStore(subscribeConnection, connectionSnapshot);
  const streams = useSyncExternalStore(onLoginStreams, loginStreams);
  const [protocol] = useState(pageProtocol);
  const [hintClosed, setHintClosed] = useState(false);
  const [bar, setBar] = useState<BarState>(hiddenBar);
  const phone = usePhone();
  const [woken, setWoken] = useState(0);
  useEffect(() => {
    const next = nextBar(bar, connection, performance.now());
    if (next.state !== bar) setBar(next.state);
    if (next.wake === undefined) return;
    const timer = setTimeout(() => setWoken(count => count + 1), Math.max(0, next.wake - performance.now()));
    return () => clearTimeout(timer);
  }, [connection, bar, woken]);
  useEffect(watchSystem, []);
  const reported = useRef(false);
  useEffect(() => {
    const down = bar.phase === 'down';
    if (down === reported.current) return;
    reported.current = down;
    clientApp()?.workstations?.reportConnection(down);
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
    {copy.pending && <button type="button" className="connection-bar-pending" onClick={revealSendQueue}>{copy.pending}</button>}
    {copy.retry && !phone && <Button size="small" onClick={retryConnections}>{copy.retry}</Button>}
    {bar.phase === 'down' && onCheck && <Button size="small" kind="plain" onClick={onCheck}>{WORKSTATION_COPY.offline.check}</Button>}
  </div>;
}

function pageProtocol(): string | null {
  const navigation = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
  return protocolOf(navigation?.nextHopProtocol, location.protocol);
}

function watchSystem() {
  const stops: (() => void)[] = [];
  const browser = loopback.has(location.hostname) ? undefined : connectionLink('browser');
  const offline = () => browser?.down('offline');
  const online = () => {
    browser?.up();
    retryConnections();
  };
  // Only the events: navigator.onLine is false at load wherever the browser sees no interface but loopback.
  window.addEventListener('offline', offline);
  window.addEventListener('online', online);
  stops.push(() => {
    window.removeEventListener('offline', offline);
    window.removeEventListener('online', online);
    browser?.dispose();
  });
  const app = clientApp();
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
