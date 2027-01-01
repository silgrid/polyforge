import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { LANE_AGENT_FILE, type LaneClient, type LaneRead, type LaneTrial, type Session, type ShareOrigin } from '@polyforge/contract';
import { Button, ConfirmActionDialog, DraftEditor, useConfirmAction } from '@polyforge/ui/kit/components';
import { useWorkflowCopy, WorkflowCopyBanner, WorkflowCopyContent } from '../index.ts';
import { WorkflowAgent } from './workflow-agent.tsx';
import type { OwnSettings } from './workflow-projects.tsx';

export type WorkflowEditorPlace = { copyId: string; title?: string; lastSavedName?: string };
export type WorkflowSessionRequest = { id: string };
export type EnsureWorkflowSession = (request: WorkflowSessionRequest) => Promise<Session>;
export type RegisterUnsaved = (part: { id: string; dirty: () => boolean }) => () => void;
export type RenderWorkflowSession = (session: Session, copyId: string, wiring: {
  onBusy: (busy: boolean) => void; onChanged?: () => void; onBeforeSend?: () => Promise<string | undefined>;
  statusTick: number; reopen: () => Promise<void>;
}) => ReactNode;

export function WorkflowEditor({
  copyId, title, origin, registerUnsaved, ensureSession, renderSession, sessionShare, onSessionShare,
  client, onSaved, onDiscarded, onBack, onRestart, onAskTrial, settings,
}: {
  copyId: string; title?: string; origin?: ShareOrigin; registerUnsaved: RegisterUnsaved;
  ensureSession?: EnsureWorkflowSession; renderSession?: RenderWorkflowSession; client?: LaneClient;
  sessionShare?: number; onSessionShare?: (share: number) => void;
  onSaved?: (read: LaneRead) => void; onDiscarded?: (error?: string) => void; onBack?: () => void;
  onRestart?: (nextCopyId: string) => void; onAskTrial?: (sessionId: string, trial: LaneTrial) => void; settings: OwnSettings;
}) {
  const [session, setSession] = useState<Session>();
  const [sessionBusy, setSessionBusy] = useState(false);
  const [statusTick, setStatusTick] = useState(0);
  const saveNote = useId();
  const copyDirtyRef = useRef(false);
  const sessionBusyRef = useRef(false);
  sessionBusyRef.current = sessionBusy;
  const discarding = useConfirmAction<true>();
  const restarting = useConfirmAction<true>();

  useEffect(() => {
    const offCopy = registerUnsaved({ id: 'workflow-copy', dirty: () => copyDirtyRef.current });
    const offSession = registerUnsaved({ id: 'workflow-session', dirty: () => sessionBusyRef.current });
    return () => {
      offCopy();
      offSession();
    };
  }, [registerUnsaved]);

  const state = useWorkflowCopy({
    client, copyId, busy: sessionBusy, origin,
    onDirty: dirty => { copyDirtyRef.current = dirty; }, onRunning: () => setStatusTick(value => value + 1),
    onSaved, onDiscarded, onBack, onRestart,
  });

  const fresh = Boolean(state.copy && !state.copy.lastSavedName);
  const dropLabel = fresh ? '丢弃' : '放弃修改';
  const locked = discarding.busy || restarting.busy || Boolean(state.conflict) || !client;
  const draft = { id: copyId, ...(fresh && { fresh: true as const }), ...(!state.dirty && { untouched: true as const }), ...(state.copy?.moved && { moved: true as const }) };

  return <>
    <DraftEditor draft={draft} builtin={Boolean(state.copy?.builtin)} origin={origin} kind="工作流"
      title={title || '编辑工作流'} untouchedLabel={fresh ? '还是空的' : '还没改动'} dropLabel={dropLabel}
      editing={state.editing} ready={Boolean(client && state.copy && !state.noSteps)} locked={locked}
      saveDropdown={Boolean(state.copy?.lastSavedName && state.dirty && !state.copy.moved && !state.invalidHeader)}
      saveChoice={state.saveChoice} saveDescribedBy={state.noSteps ? saveNote : undefined}
      statusTick={statusTick} mobileTabs={false} onBusyChange={setSessionBusy} onSession={setSession}
      reload={state.reload} onSave={state.save} onDrop={() => discarding.ask(true)} onRestart={() => restarting.ask(true)} onBack={onBack}
      ensureSession={ensureSession ? id => ensureSession({ id }) : undefined}
      renderSession={renderSession ? (row, wiring) => renderSession(row, copyId, {
        onBusy: wiring.onBusy,
        onChanged: wiring.onChanged,
        onBeforeSend: wiring.onBeforeSend,
        statusTick: wiring.statusTick ?? 0,
        reopen: wiring.reopen,
      }) : undefined}
      sessionShare={sessionShare} onSessionShare={onSessionShare}
      actions={<>{state.noSteps && <span id={saveNote} className="wf-muted">至少要有一个步骤</span>}
        <Button disabled={sessionBusy || locked || state.noSteps || state.invalidHeader || !state.copy}
          busy={state.trial.run?.busy} onClick={() => void state.startTrial()}>试跑</Button></>}
      banner={<WorkflowCopyBanner state={state} busy={sessionBusy} />}>
      {client ? <WorkflowCopyContent state={state} origin={origin} locked={sessionBusy || locked}
        onAskTrial={session && onAskTrial && (trial => onAskTrial(session.id, trial))}
        renderOwn={(files, edit, isLocked) =>
          <WorkflowAgent md={files[LANE_AGENT_FILE]} settings={settings} locked={isLocked} onChange={md => edit(LANE_AGENT_FILE, md)} />} />
        : <p className="wf-muted" role="status">副本编辑器不可用。</p>}
    </DraftEditor>
    <ConfirmActionDialog action={discarding} title={fresh ? '丢弃副本？' : '放弃修改？'} confirmLabel={dropLabel}
      points={[fresh ? '这份副本和它的会话都会删掉。' : '未保存的修改会删掉，已保存的不受影响。']} onConfirm={state.discard} />
    <ConfirmActionDialog action={restarting} title={`重新编辑「${state.copy?.lastSavedName ?? ''}」？`} confirmLabel="重新编辑"
      points={['未保存的修改会删掉，从当前使用的版本开始。']} onConfirm={state.restart} />
  </>;
}
