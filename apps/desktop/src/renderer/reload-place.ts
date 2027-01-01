import { useEffect, useRef } from 'react';
import type { SettingsPlace } from '@polyforge/ui/settings';

export type CenterPage = 'conversation' | 'memory' | 'work-items' | 'workflows' | 'agents' | 'skills' | 'automations' | 'aihub';
type ReloadPlace = { page: CenterPage; settings?: SettingsPlace; terminal?: boolean };
const key = 'polyforge.reload-place';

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
