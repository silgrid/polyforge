import { useRef, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type {
  Agent,
  AgentListener,
  AgentListenerRow,
  AgentListeners as AgentListenersState,
  Workspace,
} from '@polyforge/contract';
import { retryEventDelivery } from '@polyforge/ui/kit/browser';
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
import { AgentListenerDialog } from './AgentListenerDialog.tsx';
import { defaultsFor } from './AgentPicks.tsx';
import { agentPlaceText } from './AgentPlaceFields.tsx';

type ListenerDraft = { on: boolean; listeners: AgentListener[] };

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

function mergeRows(base: readonly AgentListenerRow[], pending: readonly AgentListener[]): AgentListenerRow[] {
  const byId = new Map(base.map(row => [row.id, row]));
  return pending.map(item => {
    const prev = byId.get(item.id);
    return {
      ...item,
      ...(prev?.pendingCount !== undefined && { pendingCount: prev.pendingCount }),
      ...(prev?.pending !== undefined && { pending: prev.pending }),
      ...(prev?.failedCount !== undefined && { failedCount: prev.failedCount }),
      ...(prev?.lastError !== undefined && { lastError: prev.lastError }),
    };
  });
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
  const serverOn = entry?.on ?? false;
  const serverRows = entry?.listeners ?? [];
  const onDuty = Boolean(agent.onDuty);
  const [dialog, setDialog] = useState<{ mode: 'add' } | { mode: 'edit'; listener: AgentListenerRow }>();
  const [pendingState, setPendingState] = useState<ListenerDraft>();
  const [busyKey, setBusyKey] = useState<string>();
  const [saveError, setSaveError] = useState<string>();
  const pendingRef = useRef<ListenerDraft | undefined>(undefined);
  const chainRef = useRef<Promise<unknown>>(Promise.resolve());
  const inFlightRef = useRef(0);
  const removing = useConfirmAction<AgentListenerRow>();
  const retrying = useAction();

  const on = pendingState ? pendingState.on : serverOn;
  const rows = pendingState ? mergeRows(serverRows, pendingState.listeners) : serverRows;
  const effectiveAccess = agent.access ?? defaultsFor(agent.models, sessionDefaults)?.permission?.requested.id;
  const askWarn = effectiveAccess === 'ask';
  const isReadOnly = effectiveAccess === 'look';
  const switchDesc = onDuty
    ? '收到监听的 topic 事件时，逐条发给正在值守的会话。'
    : '收到监听的 topic 事件时，自动开会话处理（最多同时 3 个）。';

  function enqueue(transform: (current: ListenerDraft) => ListenerDraft, key?: string): Promise<void> {
    const base = pendingRef.current ?? { on: serverOn, listeners: toSaved(serverRows) };
    const next = transform(base);
    pendingRef.current = next;
    setPendingState(next);
    setSaveError(undefined);
    if (key) setBusyKey(key);
    inFlightRef.current += 1;

    const run = chainRef.current.catch(() => undefined).then(async () => {
      try {
        await onSave(next.on, next.listeners);
      } catch (caught) {
        setSaveError(errorText(caught));
        throw caught;
      } finally {
        inFlightRef.current -= 1;
        if (inFlightRef.current === 0) {
          pendingRef.current = undefined;
          setPendingState(undefined);
          setBusyKey(undefined);
        }
      }
    });
    chainRef.current = run.catch(() => undefined);
    return run;
  }

  function togglePause(target: AgentListenerRow) {
    void enqueue(current => ({
      on: current.on,
      listeners: current.listeners.map(row => {
        if (row.id !== target.id) return row;
        const { paused, ...rest } = row;
        return paused ? rest : { ...rest, paused: true as const };
      }),
    }), target.id).catch(() => {});
  }

  async function saveListener(listener: AgentListener) {
    await enqueue(current => {
      const exists = current.listeners.some(row => row.id === listener.id);
      return {
        on: current.on,
        listeners: exists
          ? current.listeners.map(row => row.id === listener.id ? listener : row)
          : [...current.listeners, listener],
      };
    });
    setDialog(undefined);
  }

  function retryPending(eventId: string, listenerId: string) {
    void retrying.run(async () => {
      await retryEventDelivery(eventId, listenerId);
      toast('已重新排队送出。');
      onRefresh();
    }, { key: `${eventId}:${listenerId}` });
  }

  const removeSubject = removing.subject;
  const removePoints = removeSubject ? [
    `「${removeSubject.topic} · ${agentPlaceText(removeSubject, workspaces, onDuty)}」会从监听列表里删除。`,
    '已经开过的会话不受影响。',
  ] : [];

  return <>
    <InlineSwitch
      className="agents-share"
      label="监听"
      description={switchDesc}
      checked={on}
      onChange={next => enqueue(current => ({ on: next, listeners: current.listeners }))}
    />
    {on && <div className="agents-timer-block">
      {askWarn && <p className="agents-timer-note" data-tone="amber" role="status">
        权限是「按需确认」：收到事件后没人点确认，它会停在那里等。
      </p>}
      {onDuty && <p className="agents-timer-note">
        长期值守已开：事件会逐条发给正在值守的会话，不另开新的。
      </p>}
      {!isReadOnly && <p className="agents-timer-note" data-tone="amber">
        它收到事件后可以自己改文件、跑命令；每条监听里的「允许直接派发」只管它能不能派发给别的智能体和工作流。
      </p>}
      {saveError && <ErrorDetail className="desktop-form-error">{saveError}</ErrorDetail>}
      {retrying.error && <ErrorDetail className="desktop-form-error">{retrying.error}</ErrorDetail>}
      {rows.length > 0 ? <ol className="agents-timers" aria-label="监听列表">
        {rows.map(listener => {
          const retryable = (listener.pending ?? []).filter(item => item.notifiedFailed);
          return <li key={listener.id} data-paused={listener.paused ? 'true' : undefined}>
            <p className="agents-timer-main">
              <code className="agents-listener-topic">{listener.topic}</code>
              <span>{agentPlaceText(listener, workspaces, onDuty)}</span>
              {listener.allowDispatch && <span className="pf-tag" data-tone="blue">允许直接派发</span>}
              {listener.paused && <span className="pf-tag">已暂停</span>}
              {(listener.pendingCount ?? 0) > 0 && <span className="pf-tag" data-tone="amber">未消费 {listener.pendingCount}</span>}
              {(listener.failedCount ?? 0) > 0 && <span className="pf-tag" data-tone="red">失败 {listener.failedCount}</span>}
            </p>
            <p className="agents-timer-what">{listener.text.split('\n', 1)[0] ?? ''}</p>
            {listener.lastError && <p className="agents-listener-error">最近失败：{listener.lastError}</p>}
            {retryable.length > 0 && <div className="agents-listener-retries">
              {retryable.map(item => {
                const key = `${item.eventId}:${listener.id}`;
                return <div key={item.eventId} className="agents-listener-retry-row">
                  <span>{item.title}</span>
                  <Button size="small" busy={retrying.active === key} disabled={retrying.busy}
                    onClick={() => retryPending(item.eventId, listener.id)}>再送一次</Button>
                </div>;
              })}
            </div>}
            <div className="agents-timer-ops">
              <Button kind="plain" size="small" busy={busyKey === listener.id} onClick={() => togglePause(listener)}>
                {listener.paused ? '恢复' : '暂停'}
              </Button>
              <Button kind="plain" size="small" onClick={() => setDialog({ mode: 'edit', listener })}>修改</Button>
              <Button kind="plain" size="small" onClick={() => removing.ask(listener)}>删除</Button>
            </div>
          </li>;
        })}
      </ol> : <p className="agents-timer-empty">还没设监听。</p>}
      <Button kind="plain" size="small" className="agents-add" onClick={() => setDialog({ mode: 'add' })}>＋ 加一条监听</Button>
    </div>}
    {dialog && <AgentListenerDialog agent={agent} initial={dialog.mode === 'edit' ? dialog.listener : undefined}
      existingTopics={rows.map(row => row.topic)} isReadOnly={isReadOnly} workspaces={workspaces}
      onClose={() => setDialog(undefined)} onSubmit={saveListener} />}
    <ConfirmActionDialog action={removing} title="删除这条监听？" confirmLabel="删除" result="已删除监听。"
      points={removePoints}
      onConfirm={target => enqueue(current => ({
        on: current.on,
        listeners: current.listeners.filter(row => row.id !== target.id),
      }))} />
  </>;
}
