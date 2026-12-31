import { useEffect } from 'react';
import type { ReactNode } from 'react';
import type { AgentRun, Harness, LinkLetter, RunState, TaskRun } from '@polyforge/contract';
import { formatDuration, relativeTime, useBackLayer, type OpenWorkItem } from '@polyforge/ui/kit/browser';
import { BackIcon, Button, CloseIcon } from '@polyforge/ui/kit/components';
import type { DashboardWaitingAsk, DrawerContent, DrawerTicketEntry, HubOption } from './board.ts';
import { failReasonLabels, projectDisplay, projectKey, runStateLabels } from './board.ts';
import { TicketDrawer } from './TicketDrawer.tsx';

const LIST_LIMIT = 40;

type Props = {
  open?: DrawerContent;
  now: number;
  hubs: readonly HubOption[];
  waitingAsks: readonly DashboardWaitingAsk[];
  onClose: () => void;
  onBack: () => void;
  onOpenTicket: (entry: DrawerTicketEntry) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenWorkItem?: OpenWorkItem;
  renderSessionMark: (harness: Harness, state?: RunState) => ReactNode;
};

function runSummary(run: AgentRun, now: number): string {
  const parts = [run.agent?.name ?? '临时会话'];
  if (run.worked !== undefined) parts.push(formatDuration(run.worked, true));
  parts.push(relativeTime(run.at, now, 'page'));
  return parts.join(' · ');
}

function runStateWord(run: AgentRun): string {
  if (!run.state) return '没记';
  if (run.state === 'failed' && run.why) return `没做成 · ${failReasonLabels[run.why]}`;
  return runStateLabels[run.state];
}

function taskSummary(task: TaskRun, now: number, hubs: readonly HubOption[]): string {
  const parts: string[] = [];
  if (task.project) parts.push(projectDisplay(task.project, hubs));
  parts.push(relativeTime(task.at, now, 'page'));
  return parts.join(' · ');
}

function letterSummary(letter: LinkLetter, now: number, hubs: readonly HubOption[]): string {
  const parts: string[] = [];
  if (letter.project) parts.push(projectDisplay(letter.project, hubs));
  if (letter.wi) parts.push(letter.wi);
  parts.push(relativeTime(letter.at, now, 'page'));
  return parts.join(' · ');
}

export function Drawer({
  open, now, hubs, waitingAsks, onClose, onBack, onOpenTicket, onOpenSession, onOpenWorkItem, renderSessionMark,
}: Props) {
  useBackLayer('detail', Boolean(open), () => {
    if (!open) return false;
    if (open.back) onBack();
    else onClose();
    return true;
  });

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      if (open.back) onBack();
      else onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onBack, onClose]);

  if (!open) return null;

  const title = open.kind === 'ticket' ? open.ticket.title : open.title;

  return <>
    <button type="button" className="drawer-scrim" aria-label="关闭小窗" onClick={onClose} />
    <aside className="drawer" role="dialog" aria-label={title}>
      <header>
        {open.back && <Button kind="icon" size="small" aria-label="返回" icon={<BackIcon />} onClick={onBack} />}
        <h2>{title}</h2>
        <Button kind="icon" size="small" aria-label="关闭" icon={<CloseIcon />} onClick={onClose} />
      </header>
      <div className="drawer-body">
        {open.kind === 'ticket'
          ? <TicketDrawer
            entry={open}
            now={now}
            hubs={hubs}
            waitingAsks={waitingAsks}
            onOpenSession={onOpenSession}
            onOpenWorkItem={onOpenWorkItem}
            renderSessionMark={renderSessionMark}
          />
          : <>
            {open.tickets && open.tickets.length > 0 && <section>
              <h4>票 {open.tickets.length}</h4>
              <ul className="lines">
                {open.tickets.slice(0, LIST_LIMIT).map(entry => <li key={`${entry.hub}/${entry.ticket.id}`}>
                  <button type="button" className="line" onClick={() => onOpenTicket(entry)}>
                    <span>
                      <strong>{entry.ticket.title}</strong>
                      <small>{entry.ticket.slug} · {projectDisplay(projectKey(entry.hub, entry.ticket.project), hubs)}</small>
                    </span>
                  </button>
                </li>)}
              </ul>
              {open.tickets.length > LIST_LIMIT && <p className="blank">只列最近 {LIST_LIMIT} 条。</p>}
            </section>}
            {open.tasks && open.tasks.length > 0 && <section>
              <h4>任务 {open.tasks.length}</h4>
              <ul className="lines">
                {open.tasks.slice(0, LIST_LIMIT).map(task => <li key={task.id}>
                  {task.session
                    ? <button type="button" className="line" onClick={() => onOpenSession(task.session!)}>
                      <span><strong>{task.name}</strong><small>{taskSummary(task, now, hubs)}</small></span>
                    </button>
                    : <div className="line"><strong>{task.name}</strong><small>{taskSummary(task, now, hubs)}</small></div>}
                </li>)}
              </ul>
              {open.tasks.length > LIST_LIMIT && <p className="blank">只列最近 {LIST_LIMIT} 条。</p>}
            </section>}
            {open.runs && open.runs.length > 0 && <section>
              <h4>会话 {open.runs.length}</h4>
              <ul className="lines">
                {open.runs.slice(0, LIST_LIMIT).map(run => <li key={run.session}>
                  <button type="button" className="line" disabled={run.gone} onClick={() => onOpenSession(run.session)}>
                    {renderSessionMark(run.harness, run.state)}
                    <span>
                      <strong>{run.title}</strong>
                      <small>{runSummary(run, now)}</small>
                    </span>
                    <span className="state" data-state={run.state ?? 'done'}><i />{runStateWord(run)}</span>
                  </button>
                </li>)}
              </ul>
              {open.runs.length > LIST_LIMIT && <p className="blank">只列最近 {LIST_LIMIT} 条。</p>}
            </section>}
            {open.letters && open.letters.length > 0 && <section>
              <h4>信 {open.letters.length}</h4>
              <ul className="lines">
                {open.letters.slice(0, LIST_LIMIT).map((letter, index) => <li key={`${letter.session}-${letter.at}-${index}`}>
                  <button type="button" className="line" onClick={() => onOpenSession(letter.session)}>
                    <span>
                      <strong>{letter.from} → {letter.to}</strong>
                      <small>{letterSummary(letter, now, hubs)}</small>
                    </span>
                  </button>
                </li>)}
              </ul>
              {open.letters.length > LIST_LIMIT && <p className="blank">只列最近 {LIST_LIMIT} 条。</p>}
            </section>}
          </>}
      </div>
    </aside>
  </>;
}
