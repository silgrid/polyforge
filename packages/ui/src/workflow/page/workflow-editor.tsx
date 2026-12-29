import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText, type Harness, type LaneClient, type LaneRead, type LaneTrial, type Session } from '@polyforge/contract';
import { WorkflowCopyEditor } from '../index.ts';
import { BackIcon, Button, SidebarResize } from '@polyforge/ui/kit/components';

export type WorkflowEditorPlace = { copyId: string; title?: string; harness: Harness };
export type WorkflowSessionRequest = { id: string; harness: Harness };
export type EnsureWorkflowSession = (request: WorkflowSessionRequest) => Promise<Session>;
export type RegisterUnsaved = (part: { id: string; dirty: () => boolean }) => () => void;
export type RenderWorkflowSession = (session: Session, copyId: string, onBusy: (busy: boolean) => void, statusTick?: number) => ReactNode;

const columnMin = 360;
const dividerWidth = 17;

export function WorkflowEditor({ copyId, title, harness, registerUnsaved, ensureSession, renderSession,
  sessionShare = .4, onSessionShare, client, onSaved, onDiscarded, onBack, onAskTrial }: {
  copyId: string; title?: string; harness: Harness; registerUnsaved: RegisterUnsaved;
  ensureSession?: EnsureWorkflowSession; renderSession?: RenderWorkflowSession; client?: LaneClient;
  sessionShare?: number; onSessionShare?: (share: number) => void;
  onSaved?: (read: LaneRead) => void; onDiscarded?: () => void; onBack?: () => void;
  onAskTrial?: (sessionId: string, trial: LaneTrial) => void;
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
    const offCopy = registerUnsaved({ id: 'workflow-copy', dirty: () => copyDirtyRef.current });
    const offSession = registerUnsaved({ id: 'workflow-session', dirty: () => sessionBusyRef.current });
    return () => { offCopy(); offSession(); };
  }, [registerUnsaved]);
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
  const session = state.session;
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
      {onBack && <Button kind="plain" className="wf-back" icon={<BackIcon />} onClick={onBack}>返回列表</Button>}
      <h1>{title || '编辑工作流'}</h1>
      <span className="pf-tag">{copyId}</span>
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
          onSaved={read => onSavedRef.current?.(read)} onDiscarded={() => onDiscardedRef.current?.()}
          onAskTrial={session && onAskTrial && (trial => onAskTrial(session.id, trial))} />
          : <p className="wf-muted" role="status">副本编辑器不可用。</p>}
      </article>
    </div>
  </section>;
}
