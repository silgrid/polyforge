import { useSyncExternalStore } from 'react';

type Kept = { id: string; untouched?: true };
type Held<Field> = { id: string; field: Field; text: string; known: string[] };
export type HeldTexts<Draft extends Kept, Field extends string> = ReturnType<typeof createHeldTexts<Draft, Field>>;

export function createHeldTexts<Draft extends Kept, Field extends string>(
  savedText: (draft: Draft, field: Field) => string,
  unreadable?: (draft: Draft, field: Field) => boolean,
) {
  const held = new Map<string, Held<Field>>();
  const listeners = new Set<() => void>();
  let version = 0;
  const keyOf = (id: string, field: Field) => `${id}/${field}`;
  const tell = () => {
    version++;
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  const holds = (id: string) => [...held.values()].some(row => row.id === id);

  return {
    holds,
    useUnsaved(drafts: readonly Draft[]) {
      useSyncExternalStore(subscribe, () => version);
      return drafts.filter(({ id, untouched }) => !untouched || holds(id));
    },
    useDraft(draft: Draft) {
      useSyncExternalStore(subscribe, () => version);
      return {
        textOf: (field: Field) => held.get(keyOf(draft.id, field))?.text ?? savedText(draft, field),
        unsaved: holds(draft.id),
      };
    },
    hold(draft: Draft, field: Field, text: string) {
      const key = keyOf(draft.id, field);
      const { known } = held.get(key) ?? { known: [savedText(draft, field)] };
      if (text === savedText(draft, field) && known.length === 1) held.delete(key);
      else held.set(key, { id: draft.id, field, text, known });
      tell();
    },
    takeBack(id: string, field: Field) {
      held.delete(keyOf(id, field));
      tell();
    },
    dropReplaced(drafts: readonly Draft[]) {
      for (const [key, { id, field, known }] of held) {
        const draft = drafts.find(row => row.id === id);
        if (!draft || !known.includes(savedText(draft, field)) || unreadable?.(draft, field)) held.delete(key);
      }
    },
    async writeAll(id: string, write: (field: Field, text: string) => Promise<unknown>) {
      for (let row; (row = [...held.values()].find(row => row.id === id));) {
        const { field, text, known } = row;
        const key = keyOf(id, field);
        held.set(key, { ...row, known: [...known, text] });
        await write(field, text);
        const now = held.get(key);
        if (now?.text === text) held.delete(key);
        else if (now) held.set(key, { ...now, known: [text] });
        tell();
      }
    },
    anyUnsaved: () => held.size > 0,
  };
}
