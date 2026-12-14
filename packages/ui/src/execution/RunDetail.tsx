import { useState, type ComponentProps } from 'react';
import { topics } from '@polyforge/events';
import { useTopic } from '../kit/index.ts';
import { errorText } from '@polyforge/contract';
import type { LedgerEntry, Run } from '@polyforge/execution';
import { RecordView } from '@polyforge/ui/session';
import { sessionRenderers } from '../session/SessionTools.tsx';
import { Button } from '../kit/ui/Button.tsx';
import { ErrorDetail } from '../kit/ui/ErrorDetail.tsx';
import { ButlerAsk } from './ButlerAsk.tsx';
import type { ButlerPending } from './butler-client.ts';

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
export function RunDetail({ run, ledger, readHistory, asks, answer, stepLabel }: {
  run: Run; ledger: readonly LedgerEntry[]; readHistory: ReadHistory;
  /** The owner's unanswered questions of this run (the butler's inbox): the run awaiting the owner asks them as cards. */
  asks?: readonly ButlerPending[];
  /** Answers one of them; the next read (a mailbox topic) brings the run's new state. */
  answer?: (id: string, reply?: string) => Promise<void>;
  stepLabel?: (name: string) => string;
}) {
  const [selected, select] = useState<string>();
  return <section aria-label="运行态">
    <h3>{run.wi} · {run.step} · 第 {run.round} 轮</h3>
    {run.awaiting === 'owner' && asks?.length && answer
      ? <div className="butler-asks">{asks.map(item => <ButlerAsk key={item.id} item={item} stepLabel={stepLabel}
        onAnswer={async option => { await answer(item.id, option.id || undefined); }} />)}</div>
      : <p>{run.awaiting === 'owner' ? '待你确认' : run.awaiting === 'butler' ? '等待管家' : run.status}</p>}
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
