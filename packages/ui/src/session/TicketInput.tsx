import { createContext, memo, useContext, useId, useMemo, useState } from 'react';
import type { Message } from '@polyforge/contract';
import { CopyButton } from '../kit/CopyButton.tsx';
import { FoldedMarkdown } from '../kit/FoldedMarkdown.tsx';
import { WorkRefs } from '../kit/SafeSessionMarkdown.tsx';
import { InputSender, MessageRow, useTapped } from './SessionMessage.tsx';
import type { MessageActions } from './SessionMessage.tsx';
import { membersIn, plainInput, readTicketInput } from './ticket-input.ts';
import type { TicketInput, TicketMembers, TicketWords } from './ticket-input.ts';

export const TicketWordsContext = createContext<TicketWords>({ stepLabel: id => id });

export function useTicketMembers(messages: readonly Message[], active: boolean): TicketMembers {
  const books = active ? messages.flatMap(({ role, text }) => role === 'user' && text.includes('## 地址簿') ? [text] : []) : [];
  return useMemo(() => membersIn(books), [books.length, books.at(-1)]);
}

export const TicketInputRow = memo(function TicketInputRow({ value, ticket, members, messageKey, targetId, selected, onError, sessionId, actions, edit, fork, quietTime }: {
  value: Message; ticket: boolean; members: TicketMembers; messageKey: string; targetId: string; selected?: boolean; onError: (message: string) => void;
  sessionId: string; actions: MessageActions; edit?: 'ready' | 'editing'; fork?: 'ready' | 'busy'; quietTime?: boolean;
}) {
  const words = useContext(TicketWordsContext);
  const inputs = useMemo(() => ticket ? readTicketInput(value, words, members) : [plainInput(value.text, words, members)], [ticket, value, words, members]);
  const typed = useMemo(() => ({ ...value, text: inputs.at(-1)!.line }), [value, inputs]);
  return inputs.map((input, index) => {
    const row = index ? {} : { messageKey, targetId, selected };
    return input.from === 'you'
      ? <MessageRow key={index} {...row} value={typed} named={ticket} onError={onError} sessionId={sessionId} actions={actions} edit={edit} fork={fork} quietTime={quietTime} />
      : <Bubble key={index} {...row} input={input} at={value.timestamp} onError={onError} />;
  });
});

function Bubble({ input, at, messageKey, targetId, selected, onError }: {
  input: TicketInput; at?: number; messageKey?: string; targetId?: string; selected?: boolean; onError: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const { row, shown, tap } = useTapped();
  const rawId = useId();
  const { from, who, line, raw, more, note, letter, about } = input, refs = useContext(WorkRefs);
  return <article ref={row} className="session-message" data-role="user" data-from={from} data-message-key={messageKey} id={targetId}
    tabIndex={targetId ? -1 : undefined} data-selected={selected || undefined} data-actions-shown={open || shown || undefined} onClick={tap}>
    <InputSender who={who} at={at} letter={from === 'other'} />
    <div className="session-message-body">
      {note || letter ? <FoldedMarkdown className={letter ? 'session-letter' : ''} text={line} asWritten={letter} />
        : <p className="session-message-text">{line}</p>}
      {about && refs?.run && <button type="button" className="session-link" onClick={() => (about.run ? refs.run! : refs.open)(about.wi)}>{about.run ? '看这次运行' : '打开工单'}</button>}
      {more && <button type="button" className="session-input-more" aria-expanded={open} aria-controls={open ? rawId : undefined}
        onClick={() => setOpen(!open)}>{open ? '收起' : more}</button>}
      {open && <pre id={rawId} className="session-input-raw" tabIndex={0}>{raw}</pre>}
    </div>
    <div className="session-message-actions" role="group" aria-label="消息操作">
      <CopyButton className="session-plain" title={raw === undefined ? '复制消息' : '复制原文'} text={raw ?? line} onFailed={() => onError('复制失败，请手动复制。')} />
    </div>
  </article>;
}
