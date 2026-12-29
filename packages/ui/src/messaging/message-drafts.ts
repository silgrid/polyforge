import { useCallback, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { MessageDraft } from '@polyforge/contract/host';
import { topics } from '@polyforge/events';
import { useReadAgain } from '../kit/after-outage.ts';
import { connectionLost, hostJson } from '../kit/host-login.ts';
import { useTopic } from '../kit/useTopic.ts';

const endpoint = '/api/message-drafts';
const write = (path: string, body: unknown = {}) =>
  hostJson(path, { method: 'POST', body, signal: new AbortController().signal, timeoutMs: 30_000 }) as Promise<{ draft: MessageDraft }>;

export type AskedMessages = Pick<MessageDraft, 'profile' | 'conversation' | 'group' | 'name'> & { messages: { id: string; from: string; text: string; images?: string[] }[] };
export type ChatAsk = { anchor: HTMLElement; asked: AskedMessages; last?: string; onMore?: () => void; onStarted: (draft: MessageDraft) => void };

export const askForDraft = async (asked: AskedMessages, session: string, note: string) => (await write(endpoint, { ...asked, session, note })).draft;
export const endDraft = async (id: string) => (await write(`${endpoint}/${encodeURIComponent(id)}/done`)).draft;

export const waits = ({ state }: MessageDraft) => state !== 'sent' && state !== 'done';

const asideKey = 'polyforge.drafts-aside';
function storedAside(): ReadonlySet<string> {
  try { return new Set(globalThis.localStorage?.getItem(asideKey)?.split(' ')); } catch { return new Set(); }
}

export function useMessageDrafts(enabled: boolean) {
  const [drafts, setDrafts] = useState<MessageDraft[]>([]);
  const [error, setError] = useState<string>();
  const [again, setAgain] = useState(0);
  const [aside, setAside] = useState(storedAside);
  const lost = useReadAgain(() => setAgain(value => value + 1));
  useTopic(enabled ? topics.drafts : undefined, async signal => {
    try {
      const { drafts: read } = await hostJson(endpoint, { signal, timeoutMs: 30_000 }) as { drafts: MessageDraft[] };
      if (signal.aborted) return;
      setDrafts(read);
      setError(undefined);
    } catch (caught) {
      if (signal.aborted) return;
      if (connectionLost(caught)) lost();
      else setError(errorText(caught));
    }
  }, [again]);
  return { drafts, error, aside,
    put: useCallback((draft: MessageDraft) => setDrafts(current => [draft, ...current.filter(row => row.id !== draft.id &&
      !(waits(draft) && waits(row) && row.profile === draft.profile && row.conversation === draft.conversation))]), []),
    leave: useCallback((id: string) => setAside(current => {
      const next = [...current, id].slice(-50);
      try { globalThis.localStorage?.setItem(asideKey, next.join(' ')); } catch {}
      return new Set(next);
    }), []) };
}
export type MessageDrafts = ReturnType<typeof useMessageDrafts>;
