import { useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import type { AgentRun } from '@polyforge/contract';
import { clockText, formatDuration, harnessName, relativeTime } from '@polyforge/ui/kit/browser';
import { Loading } from '@polyforge/ui/kit/components';
import type { DashboardPageProps, DrawerTicketEntry, HubOption } from '../board.ts';
import {
  hasWaitingAsk, projectDisplay, projectKey, runStateLabels, stepMeta,
  ticketOwnerName, uniqueAgents, waitingAskKeys,
} from '../board.ts';
import { ChartLegend, ColumnsChart, ConcurrencyChart, DataTable, seriesTable, Sparkline } from '../charts/index.ts';
import { RelationGraph } from '../graph/index.ts';
import { Delta, DoingList, MissedRows, SliceBody, Tile, ViewToggle } from '../parts/index.ts';
import type { DoingItem } from '../parts/index.ts';
import { beforeWord, everyWord, rangeWord, sinceText, starterLabel, thenWord, ticketSpanText } from '../words.ts';
import { buildOverviewModel } from './overview-data.ts';
import type { OverviewAlert, OverviewModel } from './overview-data.ts';
import './overview.css';

type CardCtx = { page: DashboardPageProps; model: OverviewModel };

function ChevronRight() {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6.5 4.5 3 3.5-3 3.5" /></svg>;
}

function toDoingItem(
  entry: DrawerTicketEntry,
  askKeys: ReadonlySet<string>,
  now: number,
  hubs: readonly HubOption[],
  onOpen: () => void,
): DoingItem {
  const { hub, ticket, work } = entry;
  const meta = stepMeta(entry, now, hasWaitingAsk(askKeys, hub, ticket));
  return {
    key: `${hub}/${ticket.id}`,
    title: ticket.title,
    meta: [projectDisplay(projectKey(hub, ticket.project), hubs), ticketOwnerName(entry)].filter(Boolean).join(' · '),
    steps: ticket.lane === 'session' ? undefined : work?.steps,
    idle: meta.idleDays > 0,
    stepText: meta.stepText,
    stepTone: meta.stepTone,
    agents: uniqueAgents(work),
    emptyAgents: ticket.started === undefined ? '还没有' : '无记录',
    spanText: ticketSpanText(ticket, now),
    onOpen,
  };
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

function FigureEmpty({ name, status, big }: { name: string; status: string; big?: boolean }) {
  return <div className="ov-figure" data-big={big ? '' : undefined}>
    <span className="ov-figure-name">{name}</span>
    <span className="ov-figure-row"><strong>—</strong></span>
    <span className="dash-delta">{status}</span>
  </div>;
}

function TicketFigure({
  name,
  value,
  unit,
  sub,
  spark,
  onClick,
  big,
  emptyStatus,
  partNote,
}: {
  name: string;
  value: number;
  unit: string;
  sub: ReactNode;
  spark: number[];
  onClick: () => void;
  big?: boolean;
  emptyStatus?: string;
  partNote?: ReactNode;
}) {
  if (emptyStatus !== undefined) {
    return <FigureEmpty name={name} status={emptyStatus} big={big} />;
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
}

function HeadlineFigures({ page, model, onJumpAsks }: CardCtx & { onJumpAsks: () => void }) {
  const { filter, onNavigate, onOpenDrawer } = page;
  const partNote = model.missedHubs.length > 0
    ? <span className="dash-delta">不含{model.missedHubs.map(hub => hub.name).join('、')}</span>
    : undefined;
  const runSinceNote = sinceText(model.runsSince, filter.from, '定时器');
  const waitSub = model.waitingTotal === 0
    ? '现在没有'
    : model.oldestWaitMs !== undefined ? `最久已等 ${formatDuration(model.oldestWaitMs, true)}` : '等你处理';
  const ticketEmptyStatus = model.ticketsGone
    ? (model.missedHubs[0]?.reason ?? '读取失败')
    : model.ticketsPending ? '正在读取' : undefined;

  return <section className="ov-figures" aria-label="关键数字">
    <TicketFigure
      name={`${rangeWord(filter.range)}完成`}
      value={model.doneTickets.length}
      unit="张工单"
      sub={<Delta current={model.doneTickets.length} previous={model.doneBefore} label={beforeWord(filter.range)} good />}
      spark={model.doneSpark}
      onClick={() => onNavigate('tickets', { scope: 'mine', focus: 'done' })}
      big
      emptyStatus={ticketEmptyStatus}
      partNote={partNote}
    />
    <TicketFigure
      name="手上的工单"
      value={model.activeTickets.length}
      unit="张"
      sub={<Delta current={model.activeTickets.length} previous={model.activeBefore} label={thenWord(filter.range)} />}
      spark={model.activeSpark}
      onClick={() => onOpenDrawer({ kind: 'list', title: '手上的工单', tickets: model.activeTickets })}
      emptyStatus={ticketEmptyStatus}
      partNote={partNote}
    />
    {model.runsReady
      ? <button type="button" className="ov-figure" onClick={() => onNavigate('agents')}>
        <span className="ov-figure-name">智能体跑了</span>
        <span className="ov-figure-row">
          <strong>{model.runs.length}</strong>
          <em>次</em>
          <Sparkline values={model.runsSpark} label="智能体跑了" />
        </span>
        {runSinceNote
          ? <span className="dash-delta">{runSinceNote}</span>
          : <Delta current={model.runs.length} previous={model.runsBefore} label={beforeWord(filter.range)} />}
      </button>
      : <FigureEmpty name="智能体跑了" status={page.reads.runs.error ? '读取失败' : '正在读取'} />}
    <button type="button" className="ov-figure" onClick={onJumpAsks}>
      <span className="ov-figure-name">等你的</span>
      <span className="ov-figure-row"><strong>{model.waitingTotal}</strong><em>件</em></span>
      {partNote ?? <span className="dash-delta">{waitSub}</span>}
    </button>
  </section>;
}

function CooperationCard({ page, model }: CardCtx) {
  const { onNavigate, onOpenSession, renderSessionMark } = page;
  const side = <>
    <ChartLegend items={[{ label: '运行中', color: 'c1', kind: 'line' }, { label: '已完成或待答复', color: 'c1-soft', kind: 'line' }]} />
    <button type="button" className="go" onClick={() => onNavigate('links', { scope: 'mine' })}>全部<ChevronRight /></button>
  </>;
  const note = page.reads.links.value ? `今天 ${model.todayStartCount} 次，${model.runningCount} 个运行中` : undefined;
  return <Tile cols={8} title="谁在和谁配合" note={note} side={side}>
    <SliceBody slice={page.reads.links} what="协作数据">
      <RelationGraph
        data={model.todayGraph}
        compact
        emptyText="今天还没有派过智能体。"
        onPick={picked => picked && onNavigate('links', { scope: 'mine', ...(picked.kind === 'node' ? { focus: picked.node.id } : {}) })}
      />
      {model.liveRuns.length > 0 && <>
        <h3 className="ov-now-head">正在做什么</h3>
        <ul className="lines ov-now-lines">
          {model.liveRuns.map(run => {
            const target = run.agent?.name ?? `临时开的 ${harnessName(run.harness)}`;
            const worked = run.worked !== undefined ? formatDuration(run.worked, true) : '无记录';
            const detail = `${starterLabel(run.by)} → ${target} · ${worked}`;
            return <li key={run.session}>
              <button type="button" className="line" onClick={() => onOpenSession(run.session)}>
                {renderSessionMark(run.harness, run.state)}
                <span>
                  <strong>{run.title}</strong>
                  <small>{detail}</small>
                </span>
                <span className="state" data-state={run.state}><i />{runStateLabels[run.state!]}</span>
              </button>
            </li>;
          })}
        </ul>
      </>}
    </SliceBody>
  </Tile>;
}

function WaitingCard({ page, model, sectionRef }: CardCtx & { sectionRef: RefObject<HTMLElement | null> }) {
  const { now, hubs, onOpenSession, renderSessionMark } = page;
  const note = model.waitingTotal > 0 ? `${model.waitingTotal} 件` : undefined;
  return <Tile cols={4} title="等你的" note={note} kind="asks" sectionRef={sectionRef}>
    {model.waitingTotal > 0
      ? <ul className="ov-asks">
        {model.waitingAsks.map(ask => <li key={ask.id}>
          <div className="ov-ask-meta">
            <span>{ask.wi} · {projectDisplay(projectKey(ask.profile, ask.project), hubs)}</span>
            {ask.at !== undefined && <small>{relativeTime(ask.at, now, 'page')}</small>}
          </div>
          {ask.render()}
        </li>)}
        {model.waitingSessions.map(item => {
          const project = item.project && projectDisplay(item.project, hubs);
          const when = item.at !== undefined && relativeTime(item.at, now, 'page');
          const detail = [project, when].filter(Boolean).join(' · ') || '等你答复';
          return <li key={`session:${item.id}`} className="ov-ask-session">
            <button type="button" className="line" onClick={() => onOpenSession(item.id)}>
              {renderSessionMark(item.harness, 'awaiting')}
              <span>
                <strong>{item.title}</strong>
                <small>{detail}</small>
              </span>
              <span className="state" data-state="awaiting"><i />待答复</span>
            </button>
          </li>;
        })}
      </ul>
      : model.missedHubs.length === 0 ? <p className="blank">没有等你的事。</p> : null}
    <MissedRows items={model.missedHubs} />
  </Tile>;
}

function DoneCard({ page, model }: CardCtx) {
  const [asTable, setAsTable] = useState(false);
  const title = `${everyWord(page.filter.range)}完成`;
  const table = useMemo(() => seriesTable(model.buckets, model.doneSeries), [model.buckets, model.doneSeries]);
  const side = <>
    <ChartLegend items={[{ label: '工单', color: 'c1' }, { label: '任务', color: 'c3' }]} />
    <ViewToggle table={asTable} onToggle={() => setAsTable(prev => !prev)} />
  </>;
  const doneSlice = model.ticketsPending && !page.reads.tasks.error
    ? { reading: true, refresh: page.reads.tasks.refresh }
    : page.reads.tasks;
  return <Tile title={title} note={sinceText(model.tasksSince, page.filter.from, '任务')} side={side}>
    <SliceBody slice={doneSlice} what="每日完成数据">
      {asTable
        ? <DataTable data={table} />
        : <ColumnsChart
          rows={model.buckets}
          series={model.doneSeries}
          label={title}
          height={page.phone ? 200 : 236}
          keptSince={model.tasksSince}
          onSelect={(_, index) => page.onOpenDrawer({
            kind: 'list',
            title: model.buckets[index]!.title,
            tickets: model.doneTicketBuckets[index],
            tasks: model.doneTaskBuckets[index],
          })}
        />}
    </SliceBody>
  </Tile>;
}

function ConcurrencyCard({ page, model }: CardCtx) {
  const side = <button type="button" className="go" onClick={() => page.onNavigate('agents')}>时间轴<ChevronRight /></button>;
  return <Tile title="今天同时在跑几个" side={side}>
    <SliceBody slice={page.reads.turns} what="同时在跑数据">
      <ConcurrencyChart
        intervals={model.concurrencyRuns}
        from={model.concurrencyFrom}
        now={page.now}
        onSelect={(at, active) => {
          const seen = new Set<string>();
          const runs: AgentRun[] = [];
          for (const item of active) {
            if (seen.has(item.run.session)) continue;
            seen.add(item.run.session);
            runs.push(item.run);
          }
          page.onOpenDrawer({ kind: 'list', title: `${clockText(at)} 同时在跑`, runs });
        }}
      />
    </SliceBody>
  </Tile>;
}

function ActiveTicketsCard({ page, model }: CardCtx) {
  const limit = page.phone ? 6 : 8;
  const shownActive = model.activeTickets.slice(0, limit);
  const shownQueued = page.phone ? [] : model.queuedTickets.slice(0, Math.max(0, limit - shownActive.length));
  const shownRows = [...shownActive, ...shownQueued];
  const note = model.ticketsPending || model.ticketsGone
    ? undefined
    : `${model.activeTickets.length} 张${shownQueued.length > 0 ? `，排队 ${model.queuedTickets.length} 张` : ''}`;
  const openAllTickets = () => page.onNavigate('tickets', { scope: 'mine' });
  const side = <button type="button" className="go" onClick={openAllTickets}>全部<ChevronRight /></button>;
  const askKeys = waitingAskKeys(page.waitingAsks);
  const items = shownRows.map(entry => toDoingItem(
    entry,
    askKeys,
    page.now,
    page.hubs,
    () => page.onOpenDrawer({ kind: 'ticket', hub: entry.hub, id: entry.ticket.id, fallback: entry }),
  ));
  return <Tile cols={7} title="手上的工单" note={note} side={side} kind="rows">
    {model.ticketsPending
      ? <div className="dash-pad"><Loading what="工单" /></div>
      : items.length > 0 ? <DoingList items={items} /> : model.missedHubs.length === 0 ? <p className="blank">现在没有手上的工单。</p> : null}
    <MissedRows items={model.missedHubs} />
  </Tile>;
}

export function Overview(page: DashboardPageProps) {
  const asksRef = useRef<HTMLElement>(null);
  const model = useMemo(
    () => buildOverviewModel({
      filter: page.filter,
      now: page.now,
      hubs: page.hubs,
      reads: page.reads,
      waitingAsks: page.waitingAsks,
      waitingSessions: page.waitingSessions,
    }),
    [page.filter, page.now, page.hubs, page.reads, page.waitingAsks, page.waitingSessions],
  );
  const openAlert = (alert: OverviewAlert) => {
    if (alert.def) page.onNavigate('tasks', { project: '', focus: alert.def });
    else page.onNavigate('usage');
  };

  const jumpToAsks = () => asksRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  return <>
    <AlertBar alerts={model.alerts} onOpen={openAlert} />
    <HeadlineFigures page={page} model={model} onJumpAsks={jumpToAsks} />
    <CooperationCard page={page} model={model} />
    <WaitingCard page={page} model={model} sectionRef={asksRef} />
    <div className="stack" style={{ '--cols': 5 } as CSSProperties}>
      <DoneCard page={page} model={model} />
      <ConcurrencyCard page={page} model={model} />
    </div>
    <ActiveTicketsCard page={page} model={model} />
  </>;
}
