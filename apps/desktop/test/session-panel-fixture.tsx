import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Connection, Session } from '@polyforge/contract';
import { browserTransport } from '../src/renderer/browser-transport.ts';
import { call } from '@polyforge/ui/kit/browser';
import { SessionPanel } from '@polyforge/ui/session/pane';
import { WorkflowEditor } from '../src/renderer/workflow-editor.tsx';
import '../src/renderer/style.css';
import '../src/renderer/workflow-view.css';

// SessionPanel embedded the way the workflow editor hosts its chat: inside the
// page's own <main>, beside the page's other content, in a fixed-height cell, by session id, without the
// 「工作空间 · 主机」 line and with the composer state kept by the panel.
const query = new URLSearchParams(location.search);
const transport = browserTransport();
const workflowCopy = query.get('workflow');
const editorMode = query.get('editor') === '1';
const copyId = query.get('copy') ?? 'wf_0123456789abcdef';
const sessionLabel = '工作流编辑对话';

function Fixture() {
  const [connection, setConnection] = useState<Connection>();
  const [error, setError] = useState('');
  const [events, setEvents] = useState<string[]>([]);
  const [sessionId, setSessionId] = useState(query.get('session') ?? 'seed-pi');
  const [workflowSession, setWorkflowSession] = useState<Session>();
  useEffect(() => {
    let active = true;
    call(transport, 'connect', { address: location.origin, auth: 'cookie', password: 'fixture-secret' }).then(connection => {
      if (!active) return;
      setConnection(connection);
      if (!workflowCopy) return;
      call(transport, 'ensureWorkflowSession', { key: connection.key, workspace: '/fixture/work', project: 'lib', profile: 'default',
        id: workflowCopy, harness: 'pi' }).then(session => { if (active) setWorkflowSession(session); }, failure => {
        if (active) setError(String(failure));
      });
    }, failure => { if (active) setError(String(failure)); });
    return () => { active = false; };
  }, []);
  const callbacks = { showLocation: false, onFork: async () => undefined,
    onSettled: () => setEvents(list => [...list, 'settled']),
    onToolEnd: (tool: { toolName: string; isError: boolean; output?: string }) =>
      setEvents(list => [...list, `tool:${tool.toolName}:${tool.isError ? 'error' : 'ok'}:${tool.output ?? ''}`]) };
  if (editorMode) return <main className="work-workspace wf-page" aria-label="工作流编辑" style={{ height: '100dvh', overflow: 'hidden' }}>
    <div className="work-content wf-content">
      {connection && <WorkflowEditor title="编辑工作流" copyId={copyId} harness="pi" workspace="/fixture/work" project="lib" profile="default"
        ensureSession={request => call(transport, 'ensureWorkflowSession', { key: connection.key, ...request })}
        renderSession={session => <SessionPanel transport={transport} connection={connection} sessionId={session.id} session={session}
          label={sessionLabel} {...callbacks} />} />}
      {error && <p role="alert">{error}</p>}
    </div>
  </main>;
  return <main aria-label="工作流编辑" style={{ display: 'grid', gridTemplateColumns: '420px minmax(0, 1fr)', height: '100dvh' }}>
    <div className="fixture-chat-cell" style={{ display: 'grid', gridTemplateRows: 'minmax(0, 1fr)', minHeight: 0, overflow: 'hidden' }}>
      {connection && (workflowCopy
        ? workflowSession && <SessionPanel transport={transport} connection={connection} sessionId={workflowSession.id}
          session={workflowSession} label={sessionLabel} {...callbacks} />
        : <SessionPanel transport={transport} connection={connection} sessionId={sessionId} label={sessionLabel}
          record={query.get('record') === '1'} {...callbacks} />)}
    </div>
    <aside aria-label="宿主">
      <button type="button" onClick={() => setSessionId('seed-claude')}>换到 Claude 会话</button>
      <ol aria-label="组件事件">{events.map((item, index) => <li key={index}>{item}</li>)}</ol>
      {error && <p role="alert">{error}</p>}
    </aside>
  </main>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
