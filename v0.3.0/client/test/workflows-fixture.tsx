import { createRoot } from 'react-dom/client';
import { WorkflowsView } from '../src/renderer/WorkflowsView.tsx';
import { ToastHost } from '../src/renderer/ui/index.ts';
import '../src/renderer/style.css';
import '../src/renderer/app-shell.css';

// The 工作流 page on its own, as App mounts it (App.tsx `workflowsOpen`): the registered workspaces come from the shell, and
// the editor's conversation is the shell's session component, here a stand-in whose one button plays an AI turn: the spec's
// fake host applies the next scripted patch (/__fixture/ai-turn) and the page hears of it as SessionPanel's onToolEnd.
const query = new URLSearchParams(location.search);
const workspaces = [{ path: '/workspace/polyforge', name: 'polyforge' }, { path: '/workspace/web', name: 'web' }];

function Fixture() {
  return <div className="app-shell" data-theme={query.get('theme') ?? 'light'} style={{ '--shell-rail-width': '224px' } as React.CSSProperties}>
    <div className="shell-rail"><div className="shell-brand">Polyforge</div></div>
    <header className="shell-topbar"><span>本机</span><span className="shell-crumbs">Polyforge / 工作流</span></header>
    <div className="shell-main"><div className="shell-center"><div className="shell-center-page">
      <WorkflowsView workspaces={query.get('empty') ? [] : workspaces} initialWorkspace="/workspace/polyforge"
        blocked={query.get('blocked') ?? undefined} onAddWorkspace={() => undefined}
        renderChat={({ sessionId, lane, onChange }) => <section className="fixture-chat" aria-label="工作流编辑对话"
          style={{ display: 'grid', alignContent: 'start', gap: 8, padding: 12 }}>
          <p>会话 {sessionId} · {lane}</p>
          <button type="button" onClick={() => void fetch('/__fixture/ai-turn', { method: 'POST' }).then(onChange)}>假 AI 回合</button>
        </section>} />
    </div></div></div>
    <ToastHost />
  </div>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
