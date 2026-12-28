import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Connection } from '@polyforge/contract';
import { browserTransport } from '../src/renderer/browser-transport.ts';
import { call } from '@polyforge/ui/kit/browser';
import { FeedbackContext, installMobileShell } from '@polyforge/ui/kit/browser';
import { SessionPanel } from '@polyforge/ui/session/pane';
import { StepFlyoutFixture } from './step-flyout-fixture.tsx';
import { WorkflowEditor } from '@polyforge/ui/workflow/page';
import { registerRefreshParticipant } from '../src/renderer/refresh-check.ts';
import '../src/renderer/style.css';

// SessionPanel as the workflow editor embeds its chat: inside the page's own <main>, in a fixed-height cell, without the
// 「工作空间 · 主机」 line and with the composer state kept by the panel.
const query = new URLSearchParams(location.search);
const transport = browserTransport();
const editorMode = query.get('editor') === '1';
const copyId = query.get('copy') ?? 'wf_0123456789abcdef';
const sessionLabel = '工作流编辑对话';
const beforeComposer = query.get('slot') === '1' ? <div className="fixture-slot" style={{ padding: '0 16px' }}>插槽内容</div> : undefined;

document.documentElement.dataset.theme = query.get('theme') ?? 'light';

function Fixture() {
  const [connection, setConnection] = useState<Connection>();
  const [error, setError] = useState('');
  const [events, setEvents] = useState<string[]>([]);
  const [asked, setAsked] = useState(false);
  const [sessionId, setSessionId] = useState(query.get('session') ?? 'seed-pi');
  useEffect(() => {
    call(transport, 'connect', { address: location.origin, auth: 'cookie', password: 'fixture-secret' })
      .then(setConnection, failure => setError(String(failure)));
  }, []);
  const callbacks = { showLocation: false, onFork: async () => undefined,
    onSettled: () => setEvents(list => [...list, 'settled']),
    onToolEnd: (tool: { toolName: string; isError: boolean; output?: string }) =>
      setEvents(list => [...list, `tool:${tool.toolName}:${tool.isError ? 'error' : 'ok'}:${tool.output ?? ''}`]) };
  if (query.get('flyout') === '1') return connection ? <StepFlyoutFixture renderStep={session => <SessionPanel transport={transport}
    connection={connection} sessionId={session} record label="步骤记录" showLocation={false} ticketInputs />} /> : null;
  if (editorMode) return <main className="work-workspace wf-page" aria-label="工作流编辑" style={{ height: '100dvh', overflow: 'hidden' }}>
    <div className="work-content wf-content wf-content-editor">
      {connection && <WorkflowEditor title="编辑工作流" copyId={copyId} harness="pi" registerUnsaved={registerRefreshParticipant}
        ensureSession={request => call(transport, 'ensureWorkflowSession', { key: connection.key, ...request })}
        renderSession={session => <SessionPanel transport={transport} connection={connection} sessionId={session.id} session={session}
          label={sessionLabel} {...callbacks} />} />}
      {error && <p role="alert">{error}</p>}
    </div>
  </main>;
  return <main aria-label="工作流编辑" style={{ display: 'grid', gridTemplateColumns: '420px minmax(0, 1fr)', height: '100dvh' }}
    onKeyDown={event => { if (event.key === 'Escape') setEvents(list => [...list, 'escape']); }}>
    <div className="fixture-chat-cell" style={{ display: 'grid', gridTemplateRows: 'minmax(0, 1fr)', minHeight: 0, overflow: 'hidden' }}>
      <FeedbackContext.Provider value={() => undefined}>
        {connection && <SessionPanel transport={transport} connection={connection} sessionId={sessionId} label={sessionLabel}
          record={query.get('record') === '1'} beforeComposer={beforeComposer}
          transcriptEnd={asked && <div className="fixture-end" style={{ height: 160 }}>末尾插槽</div>} {...callbacks} />}
      </FeedbackContext.Provider>
    </div>
    <aside aria-label="宿主">
      <button type="button" onClick={() => setSessionId('seed-claude')}>换到 Claude 会话</button>
      <button type="button" onClick={() => setAsked(!asked)}>切换末尾插槽</button>
      <ol aria-label="组件事件">{events.map((item, index) => <li key={index}>{item}</li>)}</ol>
      {error && <p role="alert">{error}</p>}
    </aside>
  </main>;
}

installMobileShell();
createRoot(document.getElementById('root')!).render(<Fixture />);
