import { useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { LinkNode, LinksReply, TeamReply } from '@polyforge/contract';
import { dateMinute, dayText, relativeTime } from '@polyforge/ui/kit/browser';
import { CloseIcon, Loading } from '@polyforge/ui/kit/components';
import { AgentsPage, type AgentsView } from '../AgentsPage.tsx';
import type { DashboardPageProps, DrawerTicketEntry, HubTicketsSlice } from '../board.ts';
import { parseProjectFilter, projectDisplay, projectKey, ticketOwnerName, uniqueAgents } from '../board.ts';
import { ChartLegend, ColumnsChart, DataTable, LinesChart, RankBars, seriesTable } from '../charts/index.ts';
import { layoutGraph, RelationGraph } from '../graph/index.ts';
import type { GraphLayout, LayoutEdge, LayoutNode } from '../graph/index.ts';
import { DeadTile, DoingList, MissedRows, SliceBody, Tile, ViewToggle } from '../parts/index.ts';
import type { DoingItem } from '../parts/index.ts';
import { everyWord, ticketSpanText, unprojectedText } from '../words.ts';
import {
  buildMineLinks, buildRoundStats, buildTeamLinks, buildTraffic,
  groupTeamEdgeBuckets, nodeConnections, resolveFocusEffect, toDrawerRun, topPairs,
} from './links-data.ts';
import './links.css';

const SIDE_LIMIT = 40;

type GraphModel = {
  data: LinksReply;
  layout: GraphLayout;
  nodeMap: Map<string, LinkNode>;
  nodeById: Map<string, LayoutNode>;
  nameOf: Map<string, string>;
  teamMode: boolean;
  peopleById: Map<string, TeamReply['people'][number]>;
  teamSince?: number;
};

function edgeText(edge: LayoutEdge, nameOf: Map<string, string>): string {
  const from = nameOf.get(edge.from) ?? edge.from;
  const to = nameOf.get(edge.to) ?? edge.to;
  return edge.kind === 'letter' ? `${from} ↔ ${to}` : `${from} → ${to}`;
}

function edgeUnit(edge: LayoutEdge): string {
  return edge.kind === 'letter' ? `${edge.count} 封` : `${edge.count} 次`;
}

function nodeAbout(node: LayoutNode, teamMode: boolean, person?: TeamReply['people'][number]): string {
  if (node.kind === 'person') return !teamMode ? '你' : person?.since !== undefined ? `从 ${dayText(person.since)}起` : '没记';
  if (node.kind === 'timer') return '到点自己开工';
  return node.kind === 'agent' ? '智能体' : '主会话';
}

function EdgeDetail({ page, edge, model }: { page: DashboardPageProps; edge: LayoutEdge; model: GraphModel }) {
  const { hubs, now, onOpenSession, renderSessionMark } = page;
  const { teamMode, nameOf, nodeMap, teamSince } = model;
  if (teamMode) {
    const unit = edge.kind === 'letter' ? '封' : '次';
    return <>
      <p className="side-sum">
        {edge.kind === 'letter' ? '写信' : '派活'} <b>{edgeUnit(edge)}</b>
        {edge.kind === 'start' && teamSince !== undefined && ` · 从 ${dayText(teamSince)}起`}
      </p>
      <ul className="lines">
        {groupTeamEdgeBuckets(edge).slice(0, SIDE_LIMIT).map((row, idx) => <li key={`${row.at}-${row.project ?? ''}-${idx}`}>
          <div className="line">
            <strong>{row.count} {unit}</strong>
            <small>{[row.project ? projectDisplay(row.project, hubs) : '', dateMinute(row.at, now)].filter(Boolean).join(' · ')}</small>
          </div>
        </li>)}
        {edge.kind === 'letter' && <li><div className="line"><small>只记次数，看不到内容。</small></div></li>}
      </ul>
    </>;
  }

  const toNode = nodeMap.get(edge.to);
  return <>
    <p className="side-sum">{edge.kind === 'letter' ? '写信' : '派活'} <b>{edgeUnit(edge)}</b></p>
    <ul className="lines">
      {edge.kind === 'letter'
        ? [...edge.letters].sort((a, b) => b.at - a.at).slice(0, SIDE_LIMIT).map((row, idx) => <li key={`${row.session}-${row.at}-${idx}`}>
          <button type="button" className="line" onClick={() => onOpenSession(row.session)}>
            <span>
              <strong>{nameOf.get(row.from) ?? row.from} → {nameOf.get(row.to) ?? row.to}</strong>
              <small>{[row.wi, row.project ? projectDisplay(row.project, hubs) : '', relativeTime(row.at, now, 'page')].filter(Boolean).join(' · ')}</small>
            </span>
          </button>
        </li>)
        : [...edge.starts].sort((a, b) => b.at - a.at).slice(0, SIDE_LIMIT).map((row, idx) => <li key={`${row.session}-${row.at}-${idx}`}>
          <button type="button" className="line" disabled={!row.session} onClick={() => row.session && onOpenSession(row.session)}>
            {toNode?.harness && renderSessionMark(toNode.harness, row.live ? 'running' : 'done')}
            <span>
              <strong>{toNode?.name ?? edge.to}</strong>
              <small>{[row.project ? projectDisplay(row.project, hubs) : '', relativeTime(row.at, now, 'page')].filter(Boolean).join(' · ')}</small>
            </span>
            {row.live && <span className="state" data-state="running"><i />在跑</span>}
          </button>
        </li>)}
    </ul>
  </>;
}

function GraphSide({ page, model, pick, onPick }: {
  page: DashboardPageProps;
  model: GraphModel;
  pick: string | null;
  onPick: (id: string | null) => void;
}) {
  const { layout, nodeById, nameOf, teamMode, peopleById } = model;
  if (!pick) {
    const live = layout.edges.filter(edge => edge.kind === 'start' && edge.live > 0 && nodeById.get(edge.to)?.kind === 'agent');
    return <>
      <h3>正在配合</h3>
      {live.length > 0
        ? <ul className="pairs">
          {live.map(edge => <li key={edge.id}>
            <button type="button" onClick={() => onPick(edge.id)}>
              <strong>{edgeText(edge, nameOf)}</strong>
              <small>{edge.live} 个在跑 · 共 {edge.count} 次</small>
            </button>
          </li>)}
        </ul>
        : <p className="blank">现在没有在跑的。</p>}
    </>;
  }

  const close = <button type="button" className="card-tool" aria-label="取消选中" onClick={() => onPick(null)}><CloseIcon /></button>;
  const edge = layout.edges.find(item => item.id === pick);
  if (edge) return <><h3><span>{edgeText(edge, nameOf)}</span>{close}</h3><EdgeDetail page={page} edge={edge} model={model} /></>;

  const node = nodeById.get(pick);
  if (!node) return null;
  const person = node.kind === 'person' ? peopleById.get(node.id.replace(/^p:/, '')) : undefined;
  const conn = nodeConnections(layout, node);
  const startLabel = node.kind === 'agent' ? '谁派的' : node.kind === 'person' && teamMode ? '交给了' : '派给了';
  const startValue = teamMode && node.kind === 'person' && person?.since === undefined ? '没记' : String(conn.startCount);

  return <>
    <h3><span>{node.name}</span>{close}</h3>
    <p className="side-sum">{nodeAbout(node, teamMode, person)}</p>
    <p className="side-facts">
      <span><b>{startValue}</b>{node.kind === 'agent' ? '次被派' : '次派出'}</span>
      {!teamMode && <span><b>{conn.liveCount}</b>个在跑</span>}
      {teamMode && person?.busy !== undefined && <span><b>{person.busy}</b>个在忙</span>}
      {node.kind !== 'timer' && <span><b>{conn.letterCount}</b>封信</span>}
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
  if (!hasHub) return <Tile title="谁和谁配合"><p className="blank">没有团队 AIHub。</p></Tile>;
  if (reading) return <Tile title="谁和谁配合"><Loading what="全队协作数据" /></Tile>;
  if (oldHub) return <Tile title="谁和谁配合"><p className="blank">{hubName} 还没升级，看不到全队的协作统计。请管理员升级这个 AIHub。</p></Tile>;
  return <DeadTile label="谁和谁配合" heading={`${hubName} 没读到`} message="连不上这个 AIHub。上面可以换一个看，别的照常。" onRetry={onRetry} />;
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
    <ChartLegend items={[{ label: '派活', color: 'c1', kind: 'line' }, { label: '写信', color: 'c2', kind: 'dots' }]} />
    <span className="dash-legend"><span>线越粗次数越多</span></span>
    {model.layout.edges.length > 0 && <ViewToggle table={asTable} onToggle={onToggleTable} />}
  </>;
  const content = <>
    {page.phone && <p className="pick-bar" data-on={activePick ? '' : undefined}>
      {activePick
        ? <>
          <strong>{pickedEdge ? edgeText(pickedEdge, model.nameOf) : pickedNode?.name}</strong>
          <span>{pickedEdge ? edgeUnit(pickedEdge) : `${pickedNode?.count ?? 0} 次`}</span>
          <button type="button" className="go" onClick={() => sideRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })}>明细</button>
          <button type="button" className="card-tool" aria-label="取消选中" onClick={() => onSelectPick(null)}><CloseIcon /></button>
        </>
        : <span>点一个点或一条线，看它的明细</span>}
    </p>}
    <div className="graph-split">
      <div className="graph-box">
        <RelationGraph
          data={model.data}
          pick={activePick}
          asTable={asTable}
          onPick={next => onSelectPick(next ? (next.kind === 'node' ? next.node.id : next.edge.id) : null)}
        />
      </div>
      <aside ref={sideRef} className="graph-side" data-open={activePick ? '' : undefined} aria-live="polite">
        <GraphSide page={page} model={model} pick={activePick} onPick={onSelectPick} />
      </aside>
    </div>
  </>;
  return <Tile title="谁和谁配合" note={note} side={side} sectionRef={sectionRef}>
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
    ? `平均 ${rounds.average} 轮${rounds.unrecordedDone ? `，另有 ${rounds.unrecordedDone} 张没记` : ''}`
    : rounds.unrecordedDone > 0 ? '没记' : undefined;
  const side = rounds.recordedCount > 0 ? <ViewToggle table={asTable} onToggle={onToggleTable} /> : undefined;
  return <Tile cols={5} title="写代码和审查来回几轮" note={note} side={side}>
    {rounds.recordedCount > 0
      ? (asTable
        ? <DataTable data={seriesTable(rounds.buckets, [{ name: '票', color: 'c1', values: rounds.buckets.map(item => item.tickets.length) }])} />
        : <ColumnsChart
          rows={rounds.buckets}
          series={[{ name: '票', color: 'c1', values: rounds.buckets.map(item => item.tickets.length) }]}
          label="来回几轮"
          height={page.phone ? 210 : 278}
          showValues
          onSelect={(row, index) => page.onOpenDrawer({ kind: 'list', title: row.title ?? row.label, tickets: rounds.buckets[index]!.tickets })}
        />)
      : <p className="blank">{rounds.unrecordedDone > 0 ? '这段时间做完的票没有记到轮数。' : '这段时间还没有做完的票。'}</p>}
  </Tile>;
}

