import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { DashboardItem, Harness, RunState, TrailRow } from '@polyforge/contract';
import { formatDuration, HostError, relativeTime, usePolledRead, type OpenWorkItem } from '@polyforge/ui/kit/browser';
import { Button, Loading, ReadError, SafeSessionMarkdown } from '@polyforge/ui/kit/components';
import type { DashboardWaitingAsk, DrawerTicketEntry, HubOption } from './board.ts';
import { failReasonLabels, projectDisplay, projectKey, ticketMovedAt } from './board.ts';
import { readTicketItem, readTrail } from './reads.ts';
import { idleText } from './words.ts';

export function ticketIdleNote(entry: Pick<DrawerTicketEntry, 'ticket' | 'work'>, now: number): string | undefined {
  const idleLabel = idleText(ticketMovedAt(entry.ticket, entry.work), entry.ticket.at, now);
  return idleLabel ? `${idleLabel}，没有智能体接着做。` : undefined;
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
  if (row.kind === 'filed') return '建票';
  if (row.kind === 'claimed') return row.from ? `${row.from} 领票` : '领票';
  if (row.kind === 'closed') return '关票';
  if (row.kind === 'wait') return row.from ? `${row.from} 等你` : '等你回答';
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
  if (row.state === 'awaiting') return '等你回答';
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

export function TicketDrawer({
  entry, initialStory, now, hubs, waitingAsks, onOpenSession, onOpenWorkItem, renderSessionMark,
}: Props) {
  const { hub, ticket, work, people } = entry;
  const [story, setStory] = useState<'order' | 'time'>(initialStory ?? 'order');
  const [bodyState, setBodyState] = useState<{ loading: boolean; item?: DashboardItem['item']; error?: HostError }>();
  const bodyAbort = useRef<AbortController>(undefined);

  useEffect(() => () => bodyAbort.current?.abort(), []);

  const trailKey = `${hub}/${ticket.id}`;
  const trail = usePolledRead(trailKey, (_key, signal) => readTrail(hub, ticket.id, signal));
  const rows = trail.value?.rows ?? [];
  const startRows = rows.filter(row => row.kind === 'start');
  const longest = Math.max(1, ...startRows.map(row => (row.end ?? now) - row.at));

  const idleNote = ticketIdleNote(entry, now);
  const ownerName = ticket.owner ? (people?.[ticket.owner] ?? ticket.owner) : undefined;
  const asks = waitingAsks.filter(ask => ask.profile === hub && (ask.wi === ticket.id || ask.wi === ticket.slug));
  const hubInfo = hubs.find(item => item.profile === hub);
  const boundProjects = hubInfo?.boundProjects ?? hubInfo?.projects ?? [];
  const canOpenWorkItem = Boolean(onOpenWorkItem && boundProjects.includes(ticket.project));
  const summary = [
    ticket.slug,
    projectDisplay(projectKey(hub, ticket.project), hubs),
    ownerName,
    work?.main?.title,
  ].filter(Boolean).join(' · ');

  async function loadContent() {
    bodyAbort.current?.abort();
    const controller = new AbortController();
    bodyAbort.current = controller;
    setBodyState({ loading: true });
    try {
      const reply = await readTicketItem(hub, ticket.id, controller.signal);
      if (!controller.signal.aborted) setBodyState({ loading: false, item: reply.item });
    } catch (error) {
      if (controller.signal.aborted) return;
      const hostError = error instanceof HostError ? error : new HostError('无法读取工单正文。');
      setBodyState({ loading: false, error: hostError });
    }
  }

  return <>
    <p className="side-sum">{summary}</p>
    {work?.steps && work.steps.length > 0 && <ol className="big-steps">
      {work.steps.map(step => {
        const state = step.state === 'failed' ? 'idle' : step.state;
        return <li key={step.name} data-s={state}><i />{step.name}</li>;
      })}
    </ol>}
    {asks.length > 0 && <ul className="asks">
      {asks.map(ask => <li key={ask.id}>{ask.render()}</li>)}
    </ul>}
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
    {trail.reading && !trail.value && <Loading what="执行先后" />}
    {trail.error && <ReadError error={trail.error} retry={trail.refresh} what="无法读取先后" />}
    {trail.value && rows.length === 0 && <p className="blank">
      {ticket.started === undefined ? '还没开工，前面还有票在做。' : '没有记到派活记录。'}
    </p>}
    {trail.value && rows.length > 0 && (story === 'order'
      ? <ol className="trail">
        {rows.map((row, index) => {
          const tone = trailTone(row);
          const mark = trailMark(row);
          const sub = trailSubtitle(row, now);
          const body = <>
            <time>{relativeTime(row.at, now, 'page')}</time>
            <i data-tone={tone} />
            <span>
              <strong>{trailHeading(row)}</strong>
              {mark && <em data-tone={tone}>{mark}</em>}
              {sub && <small>{sub}</small>}
            </span>
          </>;
          return <li key={`${row.kind}-${row.at}-${index}`}>
            {row.session
              ? <button type="button" onClick={() => onOpenSession(row.session!)}>{body}</button>
              : <div>{body}</div>}
          </li>;
        })}
      </ol>
      : startRows.length > 0
        ? <ol className="story">
          {startRows.map((row, index) => {
            const span = Math.max(0, (row.end ?? now) - row.at);
            const pct = Math.max(4, Math.round((span / longest) * 100));
            return <li key={`${row.at}-${index}`}>
              <button type="button" disabled={!row.session} onClick={() => row.session && onOpenSession(row.session)}>
                {row.harness ? renderSessionMark(row.harness, row.state) : <span />}
                <span className="story-text">
                  <strong>{row.to ?? row.step ?? '智能体'}</strong>
                  <small>{relativeTime(row.at, now, 'page')}</small>
                </span>
                <span className="story-bar">
                  <i data-state={row.state ?? 'done'} style={{ width: `${pct}%` }} />
                </span>
                <small>{formatDuration(span, true)}</small>
              </button>
            </li>;
          })}
        </ol>
        : <p className="blank">没有可比较用时的派活记录。</p>)}
    {trail.value?.pruned && <p className="blank">更早的步骤记录已清理。</p>}
    <section className="drawer-content-foot">
      {!bodyState && <Button size="small" onClick={() => void loadContent()}>看票的内容</Button>}
      {bodyState?.loading && <Loading what="工单正文" />}
      {bodyState?.error && <ReadError error={bodyState.error} retry={() => void loadContent()} what="无法读取正文" />}
      {bodyState?.item && <div className="drawer-ticket-body">
        <h4>正文</h4>
        {bodyState.item.content?.trim()
          ? <SafeSessionMarkdown text={bodyState.item.content} />
          : <p className="blank">这张票没有写正文。</p>}
      </div>}
      {canOpenWorkItem && onOpenWorkItem && <button
        type="button"
        className="go"
        onClick={() => onOpenWorkItem(ticket.id, { profile: hub, project: ticket.project, slug: ticket.slug })}
      >在「工单」中打开</button>}
    </section>
  </>;
}
