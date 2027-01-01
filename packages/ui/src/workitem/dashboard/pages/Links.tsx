import { useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { LinkNode, LinkStart, TeamReply } from '@polyforge/contract';
import { dateMinute, dayText, relativeTime } from '@polyforge/ui/kit/browser';
import { CloseIcon, Loading } from '@polyforge/ui/kit/components';
import { AgentsPage, type AgentsView } from '../AgentsPage.tsx';
import type { DashboardPageProps, DrawerSessionItem, DrawerTicketEntry, HubProblem } from '../board.ts';
import { collectHubProblems, parseProjectFilter, projectDisplay, projectKey, ticketOwnerName, uniqueAgents } from '../board.ts';
import { ChartLegend, ColumnsChart, DataTable, LinesChart, RankBars, seriesTable } from '../charts/index.ts';
import { edgeText, edgeUnit, layoutGraph, RelationGraph } from '../graph/index.ts';
import type { GraphData, GraphLayout, LayoutEdge, LayoutNode } from '../graph/index.ts';
import { DeadTile, DoingList, MissedRows, SliceBody, Tile, ViewToggle } from '../parts/index.ts';
import type { DoingItem } from '../parts/index.ts';
import { everyWord, sinceText, ticketSpanText, unprojectedText } from '../words.ts';
import {
  buildMineLinks, buildRoundStats, buildTeamLinks, buildTraffic,
  edgeStarts, nodeConnections, topPairs,
} from './links-data.ts';
import './links.css';

const SIDE_LIMIT = 40;

type GraphModel = {
  data: GraphData;
  mineStarts: readonly LinkStart[];
  layout: GraphLayout;
  nodeMap: Map<string, LinkNode>;
  nodeById: Map<string, LayoutNode>;
  nameOf: Map<string, string>;
  teamMode: boolean;
  peopleById: Map<string, TeamReply['people'][number]>;
  unrecorded?: ReadonlySet<string>;
  teamSince?: number;
};

function nodeAbout(node: LayoutNode, teamMode: boolean, person?: TeamReply['people'][number]): string {
  if (node.kind === 'person') return !teamMode ? '此主机' : person?.since !== undefined ? `从 ${dayText(person.since)}起` : '无记录';
  if (node.kind === 'timer') return '到点自己开工';
  if (node.kind === 'event') return '收到事件开工';
  return node.kind === 'agent' ? '智能体' : '主会话';
}

function EdgeDetail({ page, edge, model }: { page: DashboardPageProps; edge: LayoutEdge; model: GraphModel }) {
  const { hubs, now, onOpenSession, renderSessionMark } = page;
  const { teamMode, nameOf, nodeMap, nodeById, peopleById, mineStarts } = model;
  if (teamMode) {
    const unit = edge.kind === 'letter' ? '封' : '次';
    const fromPerson = edge.kind === 'start' && edge.from.startsWith('p:') ? peopleById.get(edge.from.slice(2)) : undefined;
    const rows = [...(edge.kind === 'letter' ? edge.letters : edge.starts)].sort((a, b) => b.at - a.at).slice(0, SIDE_LIMIT);
    return <>
      <p className="side-sum">
        {edge.kind === 'letter' ? '写信' : '派发'} <b>{edgeUnit(edge)}</b>
        {fromPerson?.since !== undefined && ` · 从 ${dayText(fromPerson.since)}起`}
      </p>
      <ul className="lines">
        {rows.map((row, idx) => {
          const project = edge.kind === 'start' && row.project ? projectDisplay(row.project, hubs) : '';
          const detail = [project, dateMinute(row.at, now)].filter(Boolean).join(' · ');
          return <li key={`${row.at}-${row.project ?? ''}-${idx}`}>
            <div className="line">
              <strong>{row.count ?? 1} {unit}</strong>
              <small>{detail}</small>
            </div>
          </li>;
        })}
        {edge.kind === 'letter' && <li><div className="line"><small>只记次数，看不到内容。</small></div></li>}
      </ul>
    </>;
  }

  const letters = edge.kind === 'letter'
    ? [...edge.letters].sort((a, b) => b.at - a.at).slice(0, SIDE_LIMIT)
    : [];
  const starts = edge.kind === 'start'
    ? [...edgeStarts(edge, mineStarts, nodeById)].sort((a, b) => b.at - a.at).slice(0, SIDE_LIMIT)
    : [];

  return <>
    <p className="side-sum">{edge.kind === 'letter' ? '写信' : '派发'} <b>{edgeUnit(edge)}</b></p>
    <ul className="lines">
      {edge.kind === 'letter'
        ? letters.map((row, idx) => {
          const project = row.project ? projectDisplay(row.project, hubs) : '';
          const detail = [row.wi, project, relativeTime(row.at, now, 'page')].filter(Boolean).join(' · ');
          return <li key={`${row.session}-${row.at}-${idx}`}>
            <button type="button" className="line" onClick={() => onOpenSession(row.session)}>
              <span>
                <strong>{nameOf.get(row.from) ?? row.from} → {nameOf.get(row.to) ?? row.to}</strong>
                <small>{detail}</small>
              </span>
            </button>
          </li>;
        })
        : starts.map((row, idx) => {
          const target = nodeMap.get(row.to);
          const project = row.project ? projectDisplay(row.project, hubs) : '';
          const detail = [project, relativeTime(row.at, now, 'page')].filter(Boolean).join(' · ');
          return <li key={`${row.session}-${row.at}-${idx}`}>
            <button type="button" className="line" disabled={!row.session} onClick={() => row.session && onOpenSession(row.session)}>
              {target?.harness && renderSessionMark(target.harness, row.live ? 'running' : 'done')}
              <span>
                <strong>{target?.name ?? row.to}</strong>
                <small>{detail}</small>
              </span>
              {row.live && <span className="state" data-state="running"><i />运行中</span>}
            </button>
          </li>;
        })}
    </ul>
  </>;
}

function LiveSide({ model, onPick }: { model: GraphModel; onPick: (id: string | null) => void }) {
  const { layout, nodeById, nameOf, teamMode, peopleById } = model;
  const rows = teamMode
    ? [...peopleById.values()]
      .filter(person => (person.busy ?? 0) > 0)
      .sort((a, b) => (b.busy ?? 0) - (a.busy ?? 0))
      .map(person => ({
        key: person.id,
        title: person.name,
        detail: `${person.busy} 个在忙`,
        pickId: nodeById.has(`p:${person.id}`) ? `p:${person.id}` : undefined,
      }))
    : layout.edges
      .filter(edge => edge.kind === 'start' && edge.live > 0 && nodeById.get(edge.to)?.kind === 'agent')
      .map(edge => ({
        key: edge.id,
        title: edgeText(edge, nameOf),
        detail: `${edge.live} 个运行中 · 共 ${edge.count} 次`,
        pickId: edge.id,
      }));
  return <>
    <h3>正在配合</h3>
    {rows.length > 0
      ? <ul className="pairs">
        {rows.map(row => <li key={row.key}>
          <button type="button" disabled={!row.pickId} onClick={() => row.pickId && onPick(row.pickId)}>
            <strong>{row.title}</strong>
            <small>{row.detail}</small>
          </button>
        </li>)}
      </ul>
      : <p className="blank">{teamMode ? '现在没有在忙的。' : '现在没有运行中的。'}</p>}
  </>;
}

function GraphSide({ page, model, pick, onPick }: {
  page: DashboardPageProps;
  model: GraphModel;
  pick: string | null;
  onPick: (id: string | null) => void;
}) {
  const { layout, nodeById, nameOf, teamMode, peopleById } = model;
  if (!pick) return <LiveSide model={model} onPick={onPick} />;

  const close = <button type="button" className="card-tool" aria-label="取消选中" onClick={() => onPick(null)}><CloseIcon /></button>;
  const edge = layout.edges.find(item => item.id === pick);
  if (edge) return <><h3><span>{edgeText(edge, nameOf)}</span>{close}</h3><EdgeDetail page={page} edge={edge} model={model} /></>;

  const node = nodeById.get(pick);
  if (!node) return null;
  const person = node.kind === 'person' ? peopleById.get(node.id.replace(/^p:/, '')) : undefined;
  const conn = nodeConnections(layout, node);
  const startLabel = node.kind === 'agent' ? '谁派的' : node.kind === 'person' ? '交给了' : '派给了';
  const startValue = teamMode && node.kind === 'person' && person?.since === undefined ? '无记录' : String(conn.startCount);

  return <>
    <h3><span>{node.name}</span>{close}</h3>
    <p className="side-sum">{nodeAbout(node, teamMode, person)}</p>
    <p className="side-facts">
      <span><b>{startValue}</b>{node.kind === 'agent' ? '次被派' : '次派出'}</span>
      {!teamMode && <span><b>{conn.liveCount}</b>个运行中</span>}
      {teamMode && person?.busy !== undefined && <span><b>{person.busy}</b>个在忙</span>}
      {node.kind !== 'timer' && node.kind !== 'event' && <span><b>{conn.letterCount}</b>封信</span>}
    </p>
    {conn.startEdges.length > 0 && <>
      <h4>{startLabel}</h4>
      <RankBars rows={conn.startEdges.slice(0, 7).map(item => {
        const targetId = node.kind === 'agent' ? item.from : item.to;
        return { key: item.id, name: nameOf.get(targetId) ?? targetId, value: item.count, onClick: () => onPick(item.id) };
      })} />
    </>}
    {conn.letterEdges.length > 0 && <>
      <h4>和谁写信</h4>
      <RankBars rows={conn.letterEdges.slice(0, 7).map(item => {
        const otherId = item.from === node.id ? item.to : item.from;
        return { key: item.id, name: nameOf.get(otherId) ?? otherId, value: item.count, onClick: () => onPick(item.id) };
      })} />
    </>}
  </>;
}

function TeamBlockedCard({ hubName, hasHub, reading, oldHub, onRetry }: {
  hubName: string;
  hasHub: boolean;
  reading: boolean;
  oldHub: boolean;
  onRetry: () => void;
}) {
  if (!hasHub) return <Tile title="协作关系"><p className="blank">没有团队 AIHub。</p></Tile>;
  if (reading) return <Tile title="协作关系"><Loading what="全队协作数据" /></Tile>;
  if (oldHub) return <Tile title="协作关系"><p className="blank">{hubName} 版本过低，看不到全队的协作统计。请管理员升级这个 AIHub。</p></Tile>;
  return <DeadTile label="协作关系" heading={`${hubName} 读取失败`} message="无法连接此 AIHub。可在上方切换，其他 AIHub 不受影响。" onRetry={onRetry} />;
}

function GraphCard({ page, model, note, activePick, asTable, sectionRef, sideRef, onToggleTable, onSelectPick }: {
  page: DashboardPageProps;
  model: GraphModel;
  note: string;
  activePick: string | null;
  asTable: boolean;
  sectionRef: RefObject<HTMLElement | null>;
  sideRef: RefObject<HTMLElement | null>;
  onToggleTable: () => void;
  onSelectPick: (id: string | null) => void;
}) {
  const pickedEdge = activePick ? model.layout.edges.find(edge => edge.id === activePick) : undefined;
  const pickedNode = activePick ? model.nodeById.get(activePick) : undefined;
  const side = <>
    <ChartLegend items={[{ label: '派发', color: 'c1', kind: 'line' }, { label: '写信', color: 'c2', kind: 'dots' }]} />
    <span className="dash-legend"><span>线越粗次数越多</span></span>
    {model.layout.edges.length > 0 && <ViewToggle table={asTable} onToggle={onToggleTable} />}
  </>;
  const pickCount = pickedEdge ? edgeUnit(pickedEdge) : pickedNode && !model.unrecorded?.has(pickedNode.id) ? `${pickedNode.count} 次` : '';
  const scrollToSide = () => sideRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  const content = <>
    {page.phone && <p className="pick-bar" data-on={activePick ? '' : undefined}>
      {activePick
        ? <>
          <strong>{pickedEdge ? edgeText(pickedEdge, model.nameOf) : pickedNode?.name}</strong>
          {pickCount && <span>{pickCount}</span>}
          <button type="button" className="go" onClick={scrollToSide}>明细</button>
          <button type="button" className="card-tool" aria-label="取消选中" onClick={() => onSelectPick(null)}><CloseIcon /></button>
        </>
        : <span>点一个点或一条线，看它的明细</span>}
    </p>}
    <div className="graph-split">
      <div className="graph-pane">
        <RelationGraph
          data={model.data}
          pick={activePick}
          asTable={asTable}
          hideLive={model.teamMode}
          unrecorded={model.unrecorded}
          onPick={next => onSelectPick(next ? (next.kind === 'node' ? next.node.id : next.edge.id) : null)}
        />
      </div>
      <aside ref={sideRef} className="graph-side" data-open={activePick ? '' : undefined} aria-live="polite">
        <GraphSide page={page} model={model} pick={activePick} onPick={onSelectPick} />
      </aside>
    </div>
  </>;
  return <Tile title="协作关系" note={note} side={side} sectionRef={sectionRef}>
    {model.teamMode ? content : <SliceBody slice={page.reads.links} what="协作关系">{content}</SliceBody>}
  </Tile>;
}

function RoundsCard({ page, rounds, asTable, onToggleTable }: {
  page: DashboardPageProps;
  rounds: ReturnType<typeof buildRoundStats>;
  asTable: boolean;
  onToggleTable: () => void;
}) {
  const note = rounds.recordedCount > 0
    ? `平均 ${rounds.average} 轮${rounds.unrecordedDone ? `，另有 ${rounds.unrecordedDone} 张无记录` : ''}`
    : rounds.unrecordedDone > 0 ? '无记录' : undefined;
  const side = rounds.recordedCount > 0 ? <ViewToggle table={asTable} onToggle={onToggleTable} /> : undefined;
  const series = [{ name: '工单', color: 'c1' as const, values: rounds.buckets.map(item => item.tickets.length) }];
  const openRoundBucket = (title: string, index: number) => {
    page.onOpenDrawer({ kind: 'list', title, tickets: rounds.buckets[index]!.tickets });
  };
  return <Tile cols={5} title="写代码和审查来回几轮" note={note} side={side}>
    {rounds.recordedCount > 0
      ? (asTable
        ? <DataTable data={seriesTable(rounds.buckets, series)} />
        : <ColumnsChart
          rows={rounds.buckets}
          series={series}
          label="来回几轮"
          height={page.phone ? 210 : 278}
          showValues
          onSelect={(row, index) => openRoundBucket(row.title ?? row.label, index)}
        />)
      : <p className="blank">{rounds.unrecordedDone > 0 ? '这段时间做完的工单没有记到轮数。' : '这段时间还没有做完的工单。'}</p>}
  </Tile>;
}

function BackTicketsCard({ page, entries, missed }: {
  page: DashboardPageProps;
  entries: readonly DrawerTicketEntry[];
  missed: readonly HubProblem[];
}) {
  const items: DoingItem[] = entries.map(entry => {
    const { hub, ticket, work } = entry;
    return {
      key: `${hub}/${ticket.id}`,
      title: ticket.title,
      meta: [projectDisplay(projectKey(hub, ticket.project), page.hubs), ticketOwnerName(entry)].filter(Boolean).join(' · '),
      steps: work?.steps,
      stepText: `来回 ${work!.rounds} 轮 · ${ticket.at === 'done' ? '已合入' : '进行中'}`,
      agents: uniqueAgents(work),
      emptyAgents: ticket.started === undefined ? '还没有' : '无记录',
      spanText: ticketSpanText(ticket, page.now),
      onOpen: () => page.onOpenDrawer({ kind: 'ticket', hub, id: ticket.id, fallback: entry, story: 'order' }),
    };
  });
  return <Tile cols={7} title="来回最多的工单" note="点一张看先后" kind="rows">
    {items.length > 0 ? <DoingList items={items} className="links-doing" /> : missed.length === 0 && <p className="blank">没有来回超过一轮的工单。</p>}
    <MissedRows items={missed} />
  </Tile>;
}

function TrafficCard({ page, model, note, traffic, asTable, onToggleTable }: {
  page: DashboardPageProps;
  model: GraphModel;
  note?: string;
  traffic: ReturnType<typeof buildTraffic>;
  asTable: boolean;
  onToggleTable: () => void;
}) {
  const side = traffic.hasData ? <ViewToggle table={asTable} onToggle={onToggleTable} /> : undefined;
  const openBucket = (title: string, index: number) => {
    const sessions: DrawerSessionItem[] = [...traffic.startGroups[index]!]
      .sort((a, b) => b.at - a.at)
      .map(start => {
        const from = model.nodeMap.get(start.from);
        const to = model.nodeMap.get(start.to);
        const project = start.project ? projectDisplay(start.project, page.hubs) : '';
        const meta = [project, relativeTime(start.at, page.now, 'page')].filter(Boolean).join(' · ');
        return {
          session: start.session,
          title: `${from?.name ?? start.from} → ${to?.name ?? start.to}`,
          harness: to?.harness ?? from?.harness ?? 'claude',
          meta,
          ...(start.live ? { value: '运行中' } : {}),
        };
      });
    page.onOpenDrawer({ kind: 'list', title, sessions, letters: traffic.letterGroups[index]!, nodes: model.data.nodes });
  };
  return <Tile cols={7} title={`${everyWord(page.filter.range)}派发和写信`} note={note} side={side}>
    {!traffic.hasData
      ? <p className="blank">这段时间没有派发，也没有写信。</p>
      : asTable
        ? <DataTable data={seriesTable(traffic.buckets, traffic.series)} />
        : <LinesChart
          rows={traffic.buckets}
          series={traffic.series}
          label="派发和写信"
          height={220}
          keptSince={model.teamMode ? model.teamSince : undefined}
          onSelect={model.teamMode ? undefined : (row, index) => openBucket(row.title ?? row.label, index)}
        />}
  </Tile>;
}

function useLinksModel(page: DashboardPageProps) {
  const { filter, now, reads } = page;
  const teamMode = filter.scope === 'team';
  const mine = useMemo(() => buildMineLinks(reads.links.value, filter.project), [reads.links.value, filter.project]);
  const team = useMemo(() => buildTeamLinks(reads.team.value, filter.hub, filter.project), [reads.team.value, filter.hub, filter.project]);
  const graphData: GraphData = teamMode ? team.data : mine.data;
  const layout = useMemo(() => layoutGraph(graphData), [graphData]);
  const nodeMap = useMemo(() => new Map(graphData.nodes.map(node => [node.id, node])), [graphData.nodes]);
  const nodeById = useMemo(() => new Map(layout.nodes.map(node => [node.id, node])), [layout.nodes]);
  const nameOf = useMemo(() => new Map(layout.nodes.map(node => [node.id, node.name])), [layout.nodes]);
  const pairs = useMemo(() => topPairs(layout, nodeById), [layout, nodeById]);
  const rawWork = reads.work.value?.work;
  const rounds = useMemo(
    () => buildRoundStats(reads.tickets, rawWork ?? [], filter),
    [reads.tickets, rawWork, filter],
  );
  const traffic = useMemo(() => buildTraffic(filter.range, now, teamMode, mine, team), [filter.range, now, teamMode, mine, team]);

  const model: GraphModel = {
    data: graphData, mineStarts: mine.starts, layout, nodeMap, nodeById, nameOf,
    teamMode, peopleById: team.peopleById, unrecorded: teamMode ? team.unrecorded : undefined, teamSince: team.since,
  };
  const mineSummary = `派发 ${mine.starts.length} 次，写信 ${mine.letters.length} 封`;
  const graphNote = teamMode
    ? [
      team.since !== undefined ? `从 ${dayText(team.since)}起` : '',
      `派发 ${team.since !== undefined ? `${team.startCount} 次` : '无记录'}，写信 ${team.letterCount} 封`,
      filter.project ? '写信不分项目' : '',
      unprojectedText(team.unscopedStarts),
    ].filter(Boolean).join(' · ')
    : [mineSummary, unprojectedText(mine.unscopedStarts)].filter(Boolean).join(' · ');
  const trafficSince = team.since === undefined ? '派发无记录' : sinceText(team.since, filter.from, '派发');
  const trafficNote = teamMode
    ? [trafficSince, filter.project ? '写信不分项目' : ''].filter(Boolean).join('，') || undefined
    : undefined;

  return { model, pairs, rounds, traffic, graphNote, trafficNote };
}

function PairsCard({ pairs, nameOf, onPick }: {
  pairs: readonly LayoutEdge[];
  nameOf: Map<string, string>;
  onPick: (id: string) => void;
}) {
  const rows = pairs.map(edge => ({
    key: edge.id,
    name: edgeText(edge, nameOf),
    value: edge.count,
    onClick: () => onPick(edge.id),
  }));
  return <Tile cols={5} title="配合最多的">
    {rows.length > 0 ? <RankBars wide rows={rows} /> : <p className="blank">这段时间没有派过活。</p>}
  </Tile>;
}

export function Links(page: DashboardPageProps) {
  const { filter, now, hubs, reads, focus, onClearFocus, onWrite } = page;
  const [pick, setPick] = useState<string | null>(null);
  const [tables, setTables] = useState<Record<string, boolean>>({});
  const [agentsView, setAgentsView] = useState<AgentsView>({ all: false, grouping: 'machine', paging: { of: '', page: 0 } });
  const graphRef = useRef<HTMLElement>(null);
  const sideRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!focus) return;
    setPick(focus);
    onClearFocus();
    graphRef.current?.scrollIntoView({ block: 'nearest' });
  }, [focus, onClearFocus]);

  const toggleTable = (id: string) => setTables(current => ({ ...current, [id]: !current[id] }));
  const { model, pairs, rounds, traffic, graphNote, trafficNote } = useLinksModel(page);
  const activePick = pick && (model.nodeById.has(pick) || model.layout.edges.some(edge => edge.id === pick)) ? pick : null;
  const parsed = parseProjectFilter(filter.project);
  const relevantHubs = parsed.kind === 'all' ? hubs : hubs.filter(hub => hub.profile === parsed.profile);
  const missedHubs = collectHubProblems(relevantHubs, reads.tickets);
  const projectName = parsed.kind === 'project' ? parsed.project : '';
  const teamHub = hubs.find(item => item.profile === filter.hub);
  const teamIssue = reads.team.value?.issue;
  const teamReading = Boolean(reads.team.reading && !reads.team.value);
  const teamFailed = Boolean(reads.team.error && !reads.team.value);
  const teamBlocked = model.teamMode && (!filter.hub || teamReading || Boolean(teamIssue) || teamFailed);

  return <>
    {teamBlocked
      ? <TeamBlockedCard
        hubName={teamHub?.name ?? filter.hub ?? ''}
        hasHub={Boolean(filter.hub)}
        reading={teamReading}
        oldHub={teamIssue?.reason === 'old'}
        onRetry={reads.team.refresh}
      />
      : <>
        <GraphCard page={page} model={model} note={graphNote} activePick={activePick} asTable={Boolean(tables.graph)}
          sectionRef={graphRef} sideRef={sideRef} onToggleTable={() => toggleTable('graph')} onSelectPick={setPick} />
        {!model.teamMode && <>
          <RoundsCard page={page} rounds={rounds} asTable={Boolean(tables.rounds)} onToggleTable={() => toggleTable('rounds')} />
          <BackTicketsCard page={page} entries={rounds.topBack} missed={missedHubs} />
        </>}
        <TrafficCard
          page={page}
          model={model}
          note={trafficNote}
          traffic={traffic}
          asTable={Boolean(tables.traffic)}
          onToggleTable={() => toggleTable('traffic')}
        />
        <PairsCard pairs={pairs} nameOf={model.nameOf} onPick={setPick} />
      </>}
    {model.teamMode && filter.hub && <Tile title="队友公开的会话">
      <AgentsPage profile={filter.hub} project={projectName} now={now} view={agentsView} onView={setAgentsView} onWrite={onWrite} />
    </Tile>}
  </>;
}
