import { useMemo, useRef } from 'react';
import type { ContextType } from 'react';
import type { WorkRefs } from '../kit/SafeSessionMarkdown.tsx';

/**
 * Stable while `open` is a new function with each render of the page: every message is parsed again when this changes.
 */
export function useWorkRefs(open: ((id: string) => void) | undefined, named?: RegExp): ContextType<typeof WorkRefs> {
  const latest = useRef(open);
  latest.current = open;
  const on = open !== undefined;
  return useMemo(() => on ? { named, open: id => latest.current?.(id) } : undefined, [on, named]);
}
