import { useState } from 'react';
import type { ReactNode } from 'react';
import type { DashTicket, Harness, RunState, TrailRow } from '@polyforge/contract';
import { formatDuration, usePolledRead, type OpenWorkItem } from '@polyforge/ui/kit/browser';
import { Button, SafeSessionMarkdown } from '@polyforge/ui/kit/components';
import type { DashboardWaitingAsk, DrawerTicketEntry, HubOption } from './board.ts';
import { failReasonLabels, isLiveRun, projectDisplay, projectKey, ticketEffectiveAt, ticketMovedAt, turnEnd } from './board.ts';
import { SliceBody } from './parts/index.ts';
import { readTicketItem, readTrail } from './reads.ts';
import { idleText, whenText } from './words.ts';

export function ticketIdleNote(entry: Pick<DrawerTicketEntry, 'ticket' | 'work'>, now: number, hasAsk = false): string | undefined {
  const effectiveAt = ticketEffectiveAt(entry.ticket, entry.work, hasAsk);
  const idleLabel = idleText(ticketMovedAt(entry.ticket, entry.work), effectiveAt, now);
  return idleLabel ? `${idleLabel}，没有智能体接着做。` : undefined;
}

export function trailEmptyText(ticket: Pick<DashTicket, 'started' | 'closed'>): string {
  return ticket.started === undefined && ticket.closed === undefined
    ? '还没开工，前面还有工单在做。'
    : '没有记到派活记录。';
}

type Props = {
  entry: DrawerTicketEntry;
  initialStory?: 'order' | 'time';
  now: number;
  hubs: readonly HubOption[];
  waitingAsks: readonly DashboardWaitingAsk[];
  onOpenSession: (sessionId: string) => void;
  onOpenWorkItem?: OpenWorkItem;
  renderSessionMark: (harness: Harness, state?: RunState) => ReactNode;
};

function trailHeading(row: TrailRow): string {
  if (row.kind === 'filed') return '建工单';
  if (row.kind === 'claimed') return row.from ? `${row.from} 领工单` : '领工单';
  if (row.kind === 'closed') return '关工单';
  if (row.kind === 'wait') return row.from ? `${row.from} 等你` : '等你答复';
  if (row.kind === 'returned') return `${row.from ?? '审查'} → ${row.to ?? '执行'}`;
  return [row.from, row.to].filter(Boolean).join(' → ') || '派活';
}

function trailTone(row: TrailRow): string {
  if (row.kind === 'returned') return 'back';
  if (row.kind === 'wait') return 'wait';
  if (row.kind === 'closed') return 'good';
  if (row.state === 'failed' || row.state === 'broken') return 'bad';
  if (row.state === 'running' || row.state === 'awaiting') return 'now';
  return '';
}

function trailMark(row: TrailRow): string {
  if (row.kind === 'returned') return row.round ? `第 ${row.round} 轮被打回` : '被打回';
  if (row.state === 'failed') return `没做成${row.why ? ` · ${failReasonLabels[row.why]}` : ''}`;
  if (row.state === 'running') return '在跑';
  if (row.state === 'awaiting') return '等你答复';
  if (row.state === 'stopped') return '被停下';
  if (row.state === 'broken') return '中途断了';
  return '';
}

function trailSubtitle(row: TrailRow, now: number): string {
  const parts: string[] = [];
  if (row.step) parts.push(row.step);
  if (row.kind === 'start' && row.round && row.round > 1) parts.push(`第 ${row.round} 轮`);
  if (row.end !== undefined) parts.push(formatDuration(row.end - row.at, true));
  else if (row.state === 'running') parts.push(formatDuration(now - row.at, true));
  if (row.text) parts.push(row.text);
  return parts.join(' · ');
}

function OrderTrail({ rows, now, onOpenSession }: { rows: readonly TrailRow[]; now: number; onOpenSession: (id: string) => void }) {
  return <ol className="trail">
    {rows.map((row, index) => {
      const tone = trailTone(row);
      const mark = trailMark(row);
      const sub = trailSubtitle(row, now);
      const body = <>
        <time>{whenText(row.at, now)}</time>
        <i data-tone={tone} />
        <span>
          <strong>{trailHeading(row)}</strong>
          {mark && <em data-tone={tone}>{mark}</em>}
          {sub && <small>{sub}</small>}
        </span>
      </>;
      return <li key={`${row.kind}-${row.at}-${index}`}>
        {row.session ? <button type="button" onClick={() => onOpenSession(row.session!)}>{body}</button> : <div>{body}</div>}
      </li>;
    })}
  </ol>;
}

