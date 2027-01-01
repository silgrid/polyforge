import { useEffect, useRef } from 'react';
import type { ClientState, SidePanelChoice } from '@polyforge/ui/kit/state';
import type { SettingsPlace } from '@polyforge/ui/settings';

export type CenterPage = 'conversation' | 'memory' | 'work-items' | 'workflows' | 'agents' | 'skills' | 'automations' | 'aihub';
type ReloadPlace = { page: CenterPage; settings?: SettingsPlace; terminal?: boolean };
const key = 'polyforge.reload-place';

export const panelKeys = {
  conversation: 'conversationPanel',
  memory: 'memoryPanel',
  'work-items': 'workItemsPanel',
  workflows: 'workflowsPanel',
  agents: 'agentsPanel',
  skills: 'skillsPanel',
  automations: 'automationsPanel',
  aihub: 'dashboardPanel',
} as const satisfies Record<CenterPage, keyof ClientState>;

export function drawerForPage(page: CenterPage, state: ClientState): SidePanelChoice | undefined {
  return state[panelKeys[page]];
}

export const reloadPlace = ((): ReloadPlace | undefined => {
  try {
    const kept = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    const [load] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
    return kept && load?.type === 'reload' ? JSON.parse(kept) as ReloadPlace : undefined;
  } catch { return; }
})();

export function useReloadPlace(place: ReloadPlace) {
  const shown = useRef(place);
  shown.current = place;
  useEffect(() => {
    window.addEventListener('pagehide', () => {
      try { sessionStorage.setItem(key, JSON.stringify(shown.current)); } catch {}
    });
  }, []);
}
