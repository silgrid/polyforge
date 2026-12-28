import { createContext, useContext, useId, useLayoutEffect, useState } from 'react';
import type { IssuedKey } from '@polyforge/contract';

type Unsaved = Readonly<Record<string, { what: string; key?: { issued?: IssuedKey } } | undefined>>;
const UnsavedContext = createContext<{ items: Unsaved; keep: (id: string, item?: Unsaved[string]) => void }>({ items: {}, keep: () => {} });
export const UnsavedProvider = UnsavedContext.Provider;
export const useUnsaved = () => useContext(UnsavedContext);

export function useUnsavedStore() {
  const [items, set] = useState<Unsaved>({});
  const [keep] = useState(() => (id: string, item?: Unsaved[string]) => set(previous => ({ ...previous, [id]: item })));
  const named = (key: boolean) => Object.values(items).flatMap(item => item && Boolean(item.key) === key ? item.what : []);
  return { items, keep, keys: named(true), texts: named(false) };
}

export function useUnsavedText(what: string) {
  const { keep } = useUnsaved();
  const id = useId();
  useLayoutEffect(() => {
    if (!what) return;
    keep(id, { what });
    return () => keep(id);
  }, [id, what, keep]);
}
