import { useState } from 'react';
import type {
  Agent,
  AgentListener,
  AgentListenerRow,
  AgentListeners as AgentListenersState,
  Workspace,
} from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';
import {
  Button,
  ConfirmActionDialog,
  ErrorDetail,
  InlineSwitch,
  toast,
  useAction,
  useConfirmAction,
} from '@polyforge/ui/kit/components';
import type { SettingsHarnessDefaults } from '../../../models/index.ts';
import { directoryLabel, projectName, removedWorkspaceLabel } from '../../model/session-groups.ts';
import { onlyProject } from '../ProjectRows.tsx';
import { AgentListenerDialog } from './AgentListenerDialog.tsx';
import { defaultsFor } from './AgentPicks.tsx';

function toSaved(rows: readonly AgentListenerRow[]): AgentListener[] {
  return rows.map(({ id, topic, workspace, project, text, allowDispatch, paused }) => ({
    id,
    topic,
    workspace,
    ...(project && { project }),
    text,
    ...(allowDispatch && { allowDispatch: true }),
    ...(paused && { paused: true }),
  }));
}

function placeText(listener: AgentListenerRow, workspaces: readonly Workspace[], onDuty: boolean) {
  const workspace = workspaces.find(item => item.path === listener.workspace);
  if (!workspace) {
    const base = `${directoryLabel(listener.workspace)}（${removedWorkspaceLabel}）`;
    return !onDuty && listener.project ? `${base} · ${projectName(listener.project)}` : base;
  }
  if (onDuty) return workspace.name;
  const project = listener.project || onlyProject(workspace);
  return project ? `${workspace.name} · ${projectName(project)}` : workspace.name;
}

function listenerWhatLine(listener: AgentListenerRow) {
  return listener.text.split('\n', 1)[0] ?? '';
}

