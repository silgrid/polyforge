import { useSyncExternalStore } from 'react';

const drafts = new Map<string, string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export const usePromptDraft = (id: string) => useSyncExternalStore(subscribe, () => drafts.get(id));

export function keepPromptDraft(id: string, text?: string) {
  if (text === undefined) drafts.delete(id);
  else drafts.set(id, text);
  for (const listener of listeners) listener();
}

export function promptSaved(id: string, text: string) {
  if (drafts.get(id) === text) keepPromptDraft(id);
}

export const agentPromptDirty = () => drafts.size > 0;
