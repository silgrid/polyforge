import { useState } from 'react';
import type { ReactNode } from 'react';
import { harnessLabel } from '@polyforge/contract';
import type { Session } from '@polyforge/contract';
import { Button, ErrorDetail, Pager, useAction } from '@polyforge/ui/kit/components';
import { relativeTime, useNow } from '../../../kit/session-time.ts';
import { byLatest } from '../../model/session-groups.ts';
import { ageFacts } from '../../session-age.ts';
import { workText } from '../../session-activity.ts';
import type { SessionActivity } from '../../session-activity.ts';

export type AgentSessions = {
  rows: readonly Session[]; running: readonly string[]; activity: (id: string) => SessionActivity | undefined; place: (row: Session) => string;
  renderRow: (row: Session, facts: string) => ReactNode; onStop: (row: Session) => Promise<unknown>;
};
const perPage = 10;

export function AgentRuns({ agent, rows, running, activity, place, renderRow, onStop }: AgentSessions & { agent: string }) {
  const [turned, setTurned] = useState(0);
  const stopping = useAction();
  const now = useNow();
  const byWork = Object.groupBy(byLatest(rows.filter(row => row.agent?.id === agent && !row.blank)), row => workText(activity(row.id)) ? 'work' : 'rest');
  const runs = [...byWork.work ?? [], ...byWork.rest ?? []];
  const page = Math.min(turned, Math.max(0, Math.ceil(runs.length / perPage) - 1));
  const shown = runs.slice(page * perPage, (page + 1) * perPage);
  const starter = (id: string) => {
    const from = rows.find(row => row.id === id);
    return from ? `「${from.title}」` : '已删除的会话';
  };
  const facts = (row: Session) => [workText(activity(row.id)) ?? (row.archived ? '已归档' : '空闲'), place(row), harnessLabel(row.harness),
    row.lastMessageAt !== undefined && relativeTime(row.lastMessageAt, now), ...ageFacts(row.age).map(({ text }) => text),
    row.startedBy && `由${starter(row.startedBy)}派出`].filter(Boolean).join(' · ');
  return <section className="agents-runs" aria-label="用它开的会话"><h2>用它开的会话</h2>
    {stopping.error && <ErrorDetail className="desktop-form-error">{stopping.error}</ErrorDetail>}
    {runs.length ? <ul>{shown.map(row => <li key={row.id}>{renderRow(row, facts(row))}
      {running.includes(row.id) && <Button size="small" aria-label={`停止会话 ${row.title}`} busy={stopping.active === row.id} disabled={stopping.busy}
        onClick={() => void stopping.run(() => onStop(row), { key: row.id })}>停止</Button>}</li>)}</ul>
      : <p className="agents-empty">还没有用它开过会话。</p>}
    {runs.length > perPage && <Pager page={page} shown={shown.length} perPage={perPage} total={String(runs.length)}
      more={(page + 1) * perPage < runs.length} onTurn={setTurned} />}
  </section>;
}
