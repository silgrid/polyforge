import { useCallback, useState } from 'react';
import { automationAskFor, useAutomationStatus } from '@polyforge/ui/automation/status';
import type { AutomationAsk } from '@polyforge/ui/automation/status';
import type { ClientState, ClientStateStore } from '@polyforge/ui/kit/state';

export function useDesktopAutomations(
  connectionKey: string | undefined,
  refreshRevision: number,
  clientState: Pick<ClientState, 'automationFailedSeen'>,
  clientStore: Pick<ClientStateStore, 'reload'>,
  onOpen: (closePanel: boolean) => void,
) {
  const status = useAutomationStatus(
    connectionKey,
    refreshRevision,
    clientState.automationFailedSeen,
    () => void clientStore.reload(),
  );
  const [asked, setAsked] = useState<AutomationAsk>();
  const clearAsked = useCallback(() => setAsked(undefined), []);

  function open(id?: string) {
    const next = automationAskFor(id !== undefined ? { id } : { failedIds: status.failedIds });
    if (next) setAsked(next);
    onOpen(id !== undefined);
  }

  return { status, asked, clearAsked, open };
}
