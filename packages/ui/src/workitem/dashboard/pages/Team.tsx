import { useMemo, useState } from 'react';
import { dateMinute, dayText } from '@polyforge/ui/kit/browser';
import { Loading } from '@polyforge/ui/kit/components';
import type { DashboardPageProps, DrawerRecords } from '../board.ts';
import {
  DataTable, interactiveProps, RankBars, round1, ScaleKey, textWidth, toneVar,
  useChartTipBind, usePlotWidth,
  type ChartTone, type TimeBucket,
} from '../charts/index.ts';
import { AgentFace, DeadTile, MissedRows, Tile, ViewToggle } from '../parts/index.ts';
import { rangeWord, sinceText, unprojectedText } from '../words.ts';
import {
  buildTeamSummary,
  type TeamPairSummary,
  type TeamPersonSummary,
  type TeamStartBucket,
  type TeamSummary,
} from './team.ts';
import './team.css';

const MIN_CELL = 24;

function startRecords(starts: readonly TeamStartBucket[], now: number): DrawerRecords {
  const total = starts.reduce((sum, item) => sum + item.count, 0);
  return {
    label: `派发 ${total} 次`,
    items: starts.map(item => ({
      title: `${item.count} 次`,
      detail: [item.project, dateMinute(item.at, now)].filter(Boolean).join(' · '),
    })),
  };
}

function pairRecords(pair: TeamPairSummary, now: number): DrawerRecords {
  return {
    label: `通信 ${pair.count} 封`,
    items: pair.rows.map(item => ({
      title: `${item.count} 封`,
      detail: dateMinute(item.at, now),
    })),
    note: '只记次数，看不到内容。',
  };
}

function busyStatus(busy: number | undefined): { state: 'running' | 'done'; text: string } {
  if (busy === undefined) return { state: 'done', text: '没联系上' };
  if (busy > 0) return { state: 'running', text: `${busy} 个运行中` };
  return { state: 'done', text: '空闲' };
}

function PersonFooter({ page, person, mostDispatches }: {
  page: DashboardPageProps;
  person: TeamPersonSummary;
  mostDispatches: number;
}) {
  const barWidth = person.dispatchCount ? `${round1((person.dispatchCount / mostDispatches) * 100)}%` : '0%';
  const dispatchBody = <>
    <span>派了智能体</span>
    <b>{person.dispatchCount === null ? '无记录' : `${person.dispatchCount} 次`}</b>
    <i>{person.dispatchCount !== null && person.dispatchCount > 0 && <u style={{ width: barWidth }} />}</i>
  </>;
  const doneBody = <><span>已完成</span><b>{person.done.length} 张</b></>;
  const openStarts = () => page.onOpenDrawer({
    kind: 'list',
    title: `${person.name}派出的智能体`,
    records: startRecords(person.starts, page.now),
  });
  const openDone = () => page.onOpenDrawer({
    kind: 'list',
    title: `${person.name}完成的工单`,
    tickets: person.done,
  });

  return <footer>
    {person.starts.length > 0
      ? <button type="button" className="crew-bar" onClick={openStarts}>{dispatchBody}</button>
      : <div className="crew-bar">{dispatchBody}</div>}
    {person.done.length > 0
      ? <button type="button" className="crew-bar" onClick={openDone}>{doneBody}</button>
      : <div className="crew-bar">{doneBody}</div>}
  </footer>;
}

function PersonCard({ page, person, mostDispatches }: {
  page: DashboardPageProps;
  person: TeamPersonSummary;
  mostDispatches: number;
}) {
  const live = busyStatus(person.busy);
  const sub = person.since === undefined ? '派发无记录' : sinceText(person.since, page.filter.from);
  const allTickets = [...person.doing, ...person.done];
  const hasDetail = allTickets.length > 0 || person.starts.length > 0;
  const openPerson = () => page.onOpenDrawer({
    kind: 'list',
    title: person.name,
    tickets: allTickets,
    records: person.starts.length > 0 ? startRecords(person.starts, page.now) : undefined,
  });
  const personHead = <>
    <AgentFace name={person.name} large />
    <span><strong>{person.name}</strong>{sub && <small>{sub}</small>}</span>
  </>;

  return <article>
    <header>
      {hasDetail
        ? <button type="button" className="crew-who" onClick={openPerson}>{personHead}</button>
        : <span className="crew-who">{personHead}</span>}
      <span className="crew-live">
        <span className="state" data-state={live.state}><i />{live.text}</span>
      </span>
    </header>
    <div className="crew-tickets">
      {person.doing.length > 0
        ? person.doing.map(row => <button
          key={`${row.hub}/${row.ticket.id}`}
          type="button"
          onClick={() => page.onOpenDrawer({ kind: 'ticket', hub: row.hub, id: row.ticket.id, fallback: row })}
        >
          <strong>{row.ticket.title}</strong>
          <small data-wait={row.stepTone === 'wait' ? '' : undefined} data-idle={row.stepTone === 'idle' ? '' : undefined}>
            {row.stepText}
          </small>
        </button>)
        : <p className="blank">手上没有在做的工单。</p>}
    </div>
    <PersonFooter page={page} person={person} mostDispatches={mostDispatches} />
  </article>;
}

