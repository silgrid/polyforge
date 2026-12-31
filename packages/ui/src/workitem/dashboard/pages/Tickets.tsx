import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { dayText, formatDuration } from '@polyforge/ui/kit/browser';
import { Button, Loading, Pager } from '@polyforge/ui/kit/components';
import type { DashboardPageProps, DrawerContent } from '../board.ts';
import {
  ChartLegend,
  ColumnsChart,
  DataTable,
  LinesChart,
  RankBars,
  ShareBar,
  seriesTable,
  type ChartSeries,
  type RankBarRow,
  type ShareBarItem,
} from '../charts/index.ts';
import {
  buildTicketsSummary,
  everyWord,
  filterTicketRows,
  parseTicketFocus,
  rangeWord,
  stateLabels,
  type HubProblem,
  type TicketFocus,
  type TicketRow,
  type TicketStateFilter,
  type TicketsSummary,
} from './tickets-model.ts';
import './tickets.css';

const PER_PAGE = 10;
const TABLE_PATH = 'M2.5 3h11v10h-11zM2.5 6.3h11M2.5 9.6h11M6.4 6.3V13';
const CHART_PATH = 'M2.5 2.8v10.4h11M5.4 10.8V7.6m3 3.2V5m3 5.8V6.4';

function ViewToggle({ active, onClick }: { active: boolean; onClick: () => void }) {
  const label = active ? '看图' : '看表格';
  return <button type="button" className="card-tool" aria-pressed={active} title={label} aria-label={label} onClick={onClick}>
    <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={active ? CHART_PATH : TABLE_PATH} />
    </svg>
  </button>;
}

function StepTrack({ row }: { row: TicketRow }) {
  if (!row.hasTrack || !row.work?.steps?.length) return null;
  return <span className="track" aria-hidden="true">
    {row.work.steps.map(step => (
      <i key={step.name} data-s={step.state === 'now' && row.idleDays > 0 ? 'idle' : step.state} />
    ))}
  </span>;
}

function MissedRows({ items }: { items: readonly HubProblem[] }) {
  if (items.length === 0) return null;
  return <>
    {items.map(item => <p key={item.profile} className="missed">
      <span>
        <strong>{item.name}</strong>
        {item.kind === 'old' ? '还没升级，看不到票的统计。请管理员升级这个 AIHub。' : '没读到'}
      </span>
      {item.refresh && <Button size="small" onClick={item.refresh}>再试一次</Button>}
    </p>)}
  </>;
}

function FlowCard({
  title,
  summary,
  onOpenDrawer,
}: {
  title: string;
  summary: TicketsSummary;
  onOpenDrawer: (content: DrawerContent) => void;
}) {
  const [asTable, setAsTable] = useState(false);
  const series: ChartSeries[] = [
    { name: '新建', color: 'c2', values: summary.madeGroups.map(group => group.length) },
    { name: '完成', color: 'c1', values: summary.doneGroups.map(group => group.length) },
  ];

  const openBucket = (index: number) => {
    const bucket = summary.buckets[index];
    if (!bucket) return;
    const seen = new Set<string>();
    const tickets: TicketRow[] = [];
    for (const row of [...(summary.doneGroups[index] ?? []), ...(summary.madeGroups[index] ?? [])]) {
      const id = `${row.hub}/${row.ticket.id}`;
      if (!seen.has(id)) {
        seen.add(id);
        tickets.push(row);
      }
    }
    if (tickets.length > 0) onOpenDrawer({ kind: 'list', title: bucket.title, tickets });
  };

  return <section className="tile" style={{ '--cols': 7 } as CSSProperties} aria-label={title}>
    <header>
      <h2>{title}</h2>
      <small>新建 {summary.madeTotal}，完成 {summary.doneTotal}</small>
      <span className="tile-side">
        <ChartLegend items={[{ label: '新建', color: 'c2', kind: 'line' }, { label: '完成', color: 'c1', kind: 'line' }]} />
        <ViewToggle active={asTable} onClick={() => setAsTable(value => !value)} />
      </span>
    </header>
    <div className="tile-body">
      {asTable
        ? <DataTable data={seriesTable(summary.buckets, series)} />
        : <LinesChart rows={summary.buckets} series={series} label="新建和完成" height={230} onSelect={(_, i) => openBucket(i)} />}
    </div>
  </section>;
}

