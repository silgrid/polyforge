import { createContext, useContext, useId, useLayoutEffect, useState } from 'react';
import type { IssuedKey } from '@polyforge/contract';

/**
 * What 设置 would lose, by its holder's id: a new key not yet 「我已保存」 (`key`; without `issued` the answer is on its way),
 * which stays while other pages show, or a page's unsaved text, which goes with that page.
 */
type Unsaved = Readonly<Record<string, { what: string; key?: { issued?: IssuedKey } } | undefined>>;
const UnsavedContext = createContext<{ items: Unsaved; keep: (id: string, item?: Unsaved[string]) => void }>({ items: {}, keep: () => {} });
export const UnsavedProvider = UnsavedContext.Provider;
export const useUnsaved = () => useContext(UnsavedContext);

/** Held by 设置, which asks before it closes over any of it, or shows another object over text. */
export function useUnsavedStore() {
  const [items, set] = useState<Unsaved>({});
  const [keep] = useState(() => (id: string, item?: Unsaved[string]) => set(previous => ({ ...previous, [id]: item })));
  const named = (key: boolean) => Object.values(items).flatMap(item => item && Boolean(item.key) === key ? item.what : []);
  return { items, keep, keys: named(true), texts: named(false) };
}

/** Text typed on a page and not saved, by its name; empty while there is none. */
export function useUnsavedText(what: string) {
  const { keep } = useUnsaved();
  const id = useId();
  // Laid out with the page, so that the next key press after the page is gone asks about nothing.
  useLayoutEffect(() => {
    if (!what) return;
    keep(id, { what });
    return () => keep(id);
  }, [id, what, keep]);
}
