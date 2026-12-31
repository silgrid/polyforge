import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { LANE_AGENT_FILE, errorText, type Harness, type LaneClient, type LaneRead, type LaneTrial, type Session } from '@polyforge/contract';
import { WorkflowCopyEditor } from '../index.ts';
import { BackIcon, Button, SplitEditor } from '@polyforge/ui/kit/components';
import { WorkflowAgent } from './workflow-agent.tsx';
import type { OwnSettings } from './workflow-projects.tsx';

export type WorkflowEditorPlace = { copyId: string; title?: string; harness: Harness };
export type WorkflowSessionRequest = { id: string; harness: Harness };
export type EnsureWorkflowSession = (request: WorkflowSessionRequest) => Promise<Session>;
export type RegisterUnsaved = (part: { id: string; dirty: () => boolean }) => () => void;
export type RenderWorkflowSession = (session: Session, copyId: string, onBusy: (busy: boolean) => void, statusTick?: number) => ReactNode;

export function WorkflowEditor({ copyId, title, harness, registerUnsaved, ensureSession, renderSession,
  sessionShare, onSessionShare, client, onSaved, onDiscarded, onBack, onAskTrial, settings, projects }: {
  copyId: string; title?: string; harness: Harness; registerUnsaved: RegisterUnsaved;
  ensureSession?: EnsureWorkflowSession; renderSession?: RenderWorkflowSession; client?: LaneClient;
  sessionShare?: number; onSessionShare?: (share: number) => void;
  onSaved?: (read: LaneRead) => void; onDiscarded?: () => void; onBack?: () => void;
  onAskTrial?: (sessionId: string, trial: LaneTrial) => void; settings: OwnSettings; projects?: ReactNode;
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
  return <section className="wf-editor" aria-label="工作流编辑页">
    <header className="wf-editor-head">
      {onBack && <Button kind="plain" className="wf-back" icon={<BackIcon />} onClick={onBack}>返回列表</Button>}
      <h1>{title || '编辑工作流'}</h1>
      <span className="pf-tag">{copyId}</span>
    </header>
    <SplitEditor className="wf-editor-body" share={sessionShare} onShare={onSessionShare}
      session={<aside className="wf-editor-session" aria-label="工作流会话">
        {state.busy ? <p className="wf-muted" role="status">正在打开工作流会话…</p>
          : state.error ? <p className="wf-error" role="alert">{state.error}</p>
          : state.session && renderSession ? renderSession(state.session, copyId, setSessionBusy, statusTick) : null}
      </aside>}
      main={<article className="wf-editor-main" aria-label="编辑内容">
        {client ? <WorkflowCopyEditor client={client} copyId={copyId} busy={sessionBusy}
          onDirty={dirty => { copyDirtyRef.current = dirty; }} onRunning={() => setStatusTick(value => value + 1)}
          onSaved={read => onSavedRef.current?.(read)} onDiscarded={() => onDiscardedRef.current?.()}
          renderOwn={(files, edit, locked) => <>
            <WorkflowAgent md={files[LANE_AGENT_FILE]} settings={settings} locked={locked} onChange={md => edit(LANE_AGENT_FILE, md)} />{projects}</>}
          onAskTrial={session && onAskTrial && (trial => onAskTrial(session.id, trial))} />
          : <p className="wf-muted" role="status">副本编辑器不可用。</p>}
      </article>} />
  </section>;
}
