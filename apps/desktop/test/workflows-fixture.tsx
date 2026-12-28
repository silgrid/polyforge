import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { installMobileShell } from '@polyforge/ui/kit/browser';
import { WorkflowPage, type WorkflowSessionRequest } from '@polyforge/ui/workflow/page';
import { pageLanes } from '../src/renderer/lanes.ts';
import { prepareRefresh, registerRefreshParticipant } from '../src/renderer/refresh-check.ts';
import { ToastHost } from '@polyforge/ui/kit/components';
import { FixturePageState, useFixtureWorkspaces } from './fixture-workspaces.ts';
import '../src/renderer/style.css';
import '../src/renderer/app-shell.css';
const query = new URLSearchParams(location.search);
const ensureCalls: WorkflowSessionRequest[] = [];
const composerUpdates: { sessionId: string; draft: string }[] = [];
(window as unknown as { __wfEnsureCalls?: WorkflowSessionRequest[] }).__wfEnsureCalls = ensureCalls;
(window as unknown as { __wfComposerUpdates?: { sessionId: string; draft: string }[] }).__wfComposerUpdates = composerUpdates;
type SessionStatus = { running?: boolean; awaiting?: boolean; background?: number };
const sessionStatus: SessionStatus = { running: false, awaiting: false, background: 0 }; let statusReads = 0;
let sessionEvent: (kind: 'activity' | 'settled') => void = () => {};
const w = window as unknown as {
  __wfSetSessionStatus?: (next: SessionStatus) => void; __wfSessionEvent?: (kind: 'activity' | 'settled') => void;
  __wfStatusReads?: () => number; __wfEnsureCalls?: WorkflowSessionRequest[]; __wfPrepareRefresh?: () => ReturnType<typeof prepareRefresh>;
};
w.__wfSetSessionStatus = next => { Object.assign(sessionStatus, { running: false, awaiting: false, background: 0 }, next); };
w.__wfSessionEvent = kind => sessionEvent(kind); w.__wfStatusReads = () => statusReads; w.__wfPrepareRefresh = () => prepareRefresh();
function FixtureSession({ copyId, onBusy, draft, tick }: { copyId: string; onBusy: (busy: boolean) => void; draft: string; tick?: number }) {
  useEffect(() => {
    const read = () => { statusReads++; onBusy(Boolean(sessionStatus.running || sessionStatus.awaiting || (sessionStatus.background ?? 0) > 0)); };
    const handlers = { activity: read, settled: read };
    sessionEvent = kind => handlers[kind]();
    read();
    return () => { sessionEvent = () => {}; };
  }, [onBusy, tick]);
  return <div data-session-slot="wf-session-1" data-copy={copyId}>
    <span>会话插槽 wf-session-1 {copyId}</span>
    <textarea aria-label="消息" readOnly value={draft}/></div>;
}
function Fixture() {
  const drafts = useRef<Record<string, string>>({});
  const [composers, setComposers] = useState<Record<string, string>>({});
  const [sessionShare, setSessionShare] = useState<number>();
  const workspaces = useFixtureWorkspaces(!query.get('blocked'));
  function addToDraft(sessionId: string, text: string) {
    const current = drafts.current[sessionId] ?? '';
    const draft = current.trim() ? `${current}\n\n${text}` : text;
    drafts.current = { ...drafts.current, [sessionId]: draft };
    composerUpdates.push({ sessionId, draft });
    setComposers(drafts.current);
  }
  return <div className="app-shell" data-theme={query.get('theme') ?? 'light'} style={{ '--shell-rail-width': '224px' } as React.CSSProperties}>
    <div className="shell-rail"><div className="shell-brand">Polyforge</div></div>
    <header className="shell-topbar"><span>本机</span></header>
    <div className="shell-main"><div className="shell-center"><div className="shell-center-page">
      <WorkflowPage lanes={pageLanes} registerUnsaved={registerRefreshParticipant} workspaces={workspaces} blocked={query.get('blocked') ?? undefined}
        onOpenProjectSettings={target => { (window as unknown as { __wfOpenProject?: unknown }).__wfOpenProject = target; }}
        ensureSession={async request => {
          ensureCalls.push(request);
          return { id: 'wf-session-1', title: '', cwd: `/data/custom-workflows/_drafts/${request.id}`,
            harness: request.harness, archived: false, workspace: null, general: false, kind: 'workflow' };
        }}
        addToDraft={addToDraft} sessionShare={sessionShare} onSessionShare={setSessionShare}
        renderSession={(_session, copyId, onBusy, tick) => <FixtureSession copyId={copyId} onBusy={onBusy} draft={composers['wf-session-1'] ?? ''} tick={tick} />} />
    </div></div></div>
    <ToastHost />
  </div>;
}

// As main.tsx does: a phone app (its user agent token) is known before the page renders.
installMobileShell();
createRoot(document.getElementById('root')!).render(<FixturePageState><Fixture /></FixturePageState>);
