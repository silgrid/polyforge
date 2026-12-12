import { useSyncExternalStore } from 'react';

/**
 * A 高清屏: devicePixelRatio 1.5 or more (a Retina screen); anything less is a 普通屏, where style.css's
 * (max-resolution: 1.49dppx) rules apply. The window moving to another screen can flip it, and the hook follows.
 */
const highDpiQuery = '(min-resolution: 1.5dppx)';

function subscribe(onChange: () => void) {
  const query = matchMedia(highDpiQuery);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

export const useHighDpi = () => useSyncExternalStore(subscribe, () => matchMedia(highDpiQuery).matches, () => false);
