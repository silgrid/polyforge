import { useSyncExternalStore } from 'react';

const highDpiQuery = '(min-resolution: 1.5dppx)';

function subscribe(onChange: () => void) {
  const query = matchMedia(highDpiQuery);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

export const useHighDpi = () => useSyncExternalStore(subscribe, () => matchMedia(highDpiQuery).matches, () => false);
