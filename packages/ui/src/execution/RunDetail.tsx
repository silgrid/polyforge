import { useState, type ReactNode } from 'react';
import type { LedgerEntry, Run } from '@polyforge/execution';
import { Button } from '../kit/ui/Button.tsx';
import { ButlerAskJump } from './ButlerAsk.tsx';
import type { ButlerPending } from './butler-client.ts';
import type { AskJump } from './ButlerAsk.tsx';

const labels = { next: '推进', rework: '返工', accept: '送验', park: '暂停', done: '完成', fail: '失败' };
export function RunDetail({ run, ledger, renderStep, asks, onAskJump, stepLabel }: {
  run: Run; ledger: readonly LedgerEntry[];
  /** Renders a Step session by id in the app's record-mode SessionPanel. */
  renderStep: (session: string) => ReactNode;
  /** The owner's unanswered questions of this run (the butler's inbox): shown as a jump to their cards, never answered here. */
  asks?: readonly ButlerPending[];
  /** Opens the butler's card for one of them (cell, project, ask id). */
  onAskJump?: (target: AskJump) => void;
  stepLabel?: (name: string) => string;
}) {
  const [selected, select] = useState<string>();
  const decisions = ledger.filter(entry => entry.change.kind === 'decision').map(entry => entry.change);
  const last = decisions.at(-1);
  const prior = decisions.at(-2);
  const rejected = last?.kind === 'decision' && last.action === 'rework' && prior?.kind === 'decision' && prior.action === 'accept'
    ? last.why : undefined;
  const state = run.awaiting === 'owner' ? '待你确认' : run.awaiting === 'butler' ? '等待管家' : run.awaiting === 'acceptance' ? '待验收' : run.status;
  return <section aria-label="运行态">
    <h3>{run.wi} · {run.step} · 第 {run.round} 轮</h3>
    {run.awaiting === 'owner' && asks?.length
      ? <ButlerAskJump asks={asks} onJump={onAskJump} />
      : <p>{state}</p>}
    {rejected && <p className="run-acceptance-rejected">验收不过：{rejected}</p>}
    <ol aria-label="决定台账">{ledger.map(({ seq, change, at }) => {
      if (change.kind === 'step.started') return <li key={seq}>
        <Button aria-expanded={selected === change.session} onClick={() => select(selected === change.session ? undefined : change.session)}>
          查看 {change.step} 会话</Button>
        {selected === change.session && renderStep(change.session)}
      </li>;
      if (change.kind !== 'decision') return null;
      return <li key={seq}><time>{at}</time> <strong>{labels[change.action]} {change.target}</strong>
        <p>{change.why}</p>{change.perOwner && <blockquote>{change.perOwner}</blockquote>}
        {change.evidence?.map(path => <code key={path}>{path}</code>)}
      </li>;
    })}</ol>
  </section>;
}
