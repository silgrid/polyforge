// The replies sessions of this host draft for the owner's chats: their list, and handing a chat's messages to a session.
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

/** The messages of one chat a session is to answer, each under the name its writer goes by; the owner's own are 我. `images`: their IDs, the deleted ones left out. */
export type AskedMessages = Pick<MessageDraft, 'profile' | 'conversation' | 'group' | 'name'> & { messages: { id: string; from: string; text: string; images?: string[] }[] };
/** 「@AI」: the shell has the session picked at `anchor`. `onMore`: the owner first picks more messages. */
export type ChatAsk = { anchor: HTMLElement; asked: AskedMessages; onMore?: () => void; onStarted: (draft: MessageDraft) => void };

export const askForDraft = async (asked: AskedMessages, session: string, note: string) => (await write(endpoint, { ...asked, session, note })).draft;
/** 「停止」 or 「不要了」; one whose session does not stop is refused and stays as it is. */
export const endDraft = async (id: string) => (await write(`${endpoint}/${encodeURIComponent(id)}/done`)).draft;

export const waits = ({ state }: MessageDraft) => state !== 'sent' && state !== 'done';

// Which drafts stay out of the message box is this device's to remember, as the box's words are.
const asideKey = 'polyforge.drafts-aside';
function storedAside(): ReadonlySet<string> {
  try { return new Set(globalThis.localStorage?.getItem(asideKey)?.split(' ')); } catch { return new Set(); }
}

/** The drafts, read at once and again with every change the host tells of; none while not `enabled`. */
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
    /** One as it stands after what the owner did; a chat has one that waits. */
    put: useCallback((draft: MessageDraft) => setDrafts(current => [draft, ...current.filter(row => row.id !== draft.id &&
      !(waits(draft) && waits(row) && row.profile === draft.profile && row.conversation === draft.conversation))]), []),
    /** Never put into the box by itself again: the owner cleared it, sent it or did not want it. */
    leave: useCallback((id: string) => setAside(current => {
      const next = [...current, id].slice(-50);
      try { globalThis.localStorage?.setItem(asideKey, next.join(' ')); } catch { /* storage denied: this page only */ }
      return new Set(next);
    }), []) };
}
export type MessageDrafts = ReturnType<typeof useMessageDrafts>;
