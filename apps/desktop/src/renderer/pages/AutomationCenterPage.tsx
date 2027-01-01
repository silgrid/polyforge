import { useMemo } from 'react';
import { call } from '@polyforge/ui/kit/browser';
import { toast } from '@polyforge/ui/kit/components';
import type { DraftSessionPane } from '@polyforge/ui/kit/components';
import { useAgents } from '@polyforge/ui/session/agents';
import '../lazy-styles.ts?of=@polyforge/ui/automation';
import { lazyView, LoadState } from '../lazy-view.tsx';
import type { useDesktop } from '../useDesktop.tsx';
import { Icon } from './ShellIcon.tsx';

const AutomationsPage = lazyView(
  () => import('@polyforge/ui/automation').then(module => module.AutomationsPage),
  (_props: unknown, failed: boolean) => <LoadState className="lazy-load-state" what="自动化" failed={failed} />,
);

export function AutomationCenterPage({
  state,
  renderSession,
}: {
  state: ReturnType<typeof useDesktop>;
  renderSession?: DraftSessionPane;
}) {
  const { agents } = useAgents(state.automationsOpen ? state.agentsClient : undefined);
  const agentNames = useMemo(() => new Map(agents.map(row => [row.id, row.name])), [agents]);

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

  return <div className="shell-center-page">
    <AutomationsPage
      key={connection?.key}
      icon={Icon}
      blocked={state.dataBlocked}
      connectionAction={state.dataConnectionAction}
      asked={state.askedAutomation}
      onAsked={state.clearAskedAutomation}
      onOpenHubs={() => state.openSettings('cells')}
      agentNames={agentNames}
      onOpenSession={openSessionById}
      sessionShare={state.clientState.workflowSessionShare}
      onSessionShare={share => state.clientStore.update({ workflowSessionShare: share })}
      ensureSession={connection
        ? automation => call(state.transport, 'automationDraftSession', { key: connection.key, automation })
        : undefined}
      renderSession={renderSession}
    />
  </div>;
}