function BackTicketsCard({ page, entries, missed }: {
  page: DashboardPageProps;
  entries: readonly DrawerTicketEntry[];
  missed: readonly HubTicketsSlice[];
}) {
  const items: DoingItem[] = entries.map(entry => {
    const { hub, ticket, work } = entry;
    return {
      key: `${hub}/${ticket.id}`,
      title: ticket.title,
      meta: [projectDisplay(projectKey(hub, ticket.project), page.hubs), ticketOwnerName(entry)].filter(Boolean).join(' · '),
      steps: work?.steps,
      stepText: `来回 ${work!.rounds} 轮 · ${ticket.at === 'done' ? '已合入' : '还在做'}`,
      agents: uniqueAgents(work),
      emptyAgents: ticket.started === undefined ? '还没有' : '没记',
      spanText: ticketSpanText(ticket, page.now),
      onOpen: () => page.onOpenDrawer({ kind: 'ticket', hub, id: ticket.id, fallback: entry, story: 'order' }),
    };
  });
  const missedItems = missed.map(slice => {
    const isOld = slice.value?.issue?.reason === 'old';
    return { profile: slice.profile, name: slice.name, reason: isOld ? '还没升级' : '没读到', refresh: isOld ? undefined : slice.refresh };
  });
  return <Tile cols={7} title="来回最多的票" note="点一张看先后" rows>
    {items.length > 0 ? <DoingList items={items} className="links-doing" /> : missed.length === 0 && <p className="blank">没有来回超过一轮的票。</p>}
    <MissedRows items={missedItems} />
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
  return <Tile cols={7} title={`${everyWord(page.filter.range)}派活和写信`} note={note} side={side}>
    {!traffic.hasData
      ? <p className="blank">这段时间没有派活，也没有写信。</p>
      : asTable
        ? <DataTable data={seriesTable(traffic.buckets, traffic.series)} />
        : <LinesChart
          rows={traffic.buckets}
          series={traffic.series}
          label="派活和写信"
          height={220}
          keptSince={model.teamMode ? model.teamSince : undefined}
          onSelect={model.teamMode ? undefined : (row, index) => page.onOpenDrawer({
            kind: 'list',
            title: row.title ?? row.label,
            runs: traffic.startGroups[index]!.map(start => toDrawerRun(start, model.nodeMap)),
            letters: traffic.letterGroups[index]!,
            nodes: model.data.nodes,
          })}
        />}
  </Tile>;
}

