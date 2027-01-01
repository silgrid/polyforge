import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { LANE_AGENT_FILE, errorText, type LaneClient, type LaneRead, type LaneTrial, type Session, type ShareOrigin } from '@polyforge/contract';
import { WorkflowCopyEditor } from '../index.ts';
import { BackIcon, Button, SplitEditor } from '@polyforge/ui/kit/components';
import { WorkflowAgent } from './workflow-agent.tsx';
import type { OwnSettings } from './workflow-projects.tsx';

export type WorkflowEditorPlace = { copyId: string; title?: string; lastSavedName?: string };
export type WorkflowSessionRequest = { id: string };
export type EnsureWorkflowSession = (request: WorkflowSessionRequest) => Promise<Session>;
export type RegisterUnsaved = (part: { id: string; dirty: () => boolean }) => () => void;
export type RenderWorkflowSession = (session: Session, copyId: string, wiring: { onBusy: (busy: boolean) => void; statusTick: number; reopen: () => Promise<void> }) => ReactNode;

export function WorkflowEditor({ copyId, title, origin, registerUnsaved, ensureSession, renderSession,
  sessionShare, onSessionShare, client, onSaved, onDiscarded, onBack, onRestart, onAskTrial, settings }: {
  copyId: string; title?: string; origin?: ShareOrigin; registerUnsaved: RegisterUnsaved;
  ensureSession?: EnsureWorkflowSession; renderSession?: RenderWorkflowSession; client?: LaneClient;
  sessionShare?: number; onSessionShare?: (share: number) => void;
  onSaved?: (read: LaneRead) => void; onDiscarded?: (error?: string) => void; onBack?: () => void; onRestart?: (nextCopyId: string) => void;
  onAskTrial?: (sessionId: string, trial: LaneTrial) => void; settings: OwnSettings;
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
  async function openSession() {
    const open = ensure.current;
    if (!open) return setState({ busy: false, error: '工作流会话不可用。' });
    try {
      const session = await open({ id: copyId });
      setState({ busy: false, session });
    } catch (error) {
      setState({ busy: false, error: errorText(error) });
    }
  }
  useEffect(() => { void openSession(); }, [copyId]);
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
          : state.session && renderSession ? renderSession(state.session, copyId, { onBusy: setSessionBusy, statusTick, reopen: openSession }) : null}
      </aside>}
      main={<article className="wf-editor-main" aria-label="编辑内容">
        {client ? <WorkflowCopyEditor client={client} copyId={copyId} busy={sessionBusy} origin={origin}
          onDirty={dirty => { copyDirtyRef.current = dirty; }} onRunning={() => setStatusTick(value => value + 1)}
          onSaved={read => onSavedRef.current?.(read)} onDiscarded={error => onDiscardedRef.current?.(error)}
          onBack={onBack} onRestart={onRestart}
          renderOwn={(files, edit, locked, ticket) => (
            <WorkflowAgent
              md={files[LANE_AGENT_FILE]}
              settings={settings}
              locked={locked}
              ticket={ticket}
              onChange={md => edit(LANE_AGENT_FILE, md)}
            />
          )}
          onAskTrial={session && onAskTrial && (trial => onAskTrial(session.id, trial))} />
          : <p className="wf-muted" role="status">副本编辑器不可用。</p>}
      </article>} />
  </section>;
}
