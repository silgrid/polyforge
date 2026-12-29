import { useState } from 'react';
import type { ReactNode } from 'react';
import { harnessLabel } from '@polyforge/contract';
import type { Session } from '@polyforge/contract';
import { Button, ErrorDetail, useAction } from '@polyforge/ui/kit/components';
import { relativeTime, useNow } from '../../../kit/session-time.ts';
import { byLatest } from '../../model/session-groups.ts';
import type { SessionActivity } from '../../session-activity.ts';

export type AgentSessions = {
  rows: readonly Session[]; activity: (id: string) => SessionActivity | undefined; place: (row: Session) => string;
  renderRow: (row: Session, facts: string) => ReactNode; onStop: (row: Session) => Promise<unknown>;
};
const firstShown = 10;

export function AgentRuns({ agent, rows, activity, place, renderRow, onStop }: AgentSessions & { agent: string }) {
  const [all, setAll] = useState(false);
  const stopping = useAction();
  const now = useNow();
  const atWork = (row: Session) => activity(row.id) === 'awaiting' ? '待确认' : ['running', 'background'].includes(activity(row.id)!) ? '在跑' : undefined;
  const byWork = Object.groupBy(byLatest(rows.filter(row => row.agent?.id === agent && !row.blank)), row => atWork(row) ? 'work' : 'rest');
  const runs = [...byWork.work ?? [], ...byWork.rest ?? []];
  const starter = (id: string) => {
    const from = rows.find(row => row.id === id);
    return from ? `「${from.title}」` : '已删除的会话';
  };
  const facts = (row: Session) => [atWork(row) ?? (row.archived ? '已归档' : '空闲'), place(row), harnessLabel(row.harness),
    row.lastMessageAt !== undefined && relativeTime(row.lastMessageAt, now),
    row.startedBy && `由${starter(row.startedBy)}派出`].filter(Boolean).join(' · ');
  return <section className="agents-runs" aria-label="用它开的会话"><h2>用它开的会话</h2>
    {stopping.error && <ErrorDetail className="desktop-form-error">{stopping.error}</ErrorDetail>}
    {runs.length ? <ul>{runs.slice(0, all ? undefined : firstShown).map(row => <li key={row.id}>{renderRow(row, facts(row))}
      {activity(row.id) === 'running' && <Button size="small" busy={stopping.active === row.id} disabled={stopping.busy}
        onClick={() => void stopping.run(() => onStop(row), { key: row.id })}>停止</Button>}</li>)}</ul>
      : <p className="agents-empty">还没有用它开过会话。</p>}
    {!all && runs.length > firstShown && <Button size="small" onClick={() => setAll(true)}>显示全部 {runs.length} 个</Button>}
  </section>;
}