function useLinksModel(page: DashboardPageProps) {
  const { filter, now, reads } = page;
  const teamMode = filter.scope === 'team';
  const mine = useMemo(() => buildMineLinks(reads.links.value, filter.project), [reads.links.value, filter.project]);
  const team = useMemo(() => buildTeamLinks(reads.team.value, filter.hub, filter.project), [reads.team.value, filter.hub, filter.project]);
  const graphData = teamMode ? team.data : mine.data;
  const layout = useMemo(() => layoutGraph(graphData), [graphData]);
  const nodeMap = useMemo(() => new Map(graphData.nodes.map(node => [node.id, node])), [graphData.nodes]);
  const nodeById = useMemo(() => new Map(layout.nodes.map(node => [node.id, node])), [layout.nodes]);
  const nameOf = useMemo(() => new Map(layout.nodes.map(node => [node.id, node.name])), [layout.nodes]);
  const pairs = useMemo(() => topPairs(layout, nodeById), [layout, nodeById]);
  const rounds = useMemo(() => buildRoundStats(reads.tickets, reads.work.value?.work ?? [], filter), [reads.tickets, reads.work.value?.work, filter]);
  const traffic = useMemo(() => buildTraffic(filter.range, now, teamMode, mine, team), [filter.range, now, teamMode, mine, team]);

  const model: GraphModel = { data: graphData, layout, nodeMap, nodeById, nameOf, teamMode, peopleById: team.peopleById, teamSince: team.since };
  const graphNote = teamMode
    ? [
      team.since !== undefined ? `从 ${dayText(team.since)}起` : '',
      `派活 ${team.since !== undefined ? `${team.startCount} 次` : '没记'}，写信 ${team.letterCount} 封`,
      filter.project ? '写信不分项目' : '',
      unprojectedText(team.unscopedStarts),
    ].filter(Boolean).join(' · ')
    : [`派活 ${mine.starts.length} 次，写信 ${mine.letters.length} 封`, unprojectedText(mine.unscopedStarts)].filter(Boolean).join(' · ');
  const trafficNote = teamMode
    ? [team.since !== undefined ? `派活从 ${dayText(team.since)}起记` : '派活没记', filter.project ? '写信不分项目' : ''].filter(Boolean).join('，')
    : undefined;

  return { model, pairs, rounds, traffic, graphNote, trafficNote };
}

