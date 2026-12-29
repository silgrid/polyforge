import { useSyncExternalStore } from 'react';

function mediaHook(text: string) {
  const subscribe = (onChange: () => void) => {
    const query = matchMedia(text);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  };
  return () => useSyncExternalStore(subscribe, () => matchMedia(text).matches, () => false);
}

export const useHighDpi = mediaHook('(min-resolution: 1.5dppx)');
export const useNarrow = mediaHook('(max-width: 900px)');