function CrewCard({ page, summary }: { page: DashboardPageProps; summary: TeamSummary }) {
  const note = [
    rangeWord(page.filter.range),
    sinceText(summary.earliestSince, page.filter.from, '派智能体'),
    unprojectedText(summary.unscopedStarts),
  ].filter(Boolean).join(' · ');

  return <Tile title="成员进行中的工单" note={note} kind="rows">
    {summary.people.length > 0
      ? <div className="crew">
        {summary.people.map(person => <PersonCard
          key={person.id}
          page={page}
          person={person}
          mostDispatches={summary.mostDispatches}
        />)}
      </div>
      : <p className="blank">这个 AIHub 还没有成员记录。</p>}
    {summary.ticketProblem && <MissedRows items={[summary.ticketProblem]} />}
  </Tile>;
}

type HeatGrid = {
  buckets: readonly TimeBucket[];
  left: number;
  cell: number;
  high: number;
  top: number;
  bind: ReturnType<typeof useChartTipBind>;
  onSelectCell: (person: TeamPersonSummary, bucketIndex: number) => void;
};

function HeatCell({ grid, person, colIndex, value, y }: {
  grid: HeatGrid;
  person: TeamPersonSummary;
  colIndex: number;
  value: number;
  y: number;
}) {
  const bucket = grid.buckets[colIndex]!;
  const lvl = value > 0 ? Math.min(5, Math.ceil((value / grid.top) * 5)) : 0;
  const tone = `h${lvl}` as ChartTone;
  const tip = {
    title: `${person.name} · ${bucket.title}`,
    rows: [{ tone: `h${Math.max(1, lvl)}` as ChartTone, label: '派发', value: `${value} 次` }],
  };
  const onClick = value > 0 ? () => grid.onSelectCell(person, colIndex) : undefined;
  return <g
    className="zone team-heat-cell"
    data-person={person.id}
    data-value={value}
    {...grid.bind(tip)}
    {...interactiveProps(`${person.name} · ${bucket.title} · 派发 ${value} 次`, onClick)}
  >
    <rect
      x={round1(grid.left + colIndex * grid.cell + 1)}
      y={y + 1}
      width={round1(grid.cell - 2)}
      height={grid.high - 2}
      rx={4}
      fill={toneVar(tone)}
    />
  </g>;
}

function HeatRow({ grid, person, y }: { grid: HeatGrid; person: TeamPersonSummary; y: number }) {
  const unkeptCount = person.heat.filter(value => value === null).length;
  const unkeptTip = {
    title: person.name,
    rows: [{ label: '派发', value: person.since !== undefined ? `${dayText(person.since)}前无记录` : '无记录' }],
  };

  return <g>
    <text className="name" x={0} y={round1(y + grid.high / 2 + 4)}>{person.name}</text>
    {unkeptCount > 0 && <g className="dash-unkept" data-person={person.id} {...grid.bind(unkeptTip)}>
      <rect x={round1(grid.left + 1)} y={y + 1} width={round1(grid.cell * unkeptCount - 2)} height={grid.high - 2} rx={4} />
      <text className="ax" x={round1(grid.left + (grid.cell * unkeptCount) / 2)} y={round1(y + grid.high / 2 + 4)} textAnchor="middle">
        无记录
      </text>
    </g>}
    {person.heat.map((value, colIndex) => (value === null
      ? null
      : <HeatCell key={colIndex} grid={grid} person={person} colIndex={colIndex} value={value} y={y} />))}
  </g>;
}

