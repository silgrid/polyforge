import { useEffect, useRef } from 'react';
import { onPhone } from '@polyforge/ui/kit/browser';
import type { SettingsPlace } from '@polyforge/ui/settings';

export type CenterPage = 'conversation' | 'memory' | 'work-items' | 'workflows' | 'aihub';
type ReloadPlace = { page: CenterPage; settings?: SettingsPlace };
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
      try { if (onPhone()) sessionStorage.setItem(key, JSON.stringify(shown.current)); } catch {}
    });
  }, []);
}
