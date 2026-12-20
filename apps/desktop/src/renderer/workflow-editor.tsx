import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText, type Harness, type LaneClient, type LaneRead, type Session } from '@polyforge/contract';
import { WorkflowCopyEditor } from '@polyforge/ui';

export type WorkflowEditorPlace = { copyId: string; title?: string; harness: Harness };
export type WorkflowSessionRequest = { workspace: string; project: string; profile?: string; id: string; harness: Harness };
export type EnsureWorkflowSession = (request: WorkflowSessionRequest) => Promise<Session>;
export type RenderWorkflowSession = (session: Session, copyId: string) => ReactNode;
export type WorkflowSessionStatus = { running?: boolean; awaiting?: boolean; background?: number };
export type PollWorkflowSessionStatus = (sessionId: string) => Promise<WorkflowSessionStatus>;

/**
 * The workflow edit page shell: it opens the copy's session through the connection and puts the panel in the right
 * column through the app's slot, so the workflow packages never import the session package.
 */
export function WorkflowEditor({ copyId, title, harness, workspace, project, profile, ensureSession, renderSession,
  client, sessionStatus, onSaved, onDiscarded, onBack }: {
  copyId: string; title?: string; harness: Harness; workspace: string; project: string; profile?: string;
  ensureSession?: EnsureWorkflowSession; renderSession?: RenderWorkflowSession;
  client?: LaneClient; sessionStatus?: PollWorkflowSessionStatus;
  onSaved?: (read: LaneRead) => void; onDiscarded?: () => void; onBack?: () => void;
}) {
  const [state, setState] = useState<{ busy: boolean; session?: Session; error?: string }>({ busy: true });
  const [sessionBusy, setSessionBusy] = useState(false);
  const ensure = useRef(ensureSession);
  useLayoutEffect(() => { ensure.current = ensureSession; });
  const pollStatus = useRef(sessionStatus);
  useLayoutEffect(() => { pollStatus.current = sessionStatus; });
  useEffect(() => {
    let active = true;
    setState({ busy: true });
    const open = ensure.current;
    if (!open) { setState({ busy: false, error: '工作流会话不可用。' }); return; }
    open({ workspace, project, ...(profile ? { profile } : {}), id: copyId, harness }).then(session => {
      if (active) setState({ busy: false, session });
    }, error => {
      if (active) setState({ busy: false, error: errorText(error) });
    });
    return () => { active = false; };
  }, [workspace, project, profile, copyId, harness]);
  useEffect(() => {
    const session = state.session;
    if (!session) { setSessionBusy(false); return; }
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const status = pollStatus.current;
        if (!status) { if (active) setSessionBusy(false); return; }
        const value = await status(session.id);
        if (!active) return;
        setSessionBusy(Boolean(value.running || value.awaiting || (value.background ?? 0) > 0));
      } catch { if (active) setSessionBusy(false); }
      if (active) timer = setTimeout(() => void poll(), 800);
    };
    void poll();
    return () => { active = false; if (timer !== undefined) clearTimeout(timer); };
  }, [state.session]);
  const onSavedRef = useRef(onSaved); onSavedRef.current = onSaved;
  const onDiscardedRef = useRef(onDiscarded); onDiscardedRef.current = onDiscarded;
  return <section className="wf-editor" aria-label="工作流编辑页">
    <header className="wf-editor-head">
      {onBack && <button type="button" className="wf-back" onClick={onBack}>‹ 工作流</button>}
      <h1>{title || '编辑工作流'}</h1>
      <span className="wf-pill">{copyId}</span>
    </header>
    <div className="wf-editor-body">
      <article className="wf-editor-main" aria-label="编辑内容">
        {client ? <WorkflowCopyEditor client={client} copyId={copyId} busy={sessionBusy}
          onSaved={read => onSavedRef.current?.(read)} onDiscarded={() => onDiscardedRef.current?.()} />
          : <p className="wf-muted" role="status">副本编辑器不可用。</p>}
      </article>
      <aside className="wf-editor-session" aria-label="工作流会话">
        {state.busy ? <p className="wf-muted" role="status">正在打开工作流会话…</p>
          : state.error ? <p className="wf-error" role="alert">{state.error}</p>
          : state.session && renderSession ? renderSession(state.session, copyId) : null}
      </aside>
    </div>
  </section>;
}
