import { useState } from 'react';
import type { ReactNode } from 'react';
import type { Session, Workspace } from '@polyforge/contract';
import { Button, ErrorDetail, InlineSelect, Pager, useAction } from '@polyforge/ui/kit/components';
import { relativeTime, useNow } from '../../../kit/session-time.ts';
import { byLatest, projectOf, stepStarter, workspaceProjectLabel } from '../../model/session-groups.ts';
import { ageFacts } from '../../session-age.ts';
import { workText } from '../../session-activity.ts';
import type { HandOver } from '../LiaisonRestart.tsx';
import type { SessionActivity } from '../../session-activity.ts';

export type AgentSessions = {
  rows: readonly Session[]; running: readonly string[]; activity: (id: string) => SessionActivity | undefined;
  renderRow: (row: Session, facts: string, describedBy?: string) => ReactNode;
  onOpen: (row: Session) => void; onStop: (row: Session) => Promise<unknown>; handOver: HandOver;
};
const perPage = 10, unknown = 'none';

export function AgentRuns({ agent, workspaces, rows, running, activity, renderRow, onOpen, onStop }: Omit<AgentSessions, 'handOver'> & { agent: string; workspaces: Workspace[] }) {
  const [turned, setTurned] = useState(0);
  const [wanted, setWanted] = useState('');
  const [side, setSide] = useState<'own' | 'sent'>();
  const stopping = useAction();
  const now = useNow();
  const own = byLatest(rows.filter(row => row.agent?.id === agent && !row.blank && !row.continued));
  const keyOf = (row: Session) => projectOf(row, workspaces).key ?? unknown;
  const placed = (row: Session) => workspaceProjectLabel(row, workspaces);
  const kinds = Object.entries(Object.groupBy(own, keyOf))
    .map(([value, rows]) => ({ value, label: value === unknown ? '未记录项目' : placed(rows![0]!) }))
    .sort((a, b) => Number(a.value === unknown) - Number(b.value === unknown));
  const picked = kinds.some(({ value }) => value === wanted) ? wanted : '';
  const sides = Object.groupBy(own.filter(row => !picked || keyOf(row) === picked), row => row.startedBy ? 'sent' : 'own');
  const seen = side ?? (own.every(row => row.startedBy) ? 'sent' : 'own');
  const byWork = Object.groupBy(sides[seen] ?? [], row => workText(activity(row.id)) ? 'work' : 'rest');
  const runs = [...byWork.work ?? [], ...byWork.rest ?? []];
  const page = Math.min(turned, Math.max(0, Math.ceil(runs.length / perPage) - 1));
  const shown = runs.slice(page * perPage, (page + 1) * perPage);
  const starter = (sent: Session) => {
    const { id } = sent, from = rows.find(row => row.id === sent.startedBy);
    return from ? <Button kind="plain" id={`from-${id}`} className="agents-run-from" onClick={() => onOpen(from)}>由「{from.title}」派发</Button>
      : <small id={`from-${id}`} className="agents-run-from">{stepStarter(sent) ?? '找不到派发它的会话'}</small>;
  };
  const facts = (row: Session) => [workText(activity(row.id)) ?? (row.archived ? '已归档' : '空闲'), placed(row),
    row.lastMessageAt !== undefined && relativeTime(row.lastMessageAt, now), ...ageFacts(row.age).map(({ text }) => text)].filter(Boolean).join(' · ');
  return <section className="agents-card agents-runs" aria-label="会话">
    <header><h2>会话</h2>
      {own.length > 0 && <span className="pf-inline-segments" role="group" aria-label="筛选会话">
        {([['own', '我创建的'], ['sent', '会话派发的']] as const).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={seen === value}
            onClick={() => { setSide(value); setTurned(0); }}
          >
            {label} {sides[value]?.length ?? 0}
          </button>
        ))}
      </span>}
      {kinds.length > 1 && <InlineSelect layout="bare" label="项目" value={picked} options={[{ value: '', label: '全部项目' }, ...kinds]}
        onChange={value => { setWanted(value); setTurned(0); return false; }} />}</header>
    {stopping.error && <ErrorDetail className="desktop-form-error">{stopping.error}</ErrorDetail>}
    {runs.length ? <ul>{shown.map(row => <li key={row.id}>{renderRow(row, facts(row), row.startedBy && `from-${row.id}`)}
      {running.includes(row.id) && <Button size="small" aria-label={`停止会话 ${row.title}`} busy={stopping.active === row.id} disabled={stopping.busy}
        onClick={() => void stopping.run(() => onStop(row), { key: row.id })}>停止</Button>}
      {row.startedBy && starter(row)}</li>)}</ul>
      : <p className="agents-empty">
        {!own.length
          ? '暂无使用它创建的会话。'
          : picked
            ? '此项目下暂无会话。'
            : seen === 'own'
              ? '暂无你创建的会话。'
              : '暂无其他会话派发的会话。'}
      </p>}
    {runs.length > perPage && <Pager page={page} shown={shown.length} perPage={perPage} total={String(runs.length)}
      more={(page + 1) * perPage < runs.length} onTurn={setTurned} />}
    {seen === 'sent' && runs.length > 0 && <p className="agents-empty">其他会话派发的任务，完成后结论会交回原会话。</p>}
  </section>;
}