export function AgentListeners({
  agent,
  entry,
  workspaces,
  sessionDefaults,
  onRefresh,
  onSave,
}: {
  agent: Agent;
  entry?: AgentListenersState;
  workspaces: Workspace[];
  sessionDefaults?: readonly SettingsHarnessDefaults[];
  onRefresh: () => void;
  onSave: (on: boolean, listeners: AgentListener[]) => Promise<unknown>;
}) {
  const on = entry?.on ?? false;
  const rows = entry?.listeners ?? [];
  const onDuty = Boolean(agent.onDuty);
  const [dialog, setDialog] = useState<{ mode: 'add' } | { mode: 'edit'; listener: AgentListenerRow }>();
  const removing = useConfirmAction<AgentListenerRow>();
  const pausing = useAction();
  const retrying = useAction();

  const effectiveAccess = agent.access ?? defaultsFor(agent.models, sessionDefaults)?.permission?.requested.id;
  const askWarn = effectiveAccess === 'ask';
  const isReadOnly = effectiveAccess === 'look';
  const switchDesc = onDuty
    ? '收到监听的 topic 事件时，逐条发给正在值守的会话。'
    : '收到监听的 topic 事件时，自动开会话处理（最多同时 3 个）。';

  function togglePause(target: AgentListenerRow) {
    const nextRows = toSaved(rows).map(row => {
      if (row.id !== target.id) return row;
      const { paused, ...rest } = row;
      return paused ? rest : { ...rest, paused: true as const };
    });
    void pausing.run(() => onSave(on, nextRows), { key: target.id });
  }

  async function saveListener(listener: AgentListener) {
    const saved = toSaved(rows);
    const exists = saved.some(row => row.id === listener.id);
    const nextRows = exists
      ? saved.map(row => row.id === listener.id ? listener : row)
      : [...saved, listener];
    await onSave(on, nextRows);
    setDialog(undefined);
  }

  function retryPending(eventId: string, listenerId: string) {
    void retrying.run(async () => {
      await hostJson(
        `/api/events/${encodeURIComponent(eventId)}/deliveries/${encodeURIComponent(listenerId)}/retry`,
        { method: 'POST', body: {} },
      );
      toast('已重新排队送出。');
      onRefresh();
    }, { key: `${eventId}:${listenerId}` });
  }

  const removeSubject = removing.subject;
  const removePoints = removeSubject ? [
    `「${removeSubject.topic} · ${placeText(removeSubject, workspaces, onDuty)}」会从监听列表里删掉。`,
    '已经开过的会话不受影响。',
  ] : [];

  return <>
    <InlineSwitch
      className="agents-share"
      label="监听"
      description={switchDesc}
      checked={on}
      onChange={async next => { await onSave(next, toSaved(rows)); }}
    />
    {on && <div className="agents-timer-block">
      {askWarn && <p className="agents-timer-note" data-tone="amber" role="status">
        权限是「每件事先问」：收到事件后没人点确认，它会停在那里等。
      </p>}
      {onDuty && <p className="agents-timer-note">
        长期值守已开：事件会逐条发给正在值守的会话，不另开新的。
      </p>}
      {!isReadOnly && <p className="agents-timer-note" data-tone="amber">
        它收到事件后可以自己改文件、跑命令；每条监听里的「允许直接派发」只管它能不能派发给别的智能体和工作流。
      </p>}
      {pausing.error && <ErrorDetail className="desktop-form-error">{pausing.error}</ErrorDetail>}
      {retrying.error && <ErrorDetail className="desktop-form-error">{retrying.error}</ErrorDetail>}
      {rows.length > 0 ? <ol className="agents-timers" aria-label="监听列表">
        {rows.map(listener => {
          const retryable = (listener.pending ?? []).filter(item => item.notifiedFailed);
          return <li key={listener.id} data-paused={listener.paused ? 'true' : undefined}>
            <p className="agents-timer-main">
              <code className="agents-listener-topic">{listener.topic}</code>
              <span>{placeText(listener, workspaces, onDuty)}</span>
              {listener.allowDispatch && <span className="pf-tag" data-tone="blue">允许直接派发</span>}
              {listener.paused && <span className="pf-tag">已暂停</span>}
              {(listener.pendingCount ?? 0) > 0 && <span className="pf-tag" data-tone="amber">未消费 {listener.pendingCount}</span>}
              {(listener.failedCount ?? 0) > 0 && <span className="pf-tag" data-tone="red">失败 {listener.failedCount}</span>}
            </p>
            <p className="agents-timer-what">{listenerWhatLine(listener)}</p>
            {listener.lastError && <p className="agents-listener-error">最近失败：{listener.lastError}</p>}
            {retryable.length > 0 && <div className="agents-listener-retries">
              {retryable.map(item => {
                const key = `${item.eventId}:${listener.id}`;
                return <div key={item.eventId} className="agents-listener-retry-row">
                  <span>{item.title}</span>
                  <Button
                    size="small"
                    busy={retrying.active === key}
                    disabled={retrying.busy}
                    onClick={() => retryPending(item.eventId, listener.id)}
                  >
                    再送一次
                  </Button>
                </div>;
              })}
            </div>}
            <div className="agents-timer-ops">
              <Button
                kind="plain"
                size="small"
                busy={pausing.active === listener.id}
                disabled={pausing.busy}
                onClick={() => togglePause(listener)}
              >
                {listener.paused ? '恢复' : '暂停'}
              </Button>
              <Button kind="plain" size="small" onClick={() => setDialog({ mode: 'edit', listener })}>改</Button>
              <Button kind="plain" size="small" onClick={() => removing.ask(listener)}>删</Button>
            </div>
          </li>;
        })}
      </ol> : <p className="agents-timer-empty">还没设监听。</p>}
      <Button kind="plain" size="small" className="agents-add" onClick={() => setDialog({ mode: 'add' })}>＋ 加一条监听</Button>
    </div>}
    {dialog && <AgentListenerDialog
      agent={agent}
      initial={dialog.mode === 'edit' ? dialog.listener : undefined}
      existingTopics={rows.map(row => row.topic)}
      isReadOnly={isReadOnly}
      workspaces={workspaces}
      onClose={() => setDialog(undefined)}
      onSubmit={saveListener}
    />}
    <ConfirmActionDialog
      action={removing}
      title="删掉这条监听？"
      confirmLabel="删掉"
      result="已删掉监听。"
      points={removePoints}
      onConfirm={async target => {
        await onSave(on, toSaved(rows.filter(row => row.id !== target.id)));
      }}
    />
  </>;
}
