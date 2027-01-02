import { useCallback, useState } from 'react';
import { automationAskFor, useAutomationStatus } from '@polyforge/ui/automation/status';
import type { AutomationAsk } from '@polyforge/ui/automation/status';

export function useDesktopAutomations(options: {
  connectionKey: string | undefined;
  refreshRevision: number;
  seenFailed: Readonly<Record<string, number>> | undefined;
  onRecover: () => void;
  show: () => void;
  closePanel: () => void;
}) {
  const status = useAutomationStatus(
    options.connectionKey,
    options.refreshRevision,
    options.seenFailed,
    options.onRecover,
  );
  const [asked, setAsked] = useState<AutomationAsk>();
  const clearAsked = useCallback(() => setAsked(undefined), []);

  function open(id?: string) {
    const next = automationAskFor(id !== undefined ? { id } : { failedIds: status.failedIds });
    if (next) setAsked(next);
    options.show();
    if (id !== undefined) options.closePanel();
  }

  return { status, asked, clearAsked, open };
}
