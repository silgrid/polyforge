import { createContext, useState } from 'react';
import { SafeSessionMarkdown } from '../kit/SafeSessionMarkdown.tsx';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { ownWords } from './quoted-message.ts';

export type LiaisonSessions = { titleOf(id: string): string | undefined; open?(id: string): void };
export const LiaisonContext = createContext<LiaisonSessions | undefined>(undefined);

export function LearnedRow({ text, overview, messageKey, targetId, selected }: { text: string; overview: string; messageKey: string; targetId: string; selected: boolean }) {
  const [open, setOpen] = useState(false);
  return <article className="session-message" data-message-key={messageKey} id={targetId} tabIndex={-1} data-selected={selected || undefined}>
    <div className="session-message-body session-notice-card" data-state="completed" data-open={open || undefined}>
      <div className="session-notice-head"><button type="button" className="session-notice-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <SessionIcon name="letter" /><span className="session-notice-title">{ownWords(text)}</span>
        <span className="session-notice-state">已了解</span><SessionIcon name="down" />
      </button></div>
      {open && <div className="session-notice-body"><SafeSessionMarkdown text={overview} /></div>}
    </div>
  </article>;
}

export function PassedRow({ to, sessions: { titleOf, open } }: { to: string; sessions: LiaisonSessions }) {
  const title = titleOf(to);
  return <p className="session-passed"><SessionIcon name="flow" /><span>已转给「{title ?? '已经删除的会话'}」</span>
    {title !== undefined && open && <button type="button" className="session-link" onClick={() => open(to)}>打开</button>}</p>;
}
