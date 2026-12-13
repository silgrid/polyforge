import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { installMobileShell } from '@polyforge/ui/kit/browser';
import { WorkflowPage } from '../src/renderer/pages/WorkflowPage.tsx';
import { ToastHost } from '@polyforge/ui/kit/components';
import '../src/renderer/style.css';
import '../src/renderer/app-shell.css';
const query = new URLSearchParams(location.search);
function Fixture() {
  const [prompt, show] = useState('');
  return <div className="app-shell" data-theme={query.get('theme') ?? 'light'} style={{ '--shell-rail-width': '224px' } as React.CSSProperties}>
    <div className="shell-rail"><div className="shell-brand">Polyforge</div></div>
    <header className="shell-topbar"><span>本机</span></header>
    <div className="shell-main"><div className="shell-center"><div className="shell-center-page">
      <WorkflowPage initialWorkspace="/workspace/polyforge" blocked={query.get('blocked') ?? undefined}
        addWorkspace={() => undefined} onImprove={(_, draft) => show(draft)} />
      {prompt && <textarea aria-label="对话输入框" value={prompt} readOnly />}
    </div></div></div>
    <ToastHost />
  </div>;
}

// As main.tsx does: a phone app (its user agent token) is known before the page renders.
installMobileShell();
createRoot(document.getElementById('root')!).render(<Fixture />);
