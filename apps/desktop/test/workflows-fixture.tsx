import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { installMobileShell } from '@polyforge/ui/kit/browser';
import type { ComposerState } from '@polyforge/ui/session/pane';
import { WorkflowPage } from '../src/renderer/pages/WorkflowPage.tsx';
import type { WorkflowSessionRequest, WorkflowSessionStatus } from '../src/renderer/workflow-editor.tsx';
import { ToastHost } from '@polyforge/ui/kit/components';
import '../src/renderer/style.css';
import '../src/renderer/app-shell.css';
const query = new URLSearchParams(location.search);
const editCopy = query.get('edit') ?? undefined;
const ensureCalls: WorkflowSessionRequest[] = [];
const composerUpdates: { sessionId: string; draft: string }[] = [];
(window as unknown as { __wfEnsureCalls?: WorkflowSessionRequest[] }).__wfEnsureCalls = ensureCalls;
const sessionStatus: WorkflowSessionStatus = { running: false, awaiting: false, background: 0 };
(window as unknown as { __wfSetSessionStatus?: (next: WorkflowSessionStatus) => void }).__wfSetSessionStatus = next => {
  Object.assign(sessionStatus, next);
};
(window as unknown as { __wfComposerUpdates?: { sessionId: string; draft: string }[] }).__wfComposerUpdates = composerUpdates;
function Fixture() {
  const [workspace, setWorkspace] = useState(query.get('workspace') ?? '/workspace/polyforge');
  (window as unknown as { __wfSetWorkspace?: (path: string) => void }).__wfSetWorkspace = setWorkspace;
  const drafts = useRef<Record<string, string>>({});
  const [composers, setComposers] = useState<Record<string, string>>({});
  function updateComposer(sessionId: string, update: (current: ComposerState) => ComposerState) {
    const previous = { draft: drafts.current[sessionId] ?? '', attachments: [], references: [] };
    const next = update(previous);
    drafts.current = { ...drafts.current, [sessionId]: next.draft };
    composerUpdates.push({ sessionId, draft: next.draft });
    setComposers(drafts.current);
  }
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
        updateComposer={updateComposer}
        sessionStatus={async () => ({ ...sessionStatus })}
        renderSession={(session, copyId) => <div data-session-slot={session.id} data-copy={copyId}>
          <span>会话插槽 {session.id} {copyId}</span>
          <textarea aria-label="消息" readOnly value={composers[session.id] ?? ''}/></div>}
        addWorkspace={() => undefined} />
    </div></div></div>
    <ToastHost />
  </div>;
}

// As main.tsx does: a phone app (its user agent token) is known before the page renders.
installMobileShell();
createRoot(document.getElementById('root')!).render(<Fixture />);
// carries: apps/desktop/src/renderer/pages/WorkflowPage.tsx, apps/desktop/src/renderer/workflow-*.tsx, apps/desktop/src/renderer/workflow-analysis.tsx, apps/desktop/src/renderer/lane-analysis-client.ts, packages/ui/src/workflow/**
