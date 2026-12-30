import { useSyncExternalStore } from 'react';
import type { AgentDraft } from '@polyforge/contract';

export type DraftField = 'name' | 'note' | 'prompt' | 'opening' | 'messages' | 'megabytes' | `openings/${string}`;
type Held = { id: string; field: DraftField; text: string; known: string[] };

const held = new Map<string, Held>();
const listeners = new Set<() => void>();
let version = 0;
export const openingProject = (field: DraftField) => field.startsWith('openings/') ? field.slice('openings/'.length) : undefined;
function savedText(draft: AgentDraft, field: DraftField) {
  if (field === 'messages' || field === 'megabytes') return String(draft.handover?.[field] ?? '');
  const project = openingProject(field);
  return (project === undefined ? draft[field as 'opening'] : draft.openings?.[project]) ?? '';
}
const keyOf = (id: string, field: DraftField) => `${id}/${field}`;
const tell = () => {
  version++;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function useDraftText(draft: AgentDraft) {
  useSyncExternalStore(subscribe, () => version);
  return { textOf: (field: DraftField) => held.get(keyOf(draft.id, field))?.text ?? savedText(draft, field),
    unsaved: [...held.values()].some(({ id }) => id === draft.id) };
}

export function holdText(draft: AgentDraft, field: DraftField, text: string) {
  const key = keyOf(draft.id, field), { known } = held.get(key) ?? { known: [savedText(draft, field)] };
  if (text === savedText(draft, field) && known.length === 1) held.delete(key);
  else held.set(key, { id: draft.id, field, text, known });
  tell();
}

export function takeTextBack(id: string, field: DraftField) {
  held.delete(keyOf(id, field));
  tell();
}

export function dropReplaced(drafts: readonly AgentDraft[]) {
  for (const [key, { id, field, known }] of held) {
    const draft = drafts.find(row => row.id === id);
    if (!draft || !known.includes(savedText(draft, field)) || (draft.problem && field !== 'prompt')) held.delete(key);
  }
}

export async function writeHeld(id: string, write: (field: DraftField, text: string) => Promise<unknown>) {
  for (let row; (row = [...held.values()].find(row => row.id === id));) {
    const { field, text, known } = row, key = keyOf(id, field);
    held.set(key, { ...row, known: [...known, text] });
    await write(field, text);
    const now = held.get(key);
    if (now?.text === text) held.delete(key);
    else if (now) held.set(key, { ...now, known: [text] });
    tell();
  }
}

export const agentTextUnsaved = () => held.size > 0;
