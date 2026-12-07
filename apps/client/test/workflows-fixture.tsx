import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { installMobileShell } from '../src/renderer/mobile-shell.ts';
import { WorkflowsView } from '../src/renderer/WorkflowsView.tsx';
import { ToastHost } from '../src/renderer/ui/index.ts';
import '../src/renderer/style.css';
import '../src/renderer/app-shell.css';

// The 工作流 page on its own, as App mounts it (App.tsx `workflowsOpen`): the registered workspaces come from the shell, and
// the editor's conversation is the shell's session component, here a stand-in that opens the draft's session as App's
// AuthorChat does (POST /api/sessions) and whose one button plays an AI turn: the spec's fake host applies the next
// scripted patch (/__fixture/ai-turn) and the page hears of it as SessionPanel's onToolEnd.
const query = new URLSearchParams(location.search);
const workspaces = [{ path: '/workspace/polyforge', name: 'polyforge' }, { path: '/workspace/web', name: 'web' }];

function FixtureChat({ draftId, lane, onChange, opening }: { draftId: string; lane: string; onChange: () => void; opening?: string }) {
  const [sessionId, setSessionId] = useState<string>();
  useEffect(() => {
    void fetch('/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'workflow-author', draftId }) }).then(response => response.json()).then(row => setSessionId(row.sessionId));
  }, [draftId]);
  return <section className="fixture-chat" aria-label="工作流编辑对话" style={{ display: 'grid', alignContent: 'start', gap: 8, padding: 12 }}>
    {sessionId && <>
      <p>会话 {sessionId} · {lane}</p>
      {opening && <textarea aria-label="对话输入框" readOnly value={opening} rows={6} />}
      <button type="button" onClick={() => void fetch('/__fixture/ai-turn', { method: 'POST' }).then(onChange)}>假 AI 回合</button>
    </>}
  </section>;
}

function Fixture() {
  return <div className="app-shell" data-theme={query.get('theme') ?? 'light'} style={{ '--shell-rail-width': '224px' } as React.CSSProperties}>
    <div className="shell-rail"><div className="shell-brand">Polyforge</div></div>
    <header className="shell-topbar"><span>本机</span></header>
    <div className="shell-main"><div className="shell-center"><div className="shell-center-page">
      <WorkflowsView workspaces={query.get('empty') ? [] : workspaces} initialWorkspace="/workspace/polyforge"
        blocked={query.get('blocked') ?? undefined} onAddWorkspace={() => undefined}
        renderChat={({ draftId, lane, onChange, opening }) => <FixtureChat key={draftId} draftId={draftId} lane={lane} onChange={onChange} opening={opening} />} />
    </div></div></div>
    <ToastHost />
  </div>;
}

// As main.tsx does: a phone app (its user agent token) is known before the page renders.
installMobileShell();
createRoot(document.getElementById('root')!).render(<Fixture />);
