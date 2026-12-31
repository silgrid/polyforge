import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { Harness, LinkNode, RunState, TeamReply } from '@polyforge/contract';
import { dateMinute, dayText, formatDuration, relativeTime } from '@polyforge/ui/kit/browser';
import { Button, CloseIcon, Loading, ReadError } from '@polyforge/ui/kit/components';
import { AgentsPage, type AgentsView } from '../AgentsPage.tsx';
import type { DashboardPageProps, DrawerTicketEntry, HubOption, HubTicketsSlice } from '../board.ts';
import { parseProjectFilter, projectDisplay, projectKey } from '../board.ts';
import { ChartLegend, ColumnsChart, DataTable, LinesChart, RankBars, seriesTable } from '../charts/index.ts';
import { layoutGraph, RelationGraph } from '../graph/index.ts';
import type { GraphLayout, LayoutEdge, LayoutNode } from '../graph/index.ts';
import {
  buildMineLinks,
  buildRoundStats,
  buildTeamLinks,
  buildTraffic,
  groupTeamEdgeBuckets,
  nodeConnections,
  resolveFocusEffect,
  toDrawerRun,
  topPairs,
} from './links-data.ts';
import './links.css';

const SIDE_LIMIT = 40;
const TABLE_PATH = 'M2.5 3h11v10h-11zM2.5 6.3h11M2.5 9.6h11M6.4 6.3V13';
const CHART_PATH = 'M2.5 2.8v10.4h11M5.4 10.8V7.6m3 3.2V5m3 5.8V6.4';

type GraphModel = {
  layout: GraphLayout;
  nodeMap: Map<string, LinkNode>;
  nodeById: Map<string, LayoutNode>;
  nameOf: Map<string, string>;
  teamMode: boolean;
  peopleById: Map<string, TeamReply['people'][number]>;
  teamSince?: number;
};

function TableToggle({ active, onToggle }: { active: boolean; onToggle: () => void }) {
  const label = active ? '看图' : '看表格';
  return <button type="button" className="card-tool" aria-pressed={active} title={label} aria-label={label} onClick={onToggle}>
    <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={active ? CHART_PATH : TABLE_PATH} />
    </svg>
  </button>;
}

function edgeText(edge: LayoutEdge, nameOf: Map<string, string>): string {
  const from = nameOf.get(edge.from) ?? edge.from;
  const to = nameOf.get(edge.to) ?? edge.to;
  return edge.kind === 'letter' ? `${from} ↔ ${to}` : `${from} → ${to}`;
}

function edgeUnit(edge: LayoutEdge): string {
  return edge.kind === 'letter' ? `${edge.count} 封` : `${edge.count} 次`;
}

function nodeAbout(node: LayoutNode, teamMode: boolean, person?: TeamReply['people'][number]): string {
  if (node.kind === 'person') {
    if (!teamMode) return '你';
    return person?.since !== undefined ? `从 ${dayText(person.since)}起` : '没记';
  }
  if (node.kind === 'timer') return '到点自己开工';
  if (node.kind === 'agent') return '智能体';
  return '主会话';
}

