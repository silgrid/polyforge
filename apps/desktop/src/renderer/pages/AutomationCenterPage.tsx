import { useEffect, useMemo } from 'react';
import type { Connection, Session } from '@polyforge/contract';
import { automationTextUnsaved } from '@polyforge/ui/automation/draft';
import type { ActiveListenerInfo } from '@polyforge/ui/automation';
import { call } from '@polyforge/ui/kit/browser';
import { toast } from '@polyforge/ui/kit/components';
import type { DraftSessionPane } from '@polyforge/ui/kit/components';
import { useAgents } from '@polyforge/ui/session/agents';
import '../lazy-styles.ts?of=@polyforge/ui/automation';
import { lazyView, LoadState } from '../lazy-view.tsx';
import { registerRefreshParticipant } from '../refresh-check.ts';
import type { useDesktop } from '../useDesktop.tsx';
import { EditingSessionSlot } from './EditingSessionSlot.tsx';
import type { EditingSessionBaseProps } from './EditingSessionSlot.tsx';
import { Icon } from './ShellIcon.tsx';

const AutomationsPage = lazyView(
  () => import('@polyforge/ui/automation').then(module => module.AutomationsPage),
  (_props: unknown, failed: boolean) => <LoadState className="lazy-load-state" what="自动化" failed={failed} />,
);

type EditingPropsOf = (connection: Connection, session: Session, reopen: () => Promise<void>) => EditingSessionBaseProps;

export function AutomationCenterPage({
  state,
  editingProps,
}: {
  state: ReturnType<typeof useDesktop>;
  editingProps: EditingPropsOf;
}) {
  useEffect(() => registerRefreshParticipant({ id: '自动化内容', dirty: automationTextUnsaved }), []);
  const { agents, listeners } = useAgents(state.automationsOpen ? state.agentsClient : undefined);
  const agentNames = useMemo(() => new Map(agents.map(row => [row.id, row.name])), [agents]);
  const activeListeners = useMemo<ReadonlyMap<string, ActiveListenerInfo> | undefined>(() => {
    if (!listeners) return undefined;
    const map = new Map<string, ActiveListenerInfo>();
    for (const [agentId, entry] of Object.entries(listeners)) {
      for (const item of entry.listeners) {
        map.set(item.id, { agentId, topic: item.topic });
      }
    }
    return map;
  }, [listeners]);

  if (!state.automationsOpen) return null;
  const connection = state.connection;

  function openSessionById(sessionId: string) {
    const found = state.all.find(row => row.id === sessionId);
    if (!found) {
      toast('这个会话已经不在列表里。');
      return;
    }
    void state.openSession(found);
  }

  const renderSession: DraftSessionPane | undefined = connection
    ? (session, { onBusy, onChanged, onBeforeSend, reopen }) => (
      <EditingSessionSlot
        title="自动化编辑会话"
        {...editingProps(connection, session, reopen)}
        onBusy={onBusy}
        onToolEnd={onChanged}
        onRefresh={onChanged}
        onBeforeSend={onBeforeSend}
      />
    )
    : undefined;

  return <div className="shell-center-scroll"><div className="shell-center-page">
    <AutomationsPage
      key={connection?.key}
      icon={Icon}
      blocked={state.dataBlocked}
      connectionAction={state.dataConnectionAction}
      asked={state.automations.asked}
      onAsked={state.automations.clearAsked}
      onOpenHubs={() => state.openSettings('cells')}
      agentNames={agentNames}
      activeListeners={activeListeners}
      onOpenSession={openSessionById}
      sessionShare={state.clientState.workflowSessionShare}
      onSessionShare={share => state.clientStore.update({ workflowSessionShare: share })}
      ensureSession={connection
        ? automation => call(state.transport, 'automationDraftSession', { key: connection.key, automation })
        : undefined}
      renderSession={renderSession}
    />
  </div></div>;
}