function TimeTrail({ rows, now, onOpenSession, renderSessionMark }: {
  rows: readonly TrailRow[];
  now: number;
  onOpenSession: (id: string) => void;
  renderSessionMark: Props['renderSessionMark'];
}) {
  if (rows.length === 0) return <p className="blank">没有可比较用时的派活记录。</p>;
  const longest = Math.max(1, ...rows.map(row => Math.max(0, turnEnd(row, now) - row.at)));
  return <ol className="story">
    {rows.map((row, index) => {
      const hasSpan = row.end !== undefined || isLiveRun(row);
      const span = hasSpan ? Math.max(0, turnEnd(row, now) - row.at) : 0;
      const pct = Math.max(4, Math.round((span / longest) * 100));
      const durationText = hasSpan ? formatDuration(span, true) : row.state === 'broken' ? '中途断了' : '没记';
      return <li key={`${row.at}-${index}`}>
        <button type="button" disabled={!row.session} onClick={() => row.session && onOpenSession(row.session)}>
          {row.harness ? renderSessionMark(row.harness, row.state) : <span />}
          <span className="story-text">
            <strong>{row.to ?? row.step ?? '智能体'}</strong>
            <small>{whenText(row.at, now)}</small>
          </span>
          <span className="story-bar">
            {hasSpan && <i data-state={row.state ?? 'done'} style={{ width: `${pct}%` }} />}
          </span>
          <small>{durationText}</small>
        </button>
      </li>;
    })}
  </ol>;
}

function TicketBodyFoot({ hub, ticket, hubs, onOpenWorkItem }: Pick<Props, 'hubs' | 'onOpenWorkItem'> & {
  hub: string;
  ticket: DrawerTicketEntry['ticket'];
}) {
  const key = `${hub}/${ticket.id}`;
  const [bodyKey, setBodyKey] = useState<string>();
  const wantBody = bodyKey === key;
  const body = usePolledRead(wantBody ? key : undefined, (_k, signal) => readTicketItem(hub, ticket.id, signal));
  const hubInfo = hubs.find(item => item.profile === hub);
  const boundProjects = hubInfo?.boundProjects ?? hubInfo?.projects ?? [];
  const canOpen = Boolean(onOpenWorkItem && boundProjects.includes(ticket.project));
  return <section className="drawer-content-foot">
    {!wantBody
      ? <Button size="small" onClick={() => setBodyKey(key)}>看工单内容</Button>
      : <SliceBody slice={body} what="工单正文">
        <div className="drawer-ticket-body">
          <h4>正文</h4>
          {body.value?.item.content?.trim()
            ? <SafeSessionMarkdown text={body.value.item.content} />
            : <p className="blank">这张工单没有写正文。</p>}
        </div>
      </SliceBody>}
    {canOpen && onOpenWorkItem && <button
      type="button"
      className="go"
      onClick={() => onOpenWorkItem(ticket.id, { profile: hub, project: ticket.project, slug: ticket.slug })}
    >在「工单」中打开</button>}
  </section>;
}

export function TicketDrawer({
  entry, initialStory, now, hubs, waitingAsks, onOpenSession, onOpenWorkItem, renderSessionMark,
}: Props) {
  const { hub, ticket, work, people } = entry;
  const [story, setStory] = useState<'order' | 'time'>(initialStory ?? 'order');
  const trail = usePolledRead(`${hub}/${ticket.id}`, (_key, signal) => readTrail(hub, ticket.id, signal));
  const rows = trail.value?.rows ?? [];
  const startRows = rows.filter(row => row.kind === 'start');
  const asks = waitingAsks.filter(ask => ask.profile === hub && (ask.wi === ticket.id || ask.wi === ticket.slug));
  const idleNote = ticketIdleNote(entry, now, asks.length > 0);
  const ownerName = ticket.owner ? (people?.[ticket.owner] ?? ticket.owner) : undefined;
  const summary = [ticket.slug, projectDisplay(projectKey(hub, ticket.project), hubs), ownerName, work?.main?.title]
    .filter(Boolean).join(' · ');

  return <>
    <p className="side-sum">{summary}</p>
    {work?.steps && work.steps.length > 0 && <ol className="big-steps">
      {work.steps.map(step => <li key={step.name} data-s={step.state === 'failed' ? 'idle' : step.state}><i />{step.name}</li>)}
    </ol>}
    {asks.length > 0 && <ul className="asks">{asks.map(ask => <li key={ask.id}>{ask.render()}</li>)}</ul>}
    {asks.length === 0 && work?.wait && <p className="side-note">
      {work.wait.what}（已等 {formatDuration(now - work.wait.at, true)}）
    </p>}
    {idleNote && <p className="side-note" data-idle="">{idleNote}</p>}
    <div className="story-head">
      <h4>智能体做了什么</h4>
      <div className="pf-inline-segments" role="group" aria-label="怎么列">
        <button type="button" aria-pressed={story === 'order'} onClick={() => setStory('order')}>按先后</button>
        <button type="button" aria-pressed={story === 'time'} onClick={() => setStory('time')}>看用时</button>
      </div>
    </div>
    <SliceBody
      slice={trail}
      what="执行先后"
      empty={rows.length === 0}
      emptyText={trailEmptyText(ticket)}
    >
      {story === 'order'
        ? <OrderTrail rows={rows} now={now} onOpenSession={onOpenSession} />
        : <TimeTrail rows={startRows} now={now} onOpenSession={onOpenSession} renderSessionMark={renderSessionMark} />}
    </SliceBody>
    {trail.value?.pruned && <p className="blank">更早的步骤记录已清理。</p>}
    <TicketBodyFoot hub={hub} ticket={ticket} hubs={hubs} onOpenWorkItem={onOpenWorkItem} />
  </>;
}