function EdgeDetail({
  edge,
  model,
  hubs,
  now,
  onOpenSession,
  renderSessionMark,
}: {
  edge: LayoutEdge;
  model: GraphModel;
  hubs: readonly HubOption[];
  now: number;
  onOpenSession: (sessionId: string) => void;
  renderSessionMark: (harness: Harness, state?: RunState) => ReactNode;
}) {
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

function GraphSide({
  model,
  pick,
  hubs,
  now,
  onPick,
  onOpenSession,
  renderSessionMark,
}: {
  model: GraphModel;
  pick: string | null;
  hubs: readonly HubOption[];
  now: number;
  onPick: (id: string | null) => void;
  onOpenSession: (sessionId: string) => void;
  renderSessionMark: (harness: Harness, state?: RunState) => ReactNode;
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
  if (edge) {
    return <>
      <h3><span>{edgeText(edge, nameOf)}</span>{close}</h3>
      <EdgeDetail edge={edge} model={model} hubs={hubs} now={now} onOpenSession={onOpenSession} renderSessionMark={renderSessionMark} />
    </>;
  }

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
      <RankBars rows={conn.startEdges.slice(0, 7).map(item => ({
        key: item.id,
        name: nameOf.get(node.kind === 'agent' ? item.from : item.to) ?? (node.kind === 'agent' ? item.from : item.to),
        value: item.count,
        onClick: () => onPick(item.id),
      }))} />
    </>}
    {conn.letterEdges.length > 0 && <>
      <h4>和谁写信</h4>
      <RankBars rows={conn.letterEdges.slice(0, 7).map(item => ({
        key: item.id,
        name: nameOf.get(item.from === node.id ? item.to : item.from) ?? (item.from === node.id ? item.to : item.from),
        value: item.count,
        onClick: () => onPick(item.id),
      }))} />
    </>}
  </>;
}

function BackTicketRows({
  entries,
  hubs,
  now,
  missed,
  onOpenTicket,
}: {
  entries: readonly DrawerTicketEntry[];
  hubs: readonly HubOption[];
  now: number;
  missed: readonly HubTicketsSlice[];
  onOpenTicket: (entry: DrawerTicketEntry) => void;
}) {
  return <>
    {entries.length > 0
      ? <ul className="links-doing">
        {entries.map(entry => {
          const { hub, ticket, work, people } = entry;
          const who = work?.main?.title ?? (ticket.owner ? people?.[ticket.owner] ?? ticket.owner : '');
          const seen = new Map<string, boolean>();
          for (const session of work?.sessions ?? []) {
            seen.set(session.name, Boolean(seen.get(session.name) || session.live));
          }
          const span = ticket.started === undefined ? '没开工' : formatDuration((ticket.closed ?? now) - ticket.started, true);
          return <li key={`${hub}/${ticket.id}`}>
            <button type="button" onClick={() => onOpenTicket(entry)}>
              <span className="links-doing-name">
                <strong>{ticket.title}</strong>
                <small>{[projectDisplay(projectKey(hub, ticket.project), hubs), who].filter(Boolean).join(' · ')}</small>
              </span>
              <span className="links-doing-step">
                {work?.steps && work.steps.length > 0 && <span className="links-track" aria-hidden="true">
                  {work.steps.map(step => <i key={step.name} data-s={step.state === 'failed' ? 'bad' : step.state} />)}
                </span>}
                <small>来回 {work!.rounds} 轮 · {ticket.at === 'done' ? '已合入' : '还在做'}</small>
              </span>
              <span className="links-faces">
                {seen.size > 0
                  ? [...seen.entries()].map(([name, live]) => <span key={name} className="links-face" data-live={live || undefined} title={live ? `${name}，正在跑` : name}>
                    {Array.from(name)[0] ?? '?'}
                  </span>)
                  : <small>{ticket.started === undefined ? '还没有' : '没记'}</small>}
              </span>
              <span className="links-doing-time">{span}</span>
            </button>
          </li>;
        })}
      </ul>
      : missed.length === 0 && <p className="blank">没有来回超过一轮的票。</p>}
    {missed.map(slice => <p key={slice.profile} className="links-missed">
      <span><strong>{slice.name}</strong>{slice.value?.issue?.reason === 'old' ? '还没升级' : '没读到'}</span>
      {slice.value?.issue?.reason !== 'old' && <Button size="small" onClick={slice.refresh}>再试一次</Button>}
    </p>)}
  </>;
}

function TeamBlockedCard({
  hubName,
  hasHub,
  reading,
  oldHub,
  onRetry,
}: {
  hubName: string;
  hasHub: boolean;
  reading: boolean;
  oldHub: boolean;
  onRetry: () => void;
}) {
  const dead = hasHub && !reading && !oldHub;
  return <section className={`tile${dead ? ' links-dead' : ''}`} style={{ '--cols': 12 } as CSSProperties} aria-label="谁和谁配合">
    {!hasHub && <><header><h2>谁和谁配合</h2></header><div className="tile-body"><p className="blank">没有团队 AIHub。</p></div></>}
    {hasHub && reading && <><header><h2>谁和谁配合</h2></header><div className="tile-body"><Loading what="全队协作数据" /></div></>}
    {hasHub && !reading && oldHub && <><header><h2>谁和谁配合</h2></header><div className="tile-body"><p className="blank">{hubName} 还没升级，看不到全队的协作统计。请管理员升级这个 AIHub。</p></div></>}
    {dead && <><h2>{hubName} 没读到</h2><p>连不上这个 AIHub。上面可以换一个看，别的照常。</p><Button size="small" onClick={onRetry}>再试一次</Button></>}
  </section>;
}

export function Links({
  filter, now, phone, hubs, reads, focus, onClearFocus, onOpenDrawer, onOpenSession, onWrite, renderSessionMark,
}: DashboardPageProps) {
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

  const teamMode = filter.scope === 'team';
  const parsed = parseProjectFilter(filter.project);
  const projectName = parsed.kind === 'project' ? parsed.project : '';
  const teamHub = hubs.find(item => item.profile === filter.hub);
  const mine = useMemo(() => buildMineLinks(reads.links.value, filter.project), [reads.links.value, filter.project]);
  const team = useMemo(() => buildTeamLinks(reads.team.value, filter.hub, filter.project), [reads.team.value, filter.hub, filter.project]);
  const graphData = teamMode ? team.data : mine.data;
  const layout = useMemo(() => layoutGraph(graphData), [graphData]);
  const nodeMap = useMemo(() => new Map(graphData.nodes.map(node => [node.id, node])), [graphData.nodes]);
  const nodeById = useMemo(() => new Map(layout.nodes.map(node => [node.id, node])), [layout.nodes]);
  const nameOf = useMemo(() => new Map(layout.nodes.map(node => [node.id, node.name])), [layout.nodes]);
  const model: GraphModel = { layout, nodeMap, nodeById, nameOf, teamMode, peopleById: team.peopleById, teamSince: team.since };
  const activePick = pick && (nodeById.has(pick) || layout.edges.some(edge => edge.id === pick)) ? pick : null;
  const pairs = useMemo(() => topPairs(layout, nodeById), [layout, nodeById]);
  const rounds = useMemo(() => buildRoundStats(reads.tickets, reads.work.value?.work ?? [], filter), [reads.tickets, reads.work.value?.work, filter]);
  const traffic = useMemo(() => buildTraffic(filter.range, now, teamMode, mine, team), [filter.range, now, teamMode, mine, team]);
  const missedHubs = reads.tickets.filter(slice => Boolean(slice.error || slice.value?.issue));

  const toggleTable = (id: string) => setTables(current => ({ ...current, [id]: !current[id] }));
  const pickedEdge = activePick ? layout.edges.find(edge => edge.id === activePick) : undefined;
  const pickedNode = activePick ? nodeById.get(activePick) : undefined;
  const everyWord = filter.range === 'today' ? '每小时' : '每天';
  const teamIssue = reads.team.value?.issue;
  const teamReading = Boolean(reads.team.reading && !reads.team.value);
  const teamBlocked = teamMode && (!filter.hub || teamReading || Boolean(teamIssue) || (Boolean(reads.team.error) && !reads.team.value));

  const graphNote = teamMode
    ? [
      team.since !== undefined ? `从 ${dayText(team.since)}起` : '',
      `派活 ${team.since !== undefined ? `${team.startCount} 次` : '没记'}，写信 ${team.letterCount} 封`,
      filter.project ? '写信不分项目' : '',
      team.unscopedStarts > 0 ? `另有 ${team.unscopedStarts} 次没有项目` : '',
    ].filter(Boolean).join(' · ')
    : [
      `派活 ${mine.starts.length} 次，写信 ${mine.letters.length} 封`,
      mine.unscopedStarts > 0 ? `另有 ${mine.unscopedStarts} 次没有项目` : '',
    ].filter(Boolean).join(' · ');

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
        <section ref={graphRef} className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="谁和谁配合">
          <header>
            <h2>谁和谁配合</h2>
            <small>{graphNote}</small>
            <span className="tile-side">
              <ChartLegend items={[{ label: '派活', color: 'c1', kind: 'line' }, { label: '写信', color: 'c2', kind: 'dots' }]} />
              <span className="dash-legend"><span>线越粗次数越多</span></span>
              {layout.edges.length > 0 && <TableToggle active={Boolean(tables.graph)} onToggle={() => toggleTable('graph')} />}
            </span>
          </header>
          <div className="tile-body">
            {!teamMode && reads.links.reading && !reads.links.value
              ? <Loading what="协作关系" />
              : !teamMode && reads.links.error && !reads.links.value
                ? <ReadError error={reads.links.error} retry={reads.links.refresh} what="无法读取协作数据" />
                : <>
                  {phone && <p className="pick-bar" data-on={activePick ? '' : undefined}>
                    {activePick
                      ? <>
                        <strong>{pickedEdge ? edgeText(pickedEdge, nameOf) : pickedNode?.name}</strong>
                        <span>{pickedEdge ? edgeUnit(pickedEdge) : `${pickedNode?.count ?? 0} 次`}</span>
                        <button type="button" className="go" onClick={() => sideRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })}>明细</button>
                        <button type="button" className="card-tool" aria-label="取消选中" onClick={() => selectPick(null)}><CloseIcon /></button>
                      </>
                      : <span>点一个点或一条线，看它的明细</span>}
                  </p>}
                  <div className="graph-split">
                    <div className="graph-box">
                      <RelationGraph
                        data={graphData}
                        pick={activePick}
                        asTable={Boolean(tables.graph)}
                        onPick={next => selectPick(next ? (next.kind === 'node' ? next.node.id : next.edge.id) : null)}
                      />
                    </div>
                    <aside ref={sideRef} className="graph-side" data-open={activePick ? '' : undefined} aria-live="polite">
                      <GraphSide model={model} pick={activePick} hubs={hubs} now={now} onPick={selectPick} onOpenSession={onOpenSession} renderSessionMark={renderSessionMark} />
                    </aside>
                  </div>
                </>}
          </div>
        </section>

        {!teamMode && <>
          <section className="tile" style={{ '--cols': 5 } as CSSProperties} aria-label="写代码和审查来回几轮">
            <header>
              <h2>写代码和审查来回几轮</h2>
              {(rounds.recordedCount > 0 || rounds.unrecordedDone > 0) && <small>
                {rounds.recordedCount > 0
                  ? `平均 ${rounds.average} 轮${rounds.unrecordedDone ? `，另有 ${rounds.unrecordedDone} 张没记` : ''}`
                  : '没记'}
              </small>}
              {rounds.recordedCount > 0 && <span className="tile-side">
                <TableToggle active={Boolean(tables.rounds)} onToggle={() => toggleTable('rounds')} />
              </span>}
            </header>
            <div className="tile-body">
              {rounds.recordedCount > 0
                ? (tables.rounds
                  ? <DataTable data={seriesTable(rounds.buckets, [{ name: '票', color: 'c1', values: rounds.buckets.map(item => item.tickets.length) }])} />
                  : <ColumnsChart
                    rows={rounds.buckets}
                    series={[{ name: '票', color: 'c1', values: rounds.buckets.map(item => item.tickets.length) }]}
                    label="来回几轮"
                    height={phone ? 210 : 278}
                    showValues
                    onSelect={(row, index) => onOpenDrawer({ kind: 'list', title: row.title ?? row.label, tickets: rounds.buckets[index]!.tickets })}
                  />)
                : <p className="blank">{rounds.unrecordedDone > 0 ? '这段时间做完的票没有记到轮数。' : '这段时间还没有做完的票。'}</p>}
            </div>
          </section>

          <section className="tile" style={{ '--cols': 7 } as CSSProperties} data-kind="rows" aria-label="来回最多的票">
            <header><h2>来回最多的票</h2><small>点一张看先后</small></header>
            <div className="tile-body">
              <BackTicketRows
                entries={rounds.topBack}
                hubs={hubs}
                now={now}
                missed={missedHubs}
                onOpenTicket={entry => onOpenDrawer({ kind: 'ticket', hub: entry.hub, id: entry.ticket.id, fallback: entry, story: 'order' })}
              />
            </div>
          </section>
        </>}

        <section className="tile" style={{ '--cols': 7 } as CSSProperties} aria-label={`${everyWord}派活和写信`}>
          <header>
            <h2>{everyWord}派活和写信</h2>
            {teamMode && <small>{[team.since !== undefined ? `派活从 ${dayText(team.since)}起记` : '派活没记', filter.project ? '写信不分项目' : ''].filter(Boolean).join('，')}</small>}
            {traffic.hasData && <span className="tile-side">
              <TableToggle active={Boolean(tables.traffic)} onToggle={() => toggleTable('traffic')} />
            </span>}
          </header>
          <div className="tile-body">
            {!traffic.hasData
              ? <p className="blank">这段时间没有派活，也没有写信。</p>
              : tables.traffic
                ? <DataTable data={seriesTable(traffic.buckets, traffic.series)} />
                : <LinesChart
                  rows={traffic.buckets}
                  series={traffic.series}
                  label="派活和写信"
                  height={220}
                  keptSince={teamMode ? team.since : undefined}
                  onSelect={teamMode ? undefined : (row, index) => onOpenDrawer({
                    kind: 'list',
                    title: row.title ?? row.label,
                    runs: traffic.startGroups[index]!.map(start => toDrawerRun(start, nodeMap)),
                    letters: traffic.letterGroups[index]!,
                    nodes: graphData.nodes,
                  })}
                />}
          </div>
        </section>

        <section className="tile" style={{ '--cols': 5 } as CSSProperties} aria-label="配合最多的">
          <header><h2>配合最多的</h2></header>
          <div className="tile-body">
            {pairs.length > 0
              ? <RankBars wide rows={pairs.map(edge => ({
                key: edge.id,
                name: edgeText(edge, nameOf),
                value: edge.count,
                onClick: () => selectPick(edge.id),
              }))} />
              : <p className="blank">这段时间没有派过活。</p>}
          </div>
        </section>
      </>}

    {teamMode && filter.hub && <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="队友公开的会话">
      <header><h2>队友公开的会话</h2></header>
      <div className="tile-body">
        <AgentsPage
          profile={filter.hub}
          project={projectName}
          now={now}
          view={agentsView}
          onView={setAgentsView}
          onWrite={onWrite}
        />
      </div>
    </section>}
  </>;
}
