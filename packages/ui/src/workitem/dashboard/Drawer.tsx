import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import type { AgentRun, Harness, LinkLetter, LinkNode, RunState, TaskRun } from '@polyforge/contract';
import { formatDuration, relativeTime, type OpenWorkItem } from '@polyforge/ui/kit/browser';
import { BackIcon, Button, CloseIcon } from '@polyforge/ui/kit/components';
import type {
  DashboardReads,
  DashboardWaitingAsk,
  DrawerContent,
  DrawerTicket,
  DrawerTicketEntry,
  HubOption,
} from './board.ts';
import { projectDisplay, projectKey, runStatusText, ticketMovedAt } from './board.ts';
import { TicketDrawer } from './TicketDrawer.tsx';
import { idleText } from './words.ts';

const LIST_LIMIT = 40;

type Props = {
  open?: DrawerContent;
  now: number;
  phone: boolean;
  hubs: readonly HubOption[];
  reads: DashboardReads;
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

function ticketRowSummary(entry: DrawerTicketEntry, now: number, hubs: readonly HubOption[]): string {
  const { hub, ticket, work, people } = entry;
  const owner = ticket.owner ? (people?.[ticket.owner] ?? ticket.owner) : undefined;
  const activeStep = work?.steps?.find(step => step.state === 'now' || step.state === 'wait' || step.state === 'failed')?.name;
  const step = activeStep ?? ticket.step;
  const idle = idleText(ticketMovedAt(ticket, work), ticket.at, now);
  return [
    ticket.slug,
    projectDisplay(projectKey(hub, ticket.project), hubs),
    owner,
    step,
    idle,
  ].filter(Boolean).join(' · ');
}

function resolveTicketEntry(open: DrawerTicket, reads: DashboardReads): DrawerTicketEntry | undefined {
  const slice = reads.tickets.find(item => item.profile === open.hub);
  const ticket = slice?.value?.tickets.find(item => item.id === open.id);
  const work = reads.work.value?.work.find(item => item.hub === open.hub && item.wi === open.id);
  if (ticket) {
    return {
      hub: open.hub,
      ticket,
      work: work ?? open.fallback?.work,
      people: slice?.value?.people ?? open.fallback?.people,
    };
  }
  return open.fallback;
}

function DrawerSection<T>({
  label, items, keyOf, render,
}: {
  label: string;
  items?: readonly T[];
  keyOf: (item: T, index: number) => string;
  render: (item: T) => ReactNode;
}) {
  if (!items || items.length === 0) return null;
  return <section>
    <h4>{label} {items.length}</h4>
    <ul className="lines">
      {items.slice(0, LIST_LIMIT).map((item, index) => <li key={keyOf(item, index)}>{render(item)}</li>)}
    </ul>
    {items.length > LIST_LIMIT && <p className="blank">只列最近 {LIST_LIMIT} 条。</p>}
  </section>;
}

export function Drawer({
  open, now, phone, hubs, reads, waitingAsks, onClose, onBack, onOpenTicket, onOpenSession, onOpenWorkItem, renderSessionMark,
}: Props) {
  const isOpen = Boolean(open);
  const panelRef = useRef<HTMLElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);

  const stepBack = useCallback(() => {
    if (!open) return;
    if (open.back) onBack();
    else onClose();
  }, [open, onBack, onClose]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    const panel = panelRef.current;
    if (!panel) return;
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!panel.matches(':popover-open')) panel.showPopover();
    panel.focus({ preventScroll: true });
    return () => {
      if (panel.matches(':popover-open')) panel.hidePopover();
      const target = returnFocus.current;
      returnFocus.current = null;
      if (target?.isConnected) target.focus({ preventScroll: true });
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      stepBack();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen, stepBack]);

  const nodeNames = useMemo(() => {
    const map = new Map<string, string>();
    const add = (nodes?: readonly LinkNode[]) => {
      for (const node of nodes ?? []) map.set(node.id, node.name);
    };
    add(reads.links.value?.nodes);
    add(reads.team.value?.nodes);
    if (open?.kind === 'list') add(open.nodes);
    return map;
  }, [open, reads.links.value?.nodes, reads.team.value?.nodes]);

  if (!open) return null;

  const ticketEntry = open.kind === 'ticket' ? resolveTicketEntry(open, reads) : undefined;
  const title = open.kind === 'ticket' ? (ticketEntry?.ticket.title ?? open.id) : open.title;
  const nodeLabel = (id: string) => nodeNames.get(id) ?? id;

  return <>
    <button type="button" className="drawer-scrim" aria-label="关闭小窗" onClick={onClose} />
    <aside
      ref={panelRef}
      className="drawer"
      popover="manual"
      role="dialog"
      aria-label={title}
      tabIndex={-1}
      data-phone={phone || undefined}
    >
      <header>
        {open.back && <Button kind="icon" size="small" aria-label="返回" data-back-action="" icon={<BackIcon />} onClick={onBack} />}
        <h2>{title}</h2>
        <Button kind="icon" size="small" aria-label="关闭" icon={<CloseIcon />} onClick={onClose} />
      </header>
      <div className="drawer-body">
        {open.kind === 'ticket'
          ? ticketEntry
            ? <TicketDrawer
              key={`${open.hub}/${open.id}`}
              entry={ticketEntry}
              initialStory={open.story}
              now={now}
              hubs={hubs}
              waitingAsks={waitingAsks}
              onOpenSession={onOpenSession}
              onOpenWorkItem={onOpenWorkItem}
              renderSessionMark={renderSessionMark}
            />
            : <p className="blank">找不到这张工单。</p>
          : <>
            <DrawerSection
              label="票"
              items={open.tickets}
              keyOf={entry => `${entry.hub}/${entry.ticket.id}`}
              render={entry => <button type="button" className="line" onClick={() => onOpenTicket(entry)}>
                <span>
                  <strong>{entry.ticket.title}</strong>
                  <small>{ticketRowSummary(entry, now, hubs)}</small>
                </span>
              </button>}
            />
            <DrawerSection
              label="任务"
              items={open.tasks}
              keyOf={task => task.id}
              render={task => {
                if (task.session) {
                  const sessionId = task.session;
                  return <button type="button" className="line" onClick={() => onOpenSession(sessionId)}>
                    <span>
                      <strong>{task.name}</strong>
                      <small>{taskSummary(task, now, hubs)}</small>
                    </span>
                  </button>;
                }
                return <div className="line">
                  <strong>{task.name}</strong>
                  <small>{taskSummary(task, now, hubs)}</small>
                </div>;
              }}
            />
            <DrawerSection
              label="会话"
              items={open.runs}
              keyOf={run => run.session}
              render={run => <button type="button" className="line" disabled={run.gone} onClick={() => onOpenSession(run.session)}>
                {renderSessionMark(run.harness, run.state)}
                <span>
                  <strong>{run.title}</strong>
                  <small>{runSummary(run, now)}</small>
                </span>
                <span className="state" data-state={run.state ?? 'done'}><i />{runStatusText(run)}</span>
              </button>}
            />
            <DrawerSection
              label="会话"
              items={open.sessions}
              keyOf={item => item.session}
              render={item => <button type="button" className="line" disabled={item.gone} onClick={() => onOpenSession(item.session)}>
                {renderSessionMark(item.harness)}
                <span>
                  <strong>{item.title}</strong>
                  {item.meta && <small>{item.meta}</small>}
                </span>
                {item.value && <small>{item.value}</small>}
              </button>}
            />
            <DrawerSection
              label="信"
              items={open.letters}
              keyOf={(letter, index) => `${letter.session}-${letter.at}-${index}`}
              render={letter => <button type="button" className="line" onClick={() => onOpenSession(letter.session)}>
                <span>
                  <strong>{nodeLabel(letter.from)} → {nodeLabel(letter.to)}</strong>
                  <small>{letterSummary(letter, now, hubs)}</small>
                </span>
              </button>}
            />
            {open.records && open.records.items.length > 0 && <section>
              <h4>{open.records.label}</h4>
              <ul className="lines">
                {open.records.items.slice(0, LIST_LIMIT).map((item, index) => <li key={`${item.title}-${item.detail ?? ''}-${index}`}>
                  <div className="line">
                    <strong>{item.title}</strong>
                    {item.detail && <small>{item.detail}</small>}
                  </div>
                </li>)}
              </ul>
              {open.records.items.length > LIST_LIMIT && <p className="blank">只列最近 {LIST_LIMIT} 条。</p>}
              {open.records.note && <p className="blank">{open.records.note}</p>}
            </section>}
            {!open.tickets?.length && !open.tasks?.length && !open.runs?.length && !open.letters?.length && !open.records?.items.length && (
              <p className="blank">这段时间没有记录。</p>
            )}
          </>}
      </div>
    </aside>
  </>;
}
