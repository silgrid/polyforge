import { createContext, memo, useContext, useId, useMemo, useState } from 'react';
import type { Message } from '@polyforge/contract';
import { CopyButton } from '../kit/CopyButton.tsx';
import { InputSender, MessageRow, pressable } from './SessionMessage.tsx';
import type { MessageActions } from './SessionMessage.tsx';
import { membersIn, readTicketInput } from './ticket-input.ts';
import type { TicketInput, TicketMembers, TicketWords } from './ticket-input.ts';

/** What the ticket's page around a step's or a butler's session knows of the steps its inputs name. */
export const TicketWordsContext = createContext<TicketWords>({ stepLabel: id => id });

/** The ticket's members, from the address books the session was given in the history read so far. */
export function useTicketMembers(messages: readonly Message[], active: boolean): TicketMembers {
  const books = active ? messages.flatMap(({ role, text }) => role === 'user' && text.includes('## 地址簿') ? [text] : []) : [];
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the texts themselves, whose number changes
  return useMemo(() => membersIn(books), [books.length, books.at(-1)]);
}

/**
 * One user message of a step's or a ticket butler's session, on the right under who it is from: each input it holds in a
 * bubble of its own, program data in a sentence over its text. What the owner wrote is the session's own message row.
 */
export const TicketInputRow = memo(function TicketInputRow({ value, members, messageKey, targetId, selected, onError, sessionId, actions, edit, fork }: {
  value: Message; members: TicketMembers; messageKey: string; targetId: string; selected?: boolean; onError: (message: string) => void;
  sessionId: string; actions: MessageActions; edit?: 'ready' | 'editing'; fork?: 'ready' | 'busy';
}) {
  const words = useContext(TicketWordsContext);
  const inputs = useMemo(() => readTicketInput(value, words, members), [value, words, members]);
  // A message's own copy, edit and pictures go with the words the owner typed, not with the handbook ahead of them.
  const typed = useMemo(() => ({ ...value, text: inputs.at(-1)!.line }), [value, inputs]);
  return inputs.map((input, index) => {
    const row = index ? {} : { messageKey, targetId, selected };
    return input.from === 'you'
      ? <MessageRow key={index} {...row} value={typed} named onError={onError} sessionId={sessionId} actions={actions} edit={edit} fork={fork} />
      : <Bubble key={index} {...row} input={input} at={value.timestamp} onError={onError} />;
  });
});

function Bubble({ input, at, messageKey, targetId, selected, onError }: {
  input: TicketInput; at?: number; messageKey?: string; targetId?: string; selected?: boolean; onError: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  // Without a hover, a tap on the bubble shows its copy button.
  const [tapped, setTapped] = useState(false);
  const rawId = useId();
  const { from, who, line, raw, more } = input;
  return <article className="session-message" data-role="user" data-from={from} data-message-key={messageKey} id={targetId}
    tabIndex={targetId ? -1 : undefined} data-selected={selected || undefined} data-actions-shown={open || tapped || undefined}
    onClick={event => { if (!(event.target as Element).closest(pressable)) setTapped(!tapped); }}>
    <InputSender who={who} at={at}>
      <div className="session-message-actions" role="group" aria-label="消息操作">
        <CopyButton className="session-plain" title={raw === undefined ? '复制消息' : '复制原文'} text={raw ?? line} onFailed={() => onError('复制失败，请手动复制。')} />
      </div>
    </InputSender>
    <div className="session-message-body">
      <p className="session-message-text">{line}</p>
      {raw !== undefined && <button type="button" className="session-input-more" aria-expanded={open} aria-controls={open ? rawId : undefined}
        onClick={() => setOpen(!open)}>{open ? '收起' : more}</button>}
      {open && <pre id={rawId} className="session-input-raw" tabIndex={0}>{raw}</pre>}
    </div>
  </article>;
}
