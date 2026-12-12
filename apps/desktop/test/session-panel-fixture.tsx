import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Connection } from '../../../packages/contract/src/index.ts';
import { browserTransport } from '../src/renderer/browser-transport.ts';
import { call } from '../src/renderer/transport.ts';
import { SessionPanel } from '../src/renderer/SessionView.tsx';
import '../src/renderer/style.css';

// SessionPanel embedded the way the workflow editor hosts its chat (lanes/D26-dist/SESS/interface.md): inside the
// page's own <main>, beside the page's other content, in a fixed-height cell, by session id, without the
// 「工作空间 · 主机」 line and with the composer state kept by the panel.
const query = new URLSearchParams(location.search);
const transport = browserTransport();

function Fixture() {
  const [connection, setConnection] = useState<Connection>();
  const [error, setError] = useState('');
  const [events, setEvents] = useState<string[]>([]);
  const [sessionId, setSessionId] = useState(query.get('session') ?? 'seed-pi');
  useEffect(() => {
    call(transport, 'connect', { address: location.origin, auth: 'cookie', password: 'fixture-secret' })
      .then(setConnection, failure => setError(String(failure)));
  }, []);
  return <main aria-label="工作流编辑" style={{ display: 'grid', gridTemplateColumns: '420px minmax(0, 1fr)', height: '100dvh' }}>
    <div className="fixture-chat-cell" style={{ display: 'grid', gridTemplateRows: 'minmax(0, 1fr)', minHeight: 0, overflow: 'hidden' }}>
      {connection && <SessionPanel transport={transport} connection={connection} sessionId={sessionId} label="工作流编辑对话"
        showLocation={false} onSettled={() => setEvents(list => [...list, 'settled'])}
        onToolEnd={tool => setEvents(list => [...list, `tool:${tool.toolName}:${tool.isError ? 'error' : 'ok'}:${tool.output ?? ''}`])} />}
    </div>
    <aside aria-label="宿主">
      <button type="button" onClick={() => setSessionId('seed-claude')}>换到 Claude 会话</button>
      <ol aria-label="组件事件">{events.map((item, index) => <li key={index}>{item}</li>)}</ol>
      {error && <p role="alert">{error}</p>}
    </aside>
  </main>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
