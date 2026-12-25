import { useLayoutEffect } from 'react';
import type { RefObject } from 'react';

/**
 * Brings a list of messages to its end when its `newest` one changes, and holds it there while what it shows still grows
 * (a picture being drawn) or its frame shrinks (a phone's keyboard), until the reader moves in it. One that comes while it is `held` moves nothing.
 */
export function useStreamEnd(stream: RefObject<HTMLElement | null>, newest: string | undefined, held = false) {
  useLayoutEffect(() => {
    const element = stream.current, list = element?.firstElementChild;
    if (!element || !list || newest === undefined || held) return;
    const toEnd = () => { element.scrollTop = element.scrollHeight; };
    toEnd();
    const observer = new ResizeObserver(toEnd);
    observer.observe(list);
    observer.observe(element);
    const reader = new AbortController();
    const release = () => { observer.disconnect(); reader.abort(); };
    for (const move of ['pointerdown', 'wheel', 'keydown']) element.addEventListener(move, release, { signal: reader.signal, passive: true });
    return release;
  }, [newest]); // eslint-disable-line react-hooks/exhaustive-deps
}