export function Links(page: DashboardPageProps) {
  const { filter, now, hubs, reads, focus, onClearFocus, onWrite } = page;
  const [pick, setPick] = useState<string | null>(null);
  const [tables, setTables] = useState<Record<string, boolean>>({});
  const [agentsView, setAgentsView] = useState<AgentsView>({ all: false, grouping: 'machine', paging: { of: '', page: 0 } });
  const graphRef = useRef<HTMLElement>(null);
  const sideRef = useRef<HTMLElement>(null);
  const filterKey = `${filter.scope}|${filter.hub ?? ''}|${filter.project}|${filter.range}`;
  const lastFilter = useRef(filterKey);
  const lastFocus = useRef<string | undefined>(undefined);

  useEffect(() => {
    const effect = resolveFocusEffect(focus, lastFocus.current, filterKey, lastFilter.current);
    lastFocus.current = focus;
    lastFilter.current = filterKey;
    if (effect === 'apply' && focus) {
      setPick(focus);
      graphRef.current?.scrollIntoView({ block: 'nearest' });
    } else if (effect === 'clear') {
      onClearFocus();
    }
  }, [focus, filterKey, onClearFocus]);

  const selectPick = (next: string | null) => {
    setPick(next);
    if (focus && next !== focus) onClearFocus();
  };
  const toggleTable = (id: string) => setTables(current => ({ ...current, [id]: !current[id] }));

  const { model, pairs, rounds, traffic, graphNote, trafficNote } = useLinksModel(page);
  const activePick = pick && (model.nodeById.has(pick) || model.layout.edges.some(edge => edge.id === pick)) ? pick : null;
  const missedHubs = reads.tickets.filter(slice => Boolean(slice.error || slice.value?.issue));
  const parsed = parseProjectFilter(filter.project);
  const projectName = parsed.kind === 'project' ? parsed.project : '';
  const teamHub = hubs.find(item => item.profile === filter.hub);
  const teamIssue = reads.team.value?.issue;
  const teamReading = Boolean(reads.team.reading && !reads.team.value);
  const teamBlocked = model.teamMode && (!filter.hub || teamReading || Boolean(teamIssue) || (Boolean(reads.team.error) && !reads.team.value));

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
        <GraphCard
          page={page}
          model={model}
          note={graphNote}
          activePick={activePick}
          asTable={Boolean(tables.graph)}
          sectionRef={graphRef}
          sideRef={sideRef}
          onToggleTable={() => toggleTable('graph')}
          onSelectPick={selectPick}
        />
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
        <Tile cols={5} title="配合最多的">
          {pairs.length > 0
            ? <RankBars wide rows={pairs.map(edge => ({
              key: edge.id,
              name: edgeText(edge, model.nameOf),
              value: edge.count,
              onClick: () => selectPick(edge.id),
            }))} />
            : <p className="blank">这段时间没有派过活。</p>}
        </Tile>
      </>}
    {model.teamMode && filter.hub && <Tile title="队友公开的会话">
      <AgentsPage profile={filter.hub} project={projectName} now={now} view={agentsView} onView={setAgentsView} onWrite={onWrite} />
    </Tile>}
  </>;
}