function TeamHeatmap({ buckets, people, phone, label, onSelectCell }: {
  buckets: readonly TimeBucket[];
  people: readonly TeamPersonSummary[];
  phone: boolean;
  label: string;
  onSelectCell: (person: TeamPersonSummary, bucketIndex: number) => void;
}) {
  const { ref, width } = usePlotWidth();
  const bind = useChartTipBind();
  if (!buckets.length || !people.length) return <p className="blank">这段时间没有派发记录。</p>;

  const high = phone ? 30 : 40;
  const left = phone ? 44 : 64;
  const cell = Math.max(MIN_CELL, (width - left) / buckets.length);
  const svgWidth = Math.max(width, left + cell * buckets.length);
  const svgHeight = people.length * high + 24;
  const top = Math.max(1, ...people.flatMap(person => person.heat.filter((v): v is number => v !== null)));
  const widest = Math.max(...buckets.map(col => textWidth(col.label))) + 6;
  const every = Math.max(1, Math.ceil(widest / cell));
  const grid: HeatGrid = { buckets, left, cell, high, top, bind, onSelectCell };

  return <div ref={ref} className="dash-plot-box team-heat-scroll">
    <svg
      className="dash-plot"
      viewBox={`0 0 ${round1(svgWidth)} ${round1(svgHeight)}`}
      width={round1(svgWidth)}
      height={round1(svgHeight)}
      role="group"
      aria-label={label}
    >
      {people.map((person, rowIndex) => <HeatRow key={person.id} grid={grid} person={person} y={rowIndex * high} />)}
      {buckets.map((col, colIndex) => ((buckets.length - 1 - colIndex) % every === 0
        ? <text
          key={colIndex}
          className="ax"
          x={round1(left + (colIndex + 0.5) * cell)}
          y={round1(people.length * high + 17)}
          textAnchor="middle"
        >
          {col.label}
        </text>
        : null))}
    </svg>
  </div>;
}

function HeatCard({ page, summary }: { page: DashboardPageProps; summary: TeamSummary }) {
  const [asTable, setAsTable] = useState(false);
  const title = page.filter.range === 'today' ? '谁几点在忙' : '谁哪天在忙';
  const note = ['按派发次数', unprojectedText(summary.unscopedStarts)].filter(Boolean).join(' · ');
  const side = <>
    <ScaleKey />
    <ViewToggle table={asTable} onToggle={() => setAsTable(value => !value)} />
  </>;
  const openCell = (person: TeamPersonSummary, index: number) => {
    page.onOpenDrawer({
      kind: 'list',
      title: `${person.name} · ${summary.buckets[index]!.title}`,
      records: startRecords(person.heatStarts[index]!, page.now),
    });
  };

  return <Tile cols={7} title={title} note={note} side={side}>
    {asTable
      ? <DataTable data={summary.heatTable} />
      : <TeamHeatmap
        buckets={summary.buckets}
        people={summary.people}
        phone={page.phone}
        label={title}
        onSelectCell={openCell}
      />}
  </Tile>;
}

function TalkCard({ page, summary }: { page: DashboardPageProps; summary: TeamSummary }) {
  const note = [
    summary.letterTotal > 0 ? `${summary.letterTotal} 封` : '',
    page.filter.project ? '不分项目' : '',
  ].filter(Boolean).join(' · ');

  return <Tile cols={5} title="谁和谁在通信" note={note}>
    {summary.pairs.length > 0
      ? <RankBars
        wide
        format={value => `${value} 封`}
        rows={summary.pairs.map(pair => ({
          key: pair.key,
          name: pair.label,
          value: pair.count,
          onClick: () => page.onOpenDrawer({
            kind: 'list',
            title: pair.label,
            records: pairRecords(pair, page.now),
          }),
        }))}
      />
      : <p className="blank">这段时间没有人互相写信。</p>}
  </Tile>;
}

export function Team(page: DashboardPageProps) {
  const { filter, now, hubs, reads, openSettings } = page;
  const summary = useMemo(
    () => buildTeamSummary({ filter, now, hubs, reads }),
    [filter, now, hubs, reads],
  );

  if (!filter.hub) {
    return <DeadTile
      label="团队"
      heading="连上团队的 AIHub 才有这一页"
      message="内置 AIHub 只有你自己，连上团队 AIHub 后就能看队友在做什么。"
      action={{ label: '去设置', onClick: () => openSettings('cells') }}
    />;
  }
  if (summary.loading) {
    return <Tile title="团队"><Loading what="团队数据" /></Tile>;
  }
  if (summary.pageProblem) {
    const problem = summary.pageProblem;
    return <DeadTile
      label="团队"
      heading={problem.kind === 'old' ? `${problem.name} 版本过低` : `${problem.name} 读取失败`}
      message={problem.kind === 'old'
        ? `${problem.name} 版本过低，请管理员升级这个 AIHub。`
        : '无法连接这个 AIHub。上面可以换一个看，其他照常。'}
      onRetry={problem.kind === 'old' ? undefined : problem.refresh}
    />;
  }

  return <>
    <CrewCard page={page} summary={summary} />
    <HeatCard page={page} summary={summary} />
    <TalkCard page={page} summary={summary} />
  </>;
}