function TicketListCard({
  cardRef,
  summary,
  stateFilter,
  listPage,
  now,
  onSelectState,
  onTurnPage,
  onOpenDrawer,
}: {
  cardRef: RefObject<HTMLElement | null>;
  summary: TicketsSummary;
  stateFilter: TicketStateFilter;
  listPage: number;
  now: number;
  onSelectState: (next: TicketStateFilter) => void;
  onTurnPage: (next: number) => void;
  onOpenDrawer: (content: DrawerContent) => void;
}) {
  const shown = filterTicketRows(summary, stateFilter);
  const safePage = Math.min(listPage, Math.max(0, Math.ceil(shown.length / PER_PAGE) - 1));
  const pageRows = shown.slice(safePage * PER_PAGE, (safePage + 1) * PER_PAGE);
  const tabs: [TicketStateFilter, string][] = [
    ['', `全部 ${summary.listAll.length}`],
    ['doing', `在做 ${summary.doing.length}`],
    ['waiting', `等人 ${summary.waiting.length}`],
    ['queued', `排队 ${summary.queued.length}`],
    ['done', `完成 ${summary.done.length}`],
  ];

  return <section ref={cardRef} className="tile" style={{ '--cols': 12 } as CSSProperties} data-kind="rows" aria-label="票">
    <header>
      <h2>票</h2>
      <small>{shown.length} 张</small>
      {stateFilter && <span className="tile-side">
        <span className="picked">
          只看：{stateLabels[stateFilter]}
          <button type="button" aria-label="清除筛选" onClick={() => onSelectState('')}>×</button>
        </span>
      </span>}
    </header>
    <div className="tile-body">
      <div className="filters-in">
        <div className="pf-inline-segments" role="group" aria-label="按状态筛">
          {tabs.map(([value, label]) => <button
            key={value || 'all'}
            type="button"
            aria-pressed={stateFilter === value}
            onClick={() => onSelectState(value)}
          >{label}</button>)}
        </div>
      </div>
      {pageRows.length > 0
        ? <div className="grid-table" data-cols="tickets">
          <div className="gt-head">
            <span>票</span>
            <span>走到哪一步</span>
            <span>智能体</span>
            <span>谁的</span>
            <span>用了多久</span>
          </div>
          {pageRows.map(row => <button
            key={`${row.hub}/${row.ticket.id}`}
            type="button"
            className="gt-row"
            onClick={() => onOpenDrawer({ kind: 'ticket', hub: row.hub, id: row.ticket.id, fallback: row })}
          >
            <span className="gt-main">
              <strong>{row.ticket.title}</strong>
              <small>{row.ticket.slug} · {row.placeName}{row.sessionLane ? ' · 主会话' : ''}</small>
            </span>
            <span className="doing-step">
              <StepTrack row={row} />
              <small data-wait={row.stepTone === 'wait' ? '' : undefined} data-idle={row.stepTone === 'idle' ? '' : undefined}>
                {row.stepText}
              </small>
            </span>
            <span className="faces">
              {row.agents.length > 0
                ? row.agents.map(agent => <span
                  key={agent.name}
                  className="dash-ticket-face"
                  data-face={[...agent.name][0]}
                  data-live={agent.live ? '' : undefined}
                  title={agent.live ? `${agent.name}，正在跑` : agent.name}
                  aria-label={agent.name}
                />)
                : <small>{row.ticket.started === undefined ? '还没有' : '没记'}</small>}
            </span>
            <span>{row.ownerName}</span>
            <span>
              {row.ticket.started === undefined
                ? '还没开工'
                : formatDuration(Math.max(0, (row.ticket.closed ?? now) - row.ticket.started), true)}
            </span>
          </button>)}
        </div>
        : summary.missedHubs.length === 0 && <p className="blank">这里没有票。</p>}
      <MissedRows items={summary.missedHubs} />
      {shown.length > PER_PAGE && <Pager
        page={safePage}
        shown={pageRows.length}
        perPage={PER_PAGE}
        total={String(shown.length)}
        more={(safePage + 1) * PER_PAGE < shown.length}
        onTurn={onTurnPage}
      />}
    </div>
  </section>;
}

