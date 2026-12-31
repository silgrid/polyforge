import { useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import type { AgentRun, StartedBy } from '@polyforge/contract';
import {
  clockText,
  dayText,
  formatDuration,
  harnessName,
  relativeTime,
} from '@polyforge/ui/kit/browser';
import { Button } from '@polyforge/ui/kit/components';
import type {
  DashboardPageProps,
  DashboardRange,
  DrawerTicketEntry,
  HubOption,
} from '../board.ts';
import {
  isTicketIdle,
  projectDisplay,
  projectKey,
  runStateLabels,
} from '../board.ts';
import {
  ChartLegend,
  ColumnsChart,
  ConcurrencyChart,
  DataTable,
  seriesTable,
  Sparkline,
} from '../charts/index.ts';
import { RelationGraph } from '../graph/index.ts';
import { buildOverviewModel } from './overview-data.ts';
import type { MissedHub, OverviewAlert, OverviewModel } from './overview-data.ts';
import './overview.css';

const rangeWords: Readonly<Record<DashboardRange, string>> = { today: '今天', '7d': '这 7 天', '30d': '这 30 天' };
const beforeWords: Readonly<Record<DashboardRange, string>> = { today: '比昨天这时', '7d': '比前 7 天', '30d': '比前 30 天' };
const thenWords: Readonly<Record<DashboardRange, string>> = { today: '比昨天这时', '7d': '比 7 天前', '30d': '比 30 天前' };

function SmallIcon({ d }: { d: string }) {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
}

const ChevronRight = () => <SmallIcon d="m6.5 4.5 3 3.5-3 3.5" />;
const TableIcon = () => <SmallIcon d="M2.5 3h11v10h-11zM2.5 6.3h11M2.5 9.6h11M6.4 6.3V13" />;
const ChartIcon = () => <SmallIcon d="M2.5 2.8v10.4h11M5.4 10.8V7.6m3 3.2V5m3 5.8V6.4" />;

function Delta({ current, previous, label, good }: { current: number; previous: number; label: string; good?: boolean }) {
  const gap = current - previous;
  return <span className="ov-delta" data-good={gap && good ? String(gap > 0) : undefined}>
    {label} <b>{gap === 0 ? '一样' : `${gap > 0 ? '多 ' : '少 '}${Math.abs(gap)}`}</b>
  </span>;
}

function starterName(by: StartedBy): string {
  if (by.kind === 'session') return by.title;
  if (by.kind === 'timer') return '定时器';
  return '你';
}

function MissedRows({ hubs }: { hubs: readonly MissedHub[] }) {
  return <>
    {hubs.map(hub => <p key={hub.profile} className="ov-missed">
      <span><strong>{hub.name}</strong>{hub.reason}</span>
      {hub.refresh && <Button size="small" onClick={hub.refresh}>再试一次</Button>}
    </p>)}
  </>;
}

function TicketRow({
  entry,
  now,
  hubs,
  onOpen,
}: {
  entry: DrawerTicketEntry;
  now: number;
  hubs: readonly HubOption[];
  onOpen: () => void;
}) {
  const { hub, ticket, work, people } = entry;
  const movedAt = Math.max(ticket.moved, work?.moved ?? 0);
  const idle = isTicketIdle(movedAt, ticket.at, now);
  const activeStep = work?.steps?.find(step => step.state === 'now' || step.state === 'wait' || step.state === 'failed');
  const stepName = activeStep?.name ?? ticket.step;
  const waiting = ticket.at === 'waiting' || Boolean(work?.wait);
  const stepText = ticket.at === 'queued' ? '排队'
    : waiting ? '等你回答'
      : idle ? `${stepName ? `${stepName} · ` : ''}${formatDuration(now - movedAt, true)}没动`
        : stepName ? `${stepName}${work && work.rounds > 1 ? ` · 第 ${work.rounds} 轮` : ''}`
          : '在做';

  const faces = new Map<string, boolean>();
  for (const item of work?.sessions ?? []) {
    faces.set(item.name, Boolean(faces.get(item.name) || item.live));
  }
  const owner = work?.main?.title ?? (ticket.owner ? (people?.[ticket.owner] ?? ticket.owner) : undefined);

  return <li>
    <button type="button" onClick={onOpen}>
      <span className="ov-doing-name">
        <strong>{ticket.title}</strong>
        <small>{[projectDisplay(projectKey(hub, ticket.project), hubs), owner].filter(Boolean).join(' · ')}</small>
      </span>
      <span className="ov-doing-step">
        {work?.steps && work.steps.length > 0 && <span className="ov-track" aria-hidden="true">
          {work.steps.map(step => {
            const state = step.state === 'now' && idle ? 'idle' : step.state === 'failed' ? 'bad' : step.state;
            return <i key={step.name} data-s={state} />;
          })}
        </span>}
        <small data-wait={waiting ? '' : undefined} data-idle={idle ? '' : undefined}>{stepText}</small>
      </span>
      <span className="ov-faces">
        {faces.size > 0
          ? [...faces.entries()].map(([name, live]) => <span
            key={name}
            className="rail-agent-face ov-face"
            data-face={[...name][0]}
            data-live={live ? '' : undefined}
            title={live ? `${name}，正在跑` : name}
          />)
          : <small>{ticket.started === undefined ? '还没有' : '没记'}</small>}
      </span>
      <span className="ov-doing-time">
        {ticket.started === undefined ? '没开工' : formatDuration(Math.max(0, (ticket.closed ?? now) - ticket.started), true)}
      </span>
    </button>
  </li>;
}

function AlertBar({ alerts, onOpen }: { alerts: readonly OverviewAlert[]; onOpen: (alert: OverviewAlert) => void }) {
  if (alerts.length === 0) return null;
  return <ul className="ov-alerts" aria-label="要留意的">
    {alerts.map(alert => <li key={alert.id}>
      <button type="button" onClick={() => onOpen(alert)}>
        <strong>{alert.head}</strong>
        <span>{alert.sub}</span>
        <em>{alert.go}<ChevronRight /></em>
      </button>
    </li>)}
  </ul>;
}

function HeadlineFigures({
  model,
  filter,
  onNavigate,
  onOpenDrawer,
  onJumpAsks,
}: {
  model: OverviewModel;
  filter: DashboardPageProps['filter'];
  onNavigate: DashboardPageProps['onNavigate'];
  onOpenDrawer: DashboardPageProps['onOpenDrawer'];
  onJumpAsks: () => void;
}) {
  const partNote = model.missedHubs.length > 0
    ? <span className="ov-delta">不含{model.missedHubs.map(hub => hub.name).join('、')}</span>
    : undefined;
  const runSinceNote = model.runsSince !== undefined && filter.from < model.runsSince
    ? `定时器从 ${dayText(model.runsSince)}起记`
    : undefined;
  const waitSub = model.waitingTotal === 0
    ? '现在没有'
    : model.oldestWaitMs !== undefined
      ? `最久已等 ${formatDuration(model.oldestWaitMs, true)}`
      : '等你处理';

  const ticketFigure = (
    name: string,
    value: number,
    unit: string,
    sub: ReactNode,
    spark: number[],
    onClick: () => void,
    big?: boolean,
  ) => {
    if (model.ticketsGone) {
      return <div className="ov-figure" data-big={big ? '' : undefined}>
        <span className="ov-figure-name">{name}</span>
        <span className="ov-figure-row"><strong>—</strong></span>
        <span className="ov-delta">{model.missedHubs[0]?.reason ?? '没读到'}</span>
      </div>;
    }
    return <button type="button" className="ov-figure" data-big={big ? '' : undefined} onClick={onClick}>
      <span className="ov-figure-name">{name}</span>
      <span className="ov-figure-row">
        <strong>{value}</strong>
        <em>{unit}</em>
        <Sparkline values={spark} label={name} big={big} />
      </span>
      {partNote ?? sub}
    </button>;
  };

  return <section className="ov-figures" aria-label="关键数字">
    {ticketFigure(
      `${rangeWords[filter.range]}完成`,
      model.doneTickets.length,
      '张票',
      <Delta current={model.doneTickets.length} previous={model.doneBefore} label={beforeWords[filter.range]} good />,
      model.doneSpark,
      () => onNavigate('tickets', { scope: 'mine', focus: 'done' }),
      true,
    )}
    {ticketFigure(
      '手上的票',
      model.activeTickets.length,
      '张',
      <Delta current={model.activeTickets.length} previous={model.activeBefore} label={thenWords[filter.range]} />,
      model.activeSpark,
      () => onOpenDrawer({ kind: 'list', title: '手上的票', tickets: model.activeTickets }),
    )}
    <button type="button" className="ov-figure" onClick={() => onNavigate('agents')}>
      <span className="ov-figure-name">智能体跑了</span>
      <span className="ov-figure-row">
        <strong>{model.runs.length}</strong>
        <em>次</em>
        <Sparkline values={model.runsSpark} label="智能体跑了" />
      </span>
      {runSinceNote
        ? <span className="ov-delta">{runSinceNote}</span>
        : <Delta current={model.runs.length} previous={model.runsBefore} label={beforeWords[filter.range]} />}
    </button>
    <button type="button" className="ov-figure" onClick={onJumpAsks}>
      <span className="ov-figure-name">等你的</span>
      <span className="ov-figure-row">
        <strong>{model.waitingTotal}</strong>
        <em>件</em>
      </span>
      {partNote ?? <span className="ov-delta">{waitSub}</span>}
    </button>
  </section>;
}

function CooperationCard({
  model,
  onNavigate,
  onOpenSession,
  renderSessionMark,
}: {
  model: OverviewModel;
  onNavigate: DashboardPageProps['onNavigate'];
  onOpenSession: DashboardPageProps['onOpenSession'];
  renderSessionMark: DashboardPageProps['renderSessionMark'];
}) {
  return <section className="tile" style={{ '--cols': 8 } as CSSProperties} aria-label="谁在和谁配合">
    <header>
      <h2>谁在和谁配合</h2>
      <small>今天 {model.todayGraph.starts.length} 次，{model.runningCount} 个在跑</small>
      <div className="tile-side">
        <ChartLegend items={[
          { label: '在跑', color: 'c1', kind: 'line' },
          { label: '做完或在等', color: 'c1-soft', kind: 'line' },
        ]} />
        <button type="button" className="go" onClick={() => onNavigate('links', { scope: 'mine' })}>
          全部<ChevronRight />
        </button>
      </div>
    </header>
    <div className="tile-body">
      <RelationGraph
        data={model.todayGraph}
        compact
        emptyText="今天还没有派过智能体。"
        onPick={picked => {
          if (!picked) return;
          if (picked.kind === 'node') onNavigate('links', { scope: 'mine', focus: picked.node.id });
          else onNavigate('links', { scope: 'mine' });
        }}
      />
      {model.liveRuns.length > 0 && <>
        <h3 className="ov-now-head">正在做什么</h3>
        <ul className="lines ov-now-lines">
          {model.liveRuns.map(run => <li key={run.session}>
            <button type="button" className="line" disabled={run.gone} onClick={() => onOpenSession(run.session)}>
              {renderSessionMark(run.harness, run.state)}
              <span>
                <strong>{run.title}</strong>
                <small>
                  {starterName(run.by)} → {run.agent?.name ?? `临时开的 ${harnessName(run.harness)}`} · {run.worked !== undefined ? formatDuration(run.worked, true) : '没记'}
                </small>
              </span>
              <span className="state" data-state={run.state}><i />{runStateLabels[run.state!]}</span>
            </button>
          </li>)}
        </ul>
      </>}
    </div>
  </section>;
}

function WaitingCard({
  sectionRef,
  model,
  now,
  hubs,
  onOpenSession,
  renderSessionMark,
}: {
  sectionRef: RefObject<HTMLElement | null>;
  model: OverviewModel;
  now: number;
  hubs: readonly HubOption[];
  onOpenSession: DashboardPageProps['onOpenSession'];
  renderSessionMark: DashboardPageProps['renderSessionMark'];
}) {
  return <section ref={sectionRef} className="tile" style={{ '--cols': 4 } as CSSProperties} data-kind="asks" aria-label="等你的">
    <header>
      <h2>等你的</h2>
      {model.waitingTotal > 0 && <small>{model.waitingTotal} 件</small>}
    </header>
    <div className="tile-body">
      {model.waitingTotal > 0
        ? <ul className="ov-asks">
          {model.waitingAsks.map(ask => <li key={ask.id}>
            <div className="ov-ask-meta">
              <span>{ask.wi} · {projectDisplay(projectKey(ask.profile, ask.project), hubs)}</span>
              {ask.at !== undefined && <small>{relativeTime(ask.at, now, 'page')}</small>}
            </div>
            {ask.render()}
          </li>)}
          {model.waitingSessions.map(item => <li key={`session:${item.id}`} className="ov-ask-session">
            <button type="button" className="line" onClick={() => onOpenSession(item.id)}>
              {renderSessionMark(item.harness, 'awaiting')}
              <span>
                <strong>{item.title}</strong>
                <small>
                  {[item.project && projectDisplay(item.project, hubs), item.at !== undefined && relativeTime(item.at, now, 'page')]
                    .filter(Boolean).join(' · ') || '等你回答'}
                </small>
              </span>
              <span className="state" data-state="awaiting"><i />等你回答</span>
            </button>
          </li>)}
        </ul>
        : model.missedHubs.length === 0 ? <p className="blank">没有等你的事。</p> : null}
      <MissedRows hubs={model.missedHubs} />
    </div>
  </section>;
}

function DoneCard({
  model,
  filter,
  phone,
  onOpenDrawer,
}: {
  model: OverviewModel;
  filter: DashboardPageProps['filter'];
  phone: boolean;
  onOpenDrawer: DashboardPageProps['onOpenDrawer'];
}) {
  const [asTable, setAsTable] = useState(false);
  const title = `${filter.range === 'today' ? '每小时' : '每天'}完成`;
  const table = useMemo(() => seriesTable(model.buckets, model.doneSeries), [model.buckets, model.doneSeries]);
  const note = model.tasksSince !== undefined && filter.from < model.tasksSince
    ? `任务从 ${dayText(model.tasksSince)}起记`
    : undefined;

  return <section className="tile" aria-label={title}>
    <header>
      <h2>{title}</h2>
      {note && <small>{note}</small>}
      <div className="tile-side">
        <ChartLegend items={[{ label: '票', color: 'c1' }, { label: '任务', color: 'c3' }]} />
        <button
          type="button"
          className="card-tool"
          aria-pressed={asTable}
          title={asTable ? '看图' : '看表格'}
          aria-label={asTable ? '看图' : '看表格'}
          onClick={() => setAsTable(prev => !prev)}
        >
          {asTable ? <ChartIcon /> : <TableIcon />}
        </button>
      </div>
    </header>
    <div className="tile-body">
      {asTable
        ? <DataTable data={table} />
        : <ColumnsChart
          rows={model.buckets}
          series={model.doneSeries}
          label={title}
          height={phone ? 200 : 236}
          keptSince={model.tasksSince}
          onSelect={(_, index) => onOpenDrawer({
            kind: 'list',
            title: model.buckets[index]!.title,
            tickets: model.doneTicketBuckets[index],
            tasks: model.doneTaskBuckets[index],
          })}
        />}
    </div>
  </section>;
}

function ActiveTicketsCard({
  model,
  now,
  phone,
  hubs,
  onNavigate,
  onOpenDrawer,
}: {
  model: OverviewModel;
  now: number;
  phone: boolean;
  hubs: readonly HubOption[];
  onNavigate: DashboardPageProps['onNavigate'];
  onOpenDrawer: DashboardPageProps['onOpenDrawer'];
}) {
  const limit = phone ? 6 : 8;
  const shownActive = model.activeTickets.slice(0, limit);
  const shownQueued = phone ? [] : model.queuedTickets.slice(0, Math.max(0, limit - shownActive.length));
  const shownRows = [...shownActive, ...shownQueued];

  return <section className="tile" style={{ '--cols': 7 } as CSSProperties} data-kind="rows" aria-label="手上的票">
    <header>
      <h2>手上的票</h2>
      <small>
        {model.activeTickets.length} 张{shownQueued.length > 0 ? `，排队 ${model.queuedTickets.length} 张` : ''}
      </small>
      <div className="tile-side">
        <button type="button" className="go" onClick={() => onNavigate('tickets', { scope: 'mine', focus: 'doing' })}>
          全部<ChevronRight />
        </button>
      </div>
    </header>
    <div className="tile-body">
      {shownRows.length > 0
        ? <ul className="ov-doing">
          {shownRows.map(entry => <TicketRow
            key={`${entry.hub}/${entry.ticket.id}`}
            entry={entry}
            now={now}
            hubs={hubs}
            onOpen={() => onOpenDrawer({ kind: 'ticket', hub: entry.hub, id: entry.ticket.id, fallback: entry })}
          />)}
        </ul>
        : model.missedHubs.length === 0 ? <p className="blank">现在没有手上的票。</p> : null}
      <MissedRows hubs={model.missedHubs} />
    </div>
  </section>;
}

export function Overview({
  filter,
  now,
  phone,
  hubs,
  reads,
  onNavigate,
  onOpenDrawer,
  onOpenSession,
  openSettings,
  renderSessionMark,
  waitingAsks,
  waitingSessions,
}: DashboardPageProps) {
  const asksRef = useRef<HTMLElement>(null);
  const model = useMemo(
    () => buildOverviewModel({ filter, now, hubs, reads, waitingAsks, waitingSessions }),
    [filter, now, hubs, reads, waitingAsks, waitingSessions],
  );

  const openAlert = (alert: OverviewAlert) => {
    if (alert.target.kind === 'account') openSettings('models', { harness: alert.target.harness, section: 'auth' });
    else onNavigate('tasks', { project: '', focus: alert.target.def });
  };

  return <>
    <AlertBar alerts={model.alerts} onOpen={openAlert} />
    <HeadlineFigures
      model={model}
      filter={filter}
      onNavigate={onNavigate}
      onOpenDrawer={onOpenDrawer}
      onJumpAsks={() => asksRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })}
    />
    <CooperationCard
      model={model}
      onNavigate={onNavigate}
      onOpenSession={onOpenSession}
      renderSessionMark={renderSessionMark}
    />
    <WaitingCard
      sectionRef={asksRef}
      model={model}
      now={now}
      hubs={hubs}
      onOpenSession={onOpenSession}
      renderSessionMark={renderSessionMark}
    />
    <div className="stack" style={{ '--cols': 5 } as CSSProperties}>
      <DoneCard model={model} filter={filter} phone={phone} onOpenDrawer={onOpenDrawer} />
      <section className="tile" aria-label="今天同时在跑几个">
        <header>
          <h2>今天同时在跑几个</h2>
          <div className="tile-side">
            <button type="button" className="go" onClick={() => onNavigate('agents')}>
              时间轴<ChevronRight />
            </button>
          </div>
        </header>
        <div className="tile-body">
          <ConcurrencyChart
            intervals={model.concurrencyRuns}
            from={model.concurrencyFrom}
            now={now}
            onSelect={(at, active) => {
              const seen = new Set<string>();
              const runs: AgentRun[] = [];
              for (const item of active) {
                if (seen.has(item.run.session)) continue;
                seen.add(item.run.session);
                runs.push(item.run);
              }
              onOpenDrawer({ kind: 'list', title: `${clockText(at)} 同时在跑`, runs });
            }}
          />
        </div>
      </section>
    </div>
    <ActiveTicketsCard
      model={model}
      now={now}
      phone={phone}
      hubs={hubs}
      onNavigate={onNavigate}
      onOpenDrawer={onOpenDrawer}
    />
  </>;
}
