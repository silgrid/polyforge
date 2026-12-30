import { createContext, useState } from 'react';
import { SafeSessionMarkdown } from '../kit/SafeSessionMarkdown.tsx';
import { SessionIcon } from '../kit/SessionIcon.tsx';

export type LiaisonSessions = { titleOf(id: string): string | undefined; open?(id: string): void };
export const LiaisonContext = createContext<LiaisonSessions | undefined>(undefined);

export function LearnedRow({ project, overview }: { project: string; overview: string }) {
  const [open, setOpen] = useState(false);
  return <div className="session-notice-row"><div className="session-notice-card" data-state="completed" data-open={open || undefined}>
    <div className="session-notice-head"><button type="button" className="session-notice-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      <SessionIcon name="letter" /><span className="session-notice-title">绑定了项目「{project}」</span>
      <span className="session-notice-state">已了解</span><SessionIcon name="down" />
    </button></div>
    {open && <div className="session-notice-body"><SafeSessionMarkdown text={overview} /></div>}
  </div></div>;
}

export function PassedRow({ to, sessions: { titleOf, open } }: { to: string; sessions: LiaisonSessions }) {
  const title = titleOf(to);
  return <p className="session-passed"><SessionIcon name="flow" /><span>已转给「{title ?? '已经删除的会话'}」</span>
    {title !== undefined && open && <button type="button" className="session-link" onClick={() => open(to)}>打开</button>}</p>;
}
