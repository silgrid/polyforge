import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText, type Harness, type Session } from '@polyforge/contract';

export type WorkflowEditorPlace = { copyId: string; title?: string; harness: Harness };
export type WorkflowSessionRequest = { workspace: string; project: string; profile?: string; id: string; harness: Harness };
export type EnsureWorkflowSession = (request: WorkflowSessionRequest) => Promise<Session>;
export type RenderWorkflowSession = (session: Session, copyId: string) => ReactNode;

/**
 * The workflow edit page shell: it opens the copy's session through the connection and puts the panel in the right
 * column through the app's slot, so the workflow packages never import the session package.
 */
export function WorkflowEditor({ copyId, title, harness, workspace, project, profile, ensureSession, renderSession, onBack }: {
  copyId: string; title?: string; harness: Harness; workspace: string; project: string; profile?: string;
  ensureSession?: EnsureWorkflowSession; renderSession?: RenderWorkflowSession; onBack?: () => void;
}) {
  const [state, setState] = useState<{ busy: boolean; session?: Session; error?: string }>({ busy: true });
  const ensure = useRef(ensureSession);
  useLayoutEffect(() => { ensure.current = ensureSession; });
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
  return <section className="wf-editor" aria-label="工作流编辑页">
    <header className="wf-editor-head">
      {onBack && <button type="button" className="wf-back" onClick={onBack}>‹ 工作流</button>}
      <h1>{title || '编辑工作流'}</h1>
      <span className="wf-pill">{copyId}</span>
    </header>
    <div className="wf-editor-body">
      <article className="wf-editor-main" aria-label="编辑内容" />
      <aside className="wf-editor-session" aria-label="工作流会话">
        {state.busy ? <p className="wf-muted" role="status">正在打开工作流会话…</p>
          : state.error ? <p className="wf-error" role="alert">{state.error}</p>
          : state.session && renderSession ? renderSession(state.session, copyId) : null}
      </aside>
    </div>
  </section>;
}