export function Tickets({ filter, now, hubs, reads, waitingAsks, focus, onClearFocus, onOpenDrawer }: DashboardPageProps) {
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

  if (summary.loading) {
    return <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="工单">
      <Loading what="工单" />
    </section>;
  }

  if (filter.scope === 'team' && !filter.hub) {
    return <section className="tile dead" style={{ '--cols': 12 } as CSSProperties} aria-label="工单">
      <h2>没有可查看全队数据的 AIHub</h2>
      <p>内置 AIHub 只有你自己，连上团队 AIHub 后就能看全队的票。</p>
    </section>;
  }

  if (summary.teamProblem) {
    const problem = summary.teamProblem;
    return <section className="tile dead" style={{ '--cols': 12 } as CSSProperties} aria-label="工单">
      <h2>{problem.kind === 'old' ? `${problem.name} 还没升级` : `${problem.name}没读到`}</h2>
      <p>
        {problem.kind === 'old'
          ? `${problem.name} 还没升级，看不到票的统计。请管理员升级这个 AIHub。`
          : '连不上这个 AIHub。上面可以换一个看，别的照常。'}
      </p>
      {problem.refresh && <Button size="small" onClick={problem.refresh}>再试一次</Button>}
    </section>;
  }

  const pickState = (next: TicketStateFilter, toggle = false) => {
    setStateFilter(current => toggle && current === next ? '' : next);
    setListPage(0);
    if (focus !== undefined) onClearFocus();
  };

  const shareTotal = Math.max(1, summary.stateAll.length);
  const shareItems: ShareBarItem[] = [
    { key: 'done', label: '完成', count: summary.done.length, tone: 'done' as const },
    { key: 'doing', label: '在做', count: summary.doing.length, tone: 'doing' as const },
    { key: 'waiting', label: '等人', count: summary.waiting.length, tone: 'wait' as const },
    { key: 'queued', label: '排队', count: summary.queued.length, tone: 'queued' as const },
  ].map(item => ({
    ...item,
    pressed: stateFilter === item.key,
    tip: {
      title: item.label,
      rows: [
        { label: '票', value: `${item.count} 张` },
        { label: '占', value: `${Math.round((item.count / shareTotal) * 100)}%` },
      ],
    },
    onClick: () => pickState(item.key as TicketStateFilter, true),
  }));

  const projectRows: RankBarRow[] = summary.projects.map(item => ({
    key: item.key,
    name: item.name,
    value: item.count,
    tip: item.count === null ? undefined : {
      title: item.name,
      rows: [
        { tone: 'c1', label: '完成', value: `${item.done} 张` },
        { tone: 'c1', label: '没做完', value: `${item.open} 张` },
      ],
    },
    onClick: item.count === null ? undefined : () => onOpenDrawer({ kind: 'list', title: `${item.name}的票`, tickets: item.tickets }),
  }));

  const mainRows: RankBarRow[] = summary.mains.map(item => ({
    key: item.session,
    name: item.title,
    value: item.tickets.length,
    extra: item.owner,
    onClick: () => onOpenDrawer({ kind: 'list', title: `${item.title}的票`, tickets: item.tickets }),
  }));

  const missedNames = summary.missedHubs.map(item => item.name).join('、');
  const workSince = filter.scope === 'mine' ? reads.work.value?.since : undefined;
  const mainsNote = workSince !== undefined && filter.from < workSince ? `主会话从 ${dayText(workSince)}起记` : '';

  return <>
    <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="票都在哪一步">
      <header>
        <h2>票都在哪一步</h2>
        <small>
          {rangeWord(filter.range)}完成的，加上还没做完的，共 {summary.stateAll.length} 张
          {missedNames ? `，不含${missedNames}` : ''}
        </small>
      </header>
      <div className="tile-body">
        {summary.stateAll.length > 0
          ? <ShareBar items={shareItems} />
          : <p className="blank">这段时间没有符合条件的票。</p>}
      </div>
    </section>

    <FlowCard title={`${everyWord(filter.range)}新建和完成`} summary={summary} onOpenDrawer={onOpenDrawer} />

    <section className="tile" style={{ '--cols': 5 } as CSSProperties} aria-label="从开工到完成要多久">
      <header>
        <h2>从开工到完成要多久</h2>
        {summary.medianTookMs !== null && <small>一半在 {formatDuration(summary.medianTookMs, true)}内</small>}
      </header>
      <div className="tile-body">
        {summary.medianTookMs !== null
          ? <ColumnsChart
            rows={summary.spanBuckets}
            series={[{ name: '票', color: 'c1', values: summary.spanBuckets.map(bucket => bucket.tickets.length) }]}
            label="用时分布"
            height={230}
            showValues
            onSelect={(row, i) => {
              const bucket = summary.spanBuckets[i];
              if (bucket && bucket.tickets.length > 0) {
                onOpenDrawer({ kind: 'list', title: row.title ?? row.label, tickets: bucket.tickets });
              }
            }}
          />
          : <p className="blank">这段时间还没有做完的票。</p>}
      </div>
    </section>

    <section className="tile" style={{ '--cols': 4 } as CSSProperties} aria-label="各项目各多少">
      <header><h2>各项目各多少</h2></header>
      <div className="tile-body">
        {projectRows.length > 0 ? <RankBars rows={projectRows} wide /> : <p className="blank">这里没有项目。</p>}
      </div>
    </section>

    <section className="tile" style={{ '--cols': 8 } as CSSProperties} aria-label="哪个会话的票多">
      <header>
        <h2>哪个会话的票多</h2>
        {mainsNote && <small>{mainsNote}</small>}
      </header>
      <div className="tile-body">
        {mainRows.length > 0
          ? <RankBars rows={mainRows} showExtra />
          : <p className="blank">{filter.scope === 'team' ? '全队视角不显示队友的主会话。' : '还没有记到对应的主会话。'}</p>}
      </div>
    </section>

    <TicketListCard
      cardRef={listRef}
      summary={summary}
      stateFilter={stateFilter}
      listPage={listPage}
      now={now}
      onSelectState={next => pickState(next)}
      onTurnPage={setListPage}
      onOpenDrawer={onOpenDrawer}
    />
  </>;
}
