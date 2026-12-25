import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText, type Harness, type LaneClient, type LaneRead, type Session } from '@polyforge/contract';
import { WorkflowCopyEditor } from '@polyforge/ui';
import { SidebarResize } from '@polyforge/ui/kit/components';
import { registerRefreshParticipant } from './refresh-check.ts';

export type WorkflowEditorPlace = { copyId: string; title?: string; harness: Harness };
export type WorkflowSessionRequest = { id: string; harness: Harness };
export type EnsureWorkflowSession = (request: WorkflowSessionRequest) => Promise<Session>;
export type RenderWorkflowSession = (session: Session, copyId: string, onBusy: (busy: boolean) => void, statusTick?: number) => ReactNode;

const columnMin = 360;
/** The divider's grid column (workflow-view.css .wf-editor-divider). */
const dividerWidth = 17;

/**
 * The workflow edit page shell: it opens the copy's session through the connection and puts the panel in the left
 * column through the app's slot, so the workflow packages never import the session package. Without room for two
 * columns the session stands above the editor.
 */
export function WorkflowEditor({ copyId, title, harness, ensureSession, renderSession,
  sessionShare = .4, onSessionShare, client, onSaved, onDiscarded, onBack }: {
  copyId: string; title?: string; harness: Harness;
  ensureSession?: EnsureWorkflowSession; renderSession?: RenderWorkflowSession; client?: LaneClient;
  /** The session column's share of the two columns: 4 to 6 until the divider is dragged. */
  sessionShare?: number; onSessionShare?: (share: number) => void;
  onSaved?: (read: LaneRead) => void; onDiscarded?: () => void; onBack?: () => void;
}) {
  const [state, setState] = useState<{ busy: boolean; session?: Session; error?: string }>({ busy: true });
  const [sessionBusy, setSessionBusy] = useState(false);
  const [statusTick, setStatusTick] = useState(0);
  const copyDirtyRef = useRef(false);
  const sessionBusyRef = useRef(sessionBusy);
  const ensure = useRef(ensureSession);
  useLayoutEffect(() => { ensure.current = ensureSession; });
  sessionBusyRef.current = sessionBusy;
  useEffect(() => {
    const offCopy = registerRefreshParticipant({ id: 'workflow-copy', dirty: () => copyDirtyRef.current });
    const offSession = registerRefreshParticipant({ id: 'workflow-session', dirty: () => sessionBusyRef.current });
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!copyDirtyRef.current && !sessionBusyRef.current) return;
      event.preventDefault(); event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => { offCopy(); offSession(); window.removeEventListener('beforeunload', onBeforeUnload); };
  }, []);
  useEffect(() => {
    let active = true;
    setState({ busy: true });
    const open = ensure.current;
    if (!open) { setState({ busy: false, error: '工作流会话不可用。' }); return; }
    open({ id: copyId, harness }).then(session => {
      if (active) setState({ busy: false, session });
    }, error => {
      if (active) setState({ busy: false, error: errorText(error) });
    });
    return () => { active = false; };
  }, [copyId, harness]);
  const onSavedRef = useRef(onSaved); onSavedRef.current = onSaved;
  const onDiscardedRef = useRef(onDiscarded); onDiscardedRef.current = onDiscarded;
  const body = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  useLayoutEffect(() => {
    const measure = () => { const width = body.current!.clientWidth; if (width > 0) setRoom(width - dividerWidth); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body.current!);
    return () => observer.disconnect();
  }, []);
  const stacked = room < 2 * columnMin, widest = room - columnMin;
  const clampWidth = (width: number) => Math.round(Math.max(columnMin, Math.min(widest, width)));
  const sessionWidth = clampWidth(room * sessionShare);
  return <section className="wf-editor" aria-label="工作流编辑页">
    <header className="wf-editor-head">
      {onBack && <button type="button" className="wf-back" onClick={onBack}>‹ 工作流</button>}
      <h1>{title || '编辑工作流'}</h1>
      <span className="wf-pill">{copyId}</span>
    </header>
    <div ref={body} className="wf-editor-body" data-stacked={stacked || undefined}
      style={stacked ? undefined : { gridTemplateColumns: `${sessionWidth}px ${dividerWidth}px minmax(0, 1fr)` }}>
      <aside className="wf-editor-session" aria-label="工作流会话">
        {state.busy ? <p className="wf-muted" role="status">正在打开工作流会话…</p>
          : state.error ? <p className="wf-error" role="alert">{state.error}</p>
          : state.session && renderSession ? renderSession(state.session, copyId, setSessionBusy, statusTick) : null}
      </aside>
      {!stacked && <SidebarResize side="left" className="wf-editor-divider" label="调整会话宽度" width={sessionWidth} min={columnMin} max={widest}
        onResize={width => onSessionShare?.(clampWidth(width) / room)} />}
      <article className="wf-editor-main" aria-label="编辑内容">
        {client ? <WorkflowCopyEditor client={client} copyId={copyId} busy={sessionBusy}
          onDirty={dirty => { copyDirtyRef.current = dirty; }} onRunning={() => setStatusTick(value => value + 1)}
          onSaved={read => onSavedRef.current?.(read)} onDiscarded={() => onDiscardedRef.current?.()} />
          : <p className="wf-muted" role="status">副本编辑器不可用。</p>}
      </article>
    </div>
  </section>;
}
