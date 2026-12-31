import { useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { formatDuration } from '@polyforge/ui/kit/browser';
import { Loading } from '@polyforge/ui/kit/components';
import type { DashboardPageProps } from '../board.ts';
import {
  ChartLegend, ColumnsChart, DataTable, LinesChart, RankBars, ShareBar, seriesTable,
  type ChartSeries, type RankBarRow, type ShareBarItem,
} from '../charts/index.ts';
import {
  AgentFaces, DeadTile, GridTable, MissedRows, PickedChip, slicePage, StepTrack, TablePager, Tile, ViewToggle,
} from '../parts/index.ts';
import { everyWord, rangeWord, sinceText, ticketSpanText } from '../words.ts';
import {
  buildTicketsSummary, filterTicketRows, parseTicketFocus, stateLabels,
  type TicketFocus, type TicketRow, type TicketStateFilter, type TicketsSummary,
} from './tickets-model.ts';
import './tickets.css';

const TICKET_COLUMNS = ['工单', '走到哪一步', '智能体', '谁的', '用了多久'] as const;
const OLD_HUB_REASON = '还没升级，看不到工单统计。请管理员升级这个 AIHub。';

type CardCtx = { page: DashboardPageProps; summary: TicketsSummary };

function StatesCard({ page, summary, stateFilter, onPickState }: CardCtx & {
  stateFilter: TicketStateFilter;
  onPickState: (next: TicketStateFilter, toggle?: boolean) => void;
}) {
  const shareTotal = Math.max(1, summary.stateAll.length);
  const shareItems: ShareBarItem[] = [
    { key: 'done', label: stateLabels.done, count: summary.done.length, tone: 'done' as const },
    { key: 'doing', label: stateLabels.doing, count: summary.doing.length, tone: 'doing' as const },
    { key: 'waiting', label: stateLabels.waiting, count: summary.waiting.length, tone: 'wait' as const },
    { key: 'queued', label: stateLabels.queued, count: summary.queued.length, tone: 'queued' as const },
  ].map(item => ({
    ...item,
    pressed: stateFilter === item.key,
    tip: {
      title: item.label,
      rows: [{ label: '工单', value: `${item.count} 张` }, { label: '占', value: `${Math.round((item.count / shareTotal) * 100)}%` }],
    },
    onClick: () => onPickState(item.key as TicketStateFilter, true),
  }));
  const otherClosed = summary.listAll.length - summary.stateAll.length;
  const missedNames = summary.missedHubs.map(item => item.name).join('、');
  const note = [
    `${rangeWord(page.filter.range)}完成的，加上还没做完的，共 ${summary.stateAll.length} 张`,
    otherClosed > 0 ? `另有 ${otherClosed} 张取消或失败` : '',
    missedNames ? `不含${missedNames}` : '',
  ].filter(Boolean).join('，');

  return <Tile title="工单都在哪一步" note={note}>
    {summary.stateAll.length > 0 ? <ShareBar items={shareItems} /> : <p className="blank">这段时间没有符合条件的工单。</p>}
  </Tile>;
}

function FlowCard({ page, summary }: CardCtx) {
  const [asTable, setAsTable] = useState(false);
  const title = `${everyWord(page.filter.range)}新建和完成`;
  const series: ChartSeries[] = [
    { name: '新建', color: 'c2', values: summary.madeGroups.map(group => group.length) },
    { name: '完成', color: 'c1', values: summary.doneGroups.map(group => group.length) },
  ];
  const openBucket = (index: number) => {
    const bucket = summary.buckets[index];
    if (!bucket) return;
    const done = summary.doneGroups[index] ?? [];
    const doneIds = new Set(done.map(row => `${row.hub}/${row.ticket.id}`));
    const tickets = [...done, ...(summary.madeGroups[index] ?? []).filter(row => !doneIds.has(`${row.hub}/${row.ticket.id}`))];
    if (tickets.length > 0) page.onOpenDrawer({ kind: 'list', title: bucket.title, tickets });
  };
  const side = <>
    <ChartLegend items={[{ label: '新建', color: 'c2', kind: 'line' }, { label: '完成', color: 'c1', kind: 'line' }]} />
    <ViewToggle table={asTable} onToggle={() => setAsTable(value => !value)} />
  </>;
  return <Tile cols={7} title={title} note={`新建 ${summary.madeTotal}，完成 ${summary.done.length}`} side={side}>
    {asTable
      ? <DataTable data={seriesTable(summary.buckets, series)} />
      : <LinesChart rows={summary.buckets} series={series} label="新建和完成" height={230} onSelect={(_, i) => openBucket(i)} />}
  </Tile>;
}

function SpanCard({ page, summary }: CardCtx) {
  const measured = summary.spanBuckets.reduce((sum, bucket) => sum + bucket.tickets.length, 0);
  const noStart = summary.done.length - measured;
  const note = [
    summary.medianTookMs !== null ? `一半在 ${formatDuration(summary.medianTookMs, true)}内` : '',
    noStart > 0 ? `${noStart} 张没记开工` : '',
  ].filter(Boolean).join('，') || undefined;
  const openSpanBucket = (title: string, index: number) => {
    const bucket = summary.spanBuckets[index];
    if (bucket && bucket.tickets.length > 0) {
      page.onOpenDrawer({ kind: 'list', title, tickets: bucket.tickets });
    }
  };
  return <Tile cols={5} title="从开工到完成要多久" note={note}>
    {summary.medianTookMs !== null
      ? <ColumnsChart
        rows={summary.spanBuckets}
        series={[{ name: '工单', color: 'c1', values: summary.spanBuckets.map(bucket => bucket.tickets.length) }]}
        label="用时分布"
        height={230}
        showValues
        onSelect={(row, i) => openSpanBucket(row.title ?? row.label, i)}
      />
      : <p className="blank">{summary.done.length === 0 ? '这段时间还没有做完的工单。' : '完成的工单都没记开工时间。'}</p>}
  </Tile>;
}

function ProjectsCard({ page, summary }: CardCtx) {
  const rows: RankBarRow[] = summary.projects.map(item => ({
    key: item.key,
    name: item.name,
    value: item.count,
    tip: item.count === null ? undefined : {
      title: item.name,
      rows: [{ tone: 'c1', label: '完成', value: `${item.done} 张` }, { tone: 'c1', label: '没做完', value: `${item.open} 张` }],
    },
    onClick: item.count === null ? undefined : () => page.onOpenDrawer({ kind: 'list', title: `${item.name}的工单`, tickets: item.tickets }),
  }));
  return <Tile cols={4} title="各项目各多少">
    {rows.length > 0 ? <RankBars rows={rows} wide /> : <p className="blank">这里没有项目。</p>}
  </Tile>;
}

function MainsCard({ page, summary }: CardCtx) {
  const workSince = page.filter.scope === 'mine' ? page.reads.work.value?.since : undefined;
  const rows: RankBarRow[] = summary.mains.map(item => ({
    key: item.session,
    name: item.title,
    value: item.tickets.length,
    extra: item.owner,
    onClick: () => page.onOpenDrawer({ kind: 'list', title: `${item.title}的工单`, tickets: item.tickets }),
  }));
  return <Tile cols={8} title="哪个会话的工单多" note={sinceText(workSince, page.filter.from, '主会话')}>
    {rows.length > 0
      ? <RankBars rows={rows} showExtra />
      : <p className="blank">{page.filter.scope === 'team' ? '全队视角不显示队友的主会话。' : '还没有记到对应的主会话。'}</p>}
  </Tile>;
}

function emptyAgentsText(row: TicketRow, scope: DashboardPageProps['filter']['scope']): string {
  if (row.ticket.started === undefined) return '还没有';
  return scope === 'team' && !row.work ? '—' : '没记';
}

function TicketListRow({ row, scope, now, onOpen }: {
  row: TicketRow;
  scope: DashboardPageProps['filter']['scope'];
  now: number;
  onOpen: () => void;
}) {
  const waitAttr = row.stepTone === 'wait' ? '' : undefined;
  const idleAttr = row.stepTone === 'idle' ? '' : undefined;
  return <button type="button" className="gt-row" onClick={onOpen}>
    <span className="gt-main">
      <strong>{row.ticket.title}</strong>
      <small>{row.ticket.slug} · {row.placeName}{row.sessionLane ? ' · 会话直接做' : ''}</small>
    </span>
    <span className="doing-step">
      {row.hasTrack && <StepTrack steps={row.work?.steps} idle={row.idleDays > 0} />}
      <small data-wait={waitAttr} data-idle={idleAttr}>{row.stepText}</small>
    </span>
    <AgentFaces agents={row.agents} emptyText={emptyAgentsText(row, scope)} />
    <span>{row.ownerName}</span>
    <span>{ticketSpanText(row.ticket, now, '还没开工')}</span>
  </button>;
}

function TicketListCard({ page, summary, cardRef, stateFilter, focused, listPage, onSelectState, onTurnPage }: CardCtx & {
  cardRef: RefObject<HTMLElement | null>;
  stateFilter: TicketStateFilter;
  focused: boolean;
  listPage: number;
  onSelectState: (next: TicketStateFilter) => void;
  onTurnPage: (next: number) => void;
}) {
  const shown = filterTicketRows(summary, stateFilter);
  const paged = slicePage(shown, listPage);
  const tabs: [TicketStateFilter, string][] = [
    ['', `全部 ${summary.listAll.length}`],
    ['doing', `${stateLabels.doing} ${summary.doing.length}`],
    ['waiting', `${stateLabels.waiting} ${summary.waiting.length}`],
    ['queued', `${stateLabels.queued} ${summary.queued.length}`],
    ['done', `${stateLabels.done} ${summary.done.length}`],
  ];
  const missed = summary.missedHubs.map(item => ({
    ...item,
    reason: item.kind === 'old' ? OLD_HUB_REASON : '没读到',
  }));
  const side = focused && stateFilter
    ? <PickedChip text={`只看：${stateLabels[stateFilter]}`} onClear={() => onSelectState('')} />
    : undefined;

  return <Tile title="工单" note={`${shown.length} 张`} side={side} kind="rows" sectionRef={cardRef}>
    <div className="filters-in">
      <div className="pf-inline-segments" role="group" aria-label="按状态筛">
        {tabs.map(([value, label]) => (
          <button
            key={value || 'all'}
            type="button"
            aria-pressed={stateFilter === value}
            onClick={() => onSelectState(value)}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
    {paged.rows.length > 0
      ? <GridTable cols="tickets" columns={TICKET_COLUMNS}>
        {paged.rows.map(row => (
          <TicketListRow
            key={`${row.hub}/${row.ticket.id}`}
            row={row}
            scope={page.filter.scope}
            now={page.now}
            onOpen={() => page.onOpenDrawer({ kind: 'ticket', hub: row.hub, id: row.ticket.id, fallback: row })}
          />
        ))}
      </GridTable>
      : summary.missedHubs.length === 0 && <p className="blank">这里没有工单。</p>}
    <MissedRows items={missed} />
    <TablePager slice={paged} onTurn={onTurnPage} />
  </Tile>;
}

export function Tickets(page: DashboardPageProps) {
  const { filter, now, hubs, reads, waitingAsks, focus, onClearFocus } = page;
  const incomingFocus = parseTicketFocus(focus);
  const [stateFilter, setStateFilter] = useState<TicketStateFilter>(() => incomingFocus ?? '');
  const [listPage, setListPage] = useState(0);
  const listRef = useRef<HTMLElement>(null);
  const scrolledFocus = useRef<TicketFocus>(undefined);

  const summary = useMemo(
    () => buildTicketsSummary({ filter, now, hubs, reads, waitingAsks }),
    [filter, now, hubs, reads, waitingAsks],
  );

  useEffect(() => {
    if (!incomingFocus) {
      scrolledFocus.current = undefined;
      return;
    }
    setStateFilter(incomingFocus);
    setListPage(0);
    if (!summary.loading && listRef.current && scrolledFocus.current !== incomingFocus) {
      scrolledFocus.current = incomingFocus;
      listRef.current.scrollIntoView({ block: 'start' });
    }
  }, [incomingFocus, summary.loading]);

  useEffect(() => {
    setListPage(0);
  }, [filter.range, filter.project, filter.scope, filter.hub]);

  if (summary.loading) return <Tile title="工单"><Loading what="工单" /></Tile>;
  if (filter.scope === 'team' && !filter.hub) {
    return <DeadTile label="工单" heading="没有可查看全队数据的 AIHub" message="内置 AIHub 只有你自己，连上团队 AIHub 后就能看全队的工单。" />;
  }
  const teamProblem = filter.scope === 'team' ? summary.missedHubs[0] : undefined;
  if (teamProblem) {
    return <DeadTile
      label="工单"
      heading={teamProblem.kind === 'old' ? `${teamProblem.name} 还没升级` : `${teamProblem.name}没读到`}
      message={teamProblem.kind === 'old'
        ? `${teamProblem.name} ${OLD_HUB_REASON}`
        : '连不上这个 AIHub。上面可以换一个看，别的照常。'}
      onRetry={teamProblem.refresh}
    />;
  }

  const pickState = (next: TicketStateFilter, toggle = false) => {
    setStateFilter(current => (toggle && current === next ? '' : next));
    setListPage(0);
    if (focus !== undefined) onClearFocus();
  };

  return <>
    <StatesCard page={page} summary={summary} stateFilter={stateFilter} onPickState={pickState} />
    <FlowCard page={page} summary={summary} />
    <SpanCard page={page} summary={summary} />
    <ProjectsCard page={page} summary={summary} />
    <MainsCard page={page} summary={summary} />
    <TicketListCard
      page={page}
      summary={summary}
      cardRef={listRef}
      stateFilter={stateFilter}
      focused={Boolean(incomingFocus) && stateFilter === incomingFocus}
      listPage={listPage}
      onSelectState={next => pickState(next)}
      onTurnPage={setListPage}
    />
  </>;
}
