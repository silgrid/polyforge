import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { installMobileShell } from '@polyforge/ui/kit/browser';
import { WorkflowPage } from '../src/renderer/pages/WorkflowPage.tsx';
import type { WorkflowSessionRequest, WorkflowSessionStatus } from '../src/renderer/workflow-editor.tsx';
import { ToastHost } from '@polyforge/ui/kit/components';
import '../src/renderer/style.css';
import '../src/renderer/app-shell.css';
const query = new URLSearchParams(location.search);
const editCopy = query.get('edit') ?? undefined;
const ensureCalls: WorkflowSessionRequest[] = [];
(window as unknown as { __wfEnsureCalls?: WorkflowSessionRequest[] }).__wfEnsureCalls = ensureCalls;
const sessionStatus: WorkflowSessionStatus = { running: false, awaiting: false, background: 0 };
(window as unknown as { __wfSetSessionStatus?: (next: WorkflowSessionStatus) => void }).__wfSetSessionStatus = next => {
  Object.assign(sessionStatus, next);
};
function Fixture() {
  const [workspace, setWorkspace] = useState(query.get('workspace') ?? '/workspace/polyforge');
  (window as unknown as { __wfSetWorkspace?: (path: string) => void }).__wfSetWorkspace = setWorkspace;
  return <div className="app-shell" data-theme={query.get('theme') ?? 'light'} style={{ '--shell-rail-width': '224px' } as React.CSSProperties}>
    <div className="shell-rail"><div className="shell-brand">Polyforge</div></div>
    <header className="shell-topbar"><span>本机</span></header>
    <div className="shell-main"><div className="shell-center"><div className="shell-center-page">
      <WorkflowPage initialWorkspace={workspace} blocked={query.get('blocked') ?? undefined}
        initialEditor={editCopy ? { copyId: editCopy, title: '编辑工作流', harness: 'pi' } : undefined}
        ensureSession={async request => {
          ensureCalls.push(request);
          return { id: 'wf-session-1', title: '', cwd: `/workspace/.polyforge/workflows/_drafts/${request.id}`,
            harness: request.harness, archived: false, workspace: request.workspace, general: false, kind: 'workflow' };
        }}
        renderSession={(session, copyId) => <div data-session-slot={session.id} data-copy={copyId}>会话插槽 {session.id} {copyId}</div>}
        sessionStatus={async () => ({ ...sessionStatus })}
        addWorkspace={() => undefined} />
    </div></div></div>
    <ToastHost />
  </div>;
}

// As main.tsx does: a phone app (its user agent token) is known before the page renders.
installMobileShell();
createRoot(document.getElementById('root')!).render(<Fixture />);
