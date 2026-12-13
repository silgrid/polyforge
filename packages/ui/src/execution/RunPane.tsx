import { useState, type ComponentProps, type ReactNode } from 'react';
import { topics } from '@polyforge/events';
import { useTopic } from '../kit/index.ts';
import { errorText } from '@polyforge/contract';
import type { LedgerEntry, Run } from '@polyforge/execution';
import { RecordView } from '@polyforge/ui/session';
import { sessionRenderers } from '../session/SessionTools.tsx';
import { Button } from '../kit/ui/Button.tsx';
import { useSettingsAction } from '../kit/settings/ui.tsx';
import { ErrorDetail } from '../kit/ui/ErrorDetail.tsx';

type Project = { hub: string; project: string };
export type Question = Project & {
  id: string; read: boolean; from: string; text: string; ref?: { wi?: string; step?: string };
  options?: { id: string; label: string; recommended?: boolean }[];
};

type Ack = (id: string, reply?: string) => Promise<void>;

function OwnerCard({ item, ack }: { item: Question; ack: Ack }) {
  const [text, draft] = useState('');
  const action = useSettingsAction();
  const answer = (reply?: string) => void action.run(() => ack(item.id, reply));
  return <article>
    <strong>{item.from} {item.ref?.wi} {item.ref?.step}</strong>
    <p>{item.text}</p>
    {item.options?.map(option => <Button key={option.id} disabled={action.pending} onClick={() => answer(option.id)}>
      {option.label}{option.recommended && '（推荐）'}</Button>)}
    <form onSubmit={e => { e.preventDefault(); if (text.trim()) answer(text.trim()); }}>
      <textarea aria-label="答复" value={text} onChange={e => draft(e.target.value)} />
      <Button type="submit" disabled={action.pending || !text.trim()}>答复</Button>
      {!item.options?.length && <Button disabled={action.pending} onClick={() => answer()}>已读</Button>}
    </form>
    {action.error && <ErrorDetail detail={action.detail}>{action.error}</ErrorDetail>}
  </article>;
}

export function OwnerCards({ messages, ack }: { messages: readonly Question[]; ack: Ack }) {
  const unread = messages.filter(item => !item.read);
  return unread.length ? <section aria-label="待你确认"><h3>待你确认</h3>
    {unread.map(item => <OwnerCard key={item.id} item={item} ack={ack} />)}
  </section> : null;
}

export function ButlerPanel({ projects, messages, ack, conversation }: {
  projects: readonly Project[]; messages: readonly Question[]; ack: Ack; conversation: (scope: Project) => ReactNode;
}) {
  const [selected, select] = useState<string>();
  const key = (scope: Project) => `${scope.hub}/${scope.project}`;
  const active = projects.find(p => key(p) === selected) ?? projects[0];
  const pending = messages.filter(item => !item.read);
  return <section className="run-butlers" aria-label="管家">
    <div className="run-butler-tabs" role="tablist" aria-label="项目管家">
      {projects.map(scope => {
        const count = pending.filter(item => key(item) === key(scope)).length;
        return <button key={key(scope)} role="tab" aria-selected={active === scope} className="run-butler-tab"
          onClick={() => select(key(scope))}>{scope.project} · {scope.hub}{count > 0 && <span className="run-badge">{count}</span>}</button>;
      })}
    </div>
    {active ? <div className="run-butler" role="tabpanel" key={key(active)} aria-label={`${active.project} 的管家`}>
      <OwnerCards messages={pending.filter(item => key(item) === key(active))} ack={ack} />
      <div className="butler-session">{conversation(active)}</div>
    </div> : <p>没有映射的项目，管家未启动。</p>}
  </section>;
}

type Page = ComponentProps<typeof RecordView>['page'];
type ReadHistory = (session: string, signal: AbortSignal, before?: string) => Promise<Page>;

function StepRecord({ session, read }: { session: string; read: ReadHistory }) {
  const [page, setPage] = useState<Page>();
  const [failure, report] = useState('');
  const [depth, load] = useState(1);
  const [retry, again] = useState(0);
  useTopic(topics.session(session), async signal => {
    report('');
    try {
      let next = await read(session, signal);
      for (let i = 1; i < depth && next.hasMore && next.before && !signal.aborted; i++) {
        const older = await read(session, signal, next.before);
        next = { ...older, rows: [...older.rows, ...next.rows] };
      }
      if (!signal.aborted) setPage(next);
    } catch (reason) { if (!signal.aborted) report(errorText(reason)); }
  }, [depth, retry]);
  return <section aria-label="步骤记录" className="session-tools">
    {failure ? <ErrorDetail>{failure}<Button onClick={() => again(n => n + 1)}>重试</Button></ErrorDetail>
      : !page ? '正在读取…' : page.hasMore && page.before && <Button onClick={() => load(n => n + 1)}>加载更早记录</Button>}
    {page && <RecordView page={page} render={sessionRenderers(session, report)} />}
  </section>;
}

const labels = { next: '推进', rework: '返工', park: '暂停', done: '完成', fail: '失败' };
export function RunPane({ run, ledger, readHistory }: {
  run: Run; ledger: readonly LedgerEntry[]; readHistory: ReadHistory;
}) {
  const [selected, select] = useState<string>();
  return <section aria-label="运行态">
    <h3>{run.wi} · {run.step} · 第 {run.round} 轮</h3>
    <p>{run.awaiting === 'owner' ? '待你确认' : run.awaiting === 'butler' ? '等待管家' : run.status}</p>
    <ol aria-label="决定台账">{ledger.map(({ seq, change, at }) => {
      if (change.kind === 'step.started') return <li key={seq}>
        <Button aria-expanded={selected === change.session} onClick={() => select(selected === change.session ? undefined : change.session)}>
          查看 {change.step} 会话</Button>
        {selected === change.session && <StepRecord session={change.session} read={readHistory} />}
      </li>;
      if (change.kind !== 'decision') return null;
      return <li key={seq}><time>{at}</time> <strong>{labels[change.action]} {change.target}</strong>
        <p>{change.why}</p>{change.perOwner && <blockquote>{change.perOwner}</blockquote>}
        {change.evidence?.map(path => <code key={path}>{path}</code>)}
      </li>;
    })}</ol>
  </section>;
}
