import { useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { AgentRun, FailReason } from '@polyforge/contract';
import { clockText, formatDuration, harnessName, relativeTime, zonedDayMinute } from '@polyforge/ui/kit/browser';
import type { DashboardPageProps, ReadSlice } from '../board.ts';
import { failReasonLabels, projectDisplay, runStatusText } from '../board.ts';
import { ChartLegend, harnessTone, MixBars, RankBars, TimelineChart } from '../charts/index.ts';
import type { LegendItem } from '../charts/index.ts';
import {
  AgentFace, FailuresSplit, GridTable, PickedChip, SliceBody, slicePage, TablePager, Tile,
} from '../parts/index.ts';
import { HOUR_MS, rangeWord, sinceText, starterLabel, unprojectedText } from '../words.ts';
import {
  agentLabel, buildTimelineData, filterAgentRuns, harnessOrder, isLiveRun,
  summarizeAgents, summarizeFailures, type RunStateFilter,
} from './agents-data.ts';
import './agents.css';

const AGENT_COLUMNS = ['会话', '智能体', '谁派的', 'Harness', '状态', '用了多久', '什么时候'] as const;

type Summary = ReturnType<typeof summarizeAgents>;
type Failures = ReturnType<typeof summarizeFailures>;
type Timeline = ReturnType<typeof buildTimelineData>;
type FilteredRuns = ReturnType<typeof filterAgentRuns>;

function whenText(at: number, now: number): string {
  return Math.abs(now - at) < HOUR_MS ? relativeTime(at, now, 'page') : zonedDayMinute(at, undefined, now);
}

function TimelineCard({ page, timeline, onPickAgent }: {
  page: DashboardPageProps;
  timeline: Timeline;
  onPickAgent: (id: string) => void;
}) {
  const legend: LegendItem[] = [
    { label: '做完', color: 'c1-soft' },
    { label: '在跑', color: 'c1' },
    { label: '等人回答', kind: 'hold' },
    ...(timeline.hasFailed ? [{ label: '没做成', color: 'bad' as const }] : []),
    ...(timeline.hasStopped ? [{ label: '被停下', color: 'c0' as const }] : []),
  ];
  return <Tile title="今天" note={`跑了 ${timeline.todayStarted} 次`} side={<ChartLegend items={legend} />}>
    <SliceBody slice={page.reads.turns} what="今天的时间轴" empty={timeline.groups.length === 0} emptyText="今天还没有智能体会话。">
      <TimelineChart
        groups={timeline.groups}
        from={timeline.from}
        now={page.now}
        phone={page.phone}
        onSelectItem={item => {
          const run = timeline.sessionByItemId.get(item.id);
          if (run && !run.gone) page.onOpenSession(run.session);
        }}
        onSelectGroup={group => onPickAgent(group.id)}
        onSelectSlot={(at, active) => {
          const unique = new Map<string, AgentRun>();
          for (const item of active) {
            const run = timeline.sessionByItemId.get(item.id);
            if (run) unique.set(run.session, run);
          }
          page.onOpenDrawer({ kind: 'list', title: `${clockText(at)} 在跑的`, runs: [...unique.values()] });
        }}
      />
    </SliceBody>
  </Tile>;
}

function AgentRankCard({ page, summary, note, onPickAgent }: {
  page: DashboardPageProps;
  summary: Summary;
  note: string;
  onPickAgent: (id: string) => void;
}) {
  const rows = summary.groups.map(group => ({
    key: group.id,
    name: group.name,
    face: <AgentFace name={group.name} live={group.live > 0} />,
    value: group.runs.length,
    extra: group.medianWorked !== undefined ? `一次 ${formatDuration(group.medianWorked, true)}` : group.onlyLive ? '刚开始' : '没记',
    tip: {
      title: group.name,
      rows: [
        { tone: 'c1' as const, label: '跑了', value: `${group.runs.length} 次` },
        { tone: 'c1' as const, label: '正在跑', value: `${group.live} 个` },
      ],
    },
    onClick: () => onPickAgent(group.id),
  }));
  return <Tile cols={6} title="各智能体跑了几次" note={note}>
    <SliceBody slice={page.reads.runs} what="智能体统计" empty={rows.length === 0} emptyText="这段时间没有跑过。">
      <RankBars rows={rows} wide showExtra />
    </SliceBody>
  </Tile>;
}

function HarnessMixCard({ page, summary }: { page: DashboardPageProps; summary: Summary }) {
  const legend: LegendItem[] = harnessOrder.map(h => ({ label: harnessName(h), color: harnessTone(h) }));
  const rows = summary.groups.map(group => ({
    key: group.id,
    name: group.name,
    segments: group.harnesses.map(part => {
      const tone = harnessTone(part.harness);
      const label = harnessName(part.harness);
      const pct = Math.round((part.runs.length / group.runs.length) * 100);
      return {
        key: part.harness,
        label,
        value: part.runs.length,
        color: tone,
        tip: { title: group.name, rows: [{ tone, label, value: `${part.runs.length} 次 · ${pct}%` }] },
        onClick: () => page.onOpenDrawer({ kind: 'list', title: `${group.name} · ${label}`, runs: part.runs }),
      };
    }),
  }));
  return <Tile cols={6} title="用哪个 Harness" side={<ChartLegend items={legend} />}>
    <SliceBody slice={page.reads.runs} what="Harness 分布" empty={rows.length === 0} emptyText="这段时间没有跑过。">
      <MixBars rows={rows} />
    </SliceBody>
  </Tile>;
}

function AgentFailuresCard({ page, failures, lateNote, onPickReason, onPickAgent }: {
  page: DashboardPageProps;
  failures: Failures;
  lateNote?: string;
  onPickReason: (reason: FailReason) => void;
  onPickAgent: (id: string, state: RunStateFilter) => void;
}) {
  const note = failures.total > 0 && failures.topReason
    ? [`出错 ${failures.total} 次，${failReasonLabels[failures.topReason]}最多`, lateNote].filter(Boolean).join('，')
    : lateNote;
  return <Tile title="没做成的原因" note={note}>
    <SliceBody slice={page.reads.runs} what="没做成的原因" empty={failures.total === 0} emptyText="这段时间都做成了。">
      <FailuresSplit
        worstTitle="哪个智能体最常没做成"
        reasons={failures.reasons.map(item => ({
          key: item.reason,
          name: failReasonLabels[item.reason],
          value: item.count,
          color: 'bad',
          onClick: item.count > 0 ? () => onPickReason(item.reason) : undefined,
        }))}
        worst={failures.worstAgents.map(item => ({
          key: item.id,
          name: item.name,
          value: item.count,
          color: 'bad',
          extra: `${failReasonLabels[item.topReason]}最多`,
          onClick: () => onPickAgent(item.id, 'bad'),
        }))}
      />
    </SliceBody>
  </Tile>;
}

function SessionsCard({
  page, sectionRef, slice, filtered, singleAgentName, pickedAgent, runState, why, listPage,
  onPickAgent, onStateTab, onClearWhy, onTurnPage,
}: {
  page: DashboardPageProps;
  sectionRef: RefObject<HTMLElement | null>;
  slice: ReadSlice<unknown>;
  filtered: FilteredRuns;
  singleAgentName?: string;
  pickedAgent: string;
  runState: RunStateFilter;
  why: FailReason | '';
  listPage: number;
  onPickAgent: (id: string) => void;
  onStateTab: (next: RunStateFilter) => void;
  onClearWhy: () => void;
  onTurnPage: (next: number) => void;
}) {
  const paged = slicePage(filtered.shown, listPage);
  const pickedName = filtered.options.find(item => item.id === pickedAgent)?.name ?? pickedAgent;
  const tabs: [RunStateFilter, string][] = [
    ['', `全部 ${filtered.counts.all}`],
    ['live', `进行中 ${filtered.counts.live}`],
    ['timer', `任务派的 ${filtered.counts.timer}`],
    ['bad', `没做成 ${filtered.counts.bad}`],
  ];
  const note = singleAgentName !== undefined ? <>
    <PickedChip text={`只看：${singleAgentName}`} label="清除智能体筛选" onClear={page.onClearAgent} />
    <small>全部时间 · 共 {filtered.counts.all} 次</small>
  </> : undefined;

  return <Tile title="会话" note={note} rows sectionRef={sectionRef}>
    <SliceBody slice={slice} what="智能体会话" pad>
      <div className="filters-in">
        <div className="pf-inline-segments" role="group" aria-label="按状态筛">
          {tabs.map(([id, text]) => (
            <button key={id || 'all'} type="button" aria-pressed={runState === id} onClick={() => onStateTab(id)}>{text}</button>
          ))}
        </div>
        {singleAgentName === undefined && (
          <select className="list-filter-select" aria-label="按智能体筛" value={pickedAgent}
            onChange={event => onPickAgent(event.target.value)}>
            <option value="">全部智能体</option>
            {filtered.options.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        )}
        {singleAgentName === undefined && pickedAgent && (
          <PickedChip text={pickedName} label="清除智能体筛选" onClear={() => onPickAgent('')} />
        )}
        {why && <PickedChip text={failReasonLabels[why]} label="清除原因筛选" onClear={onClearWhy} />}
      </div>
      {paged.rows.length > 0 ? (
        <GridTable cols="agents" columns={AGENT_COLUMNS}>
          {paged.rows.map(run => {
            const label = agentLabel(run);
            const place = run.project ? projectDisplay(run.project, page.hubs) : '没有项目';
            const duration = run.worked !== undefined ? formatDuration(run.worked, true) : '没记';
            return <button key={run.session} type="button" className="gt-row dash-agents-row" disabled={run.gone} onClick={() => page.onOpenSession(run.session)}>
              <span className="dash-agents-session">
                {page.renderSessionMark(run.harness, run.state)}
                <span className="gt-main"><strong>{run.title}</strong><small>{place}</small></span>
              </span>
              <span className="dash-agents-who"><AgentFace name={label} live={isLiveRun(run)} /><span>{label}</span></span>
              <span>{starterLabel(run.by)}</span>
              <span>{harnessName(run.harness)}</span>
              <span className="state" data-state={run.state ?? 'unkept'}><i />{runStatusText(run)}</span>
              <span className="dash-agents-dur">{duration}</span>
              <span>{whenText(run.at, page.now)}</span>
            </button>;
          })}
        </GridTable>
      ) : <p className="blank">没有符合的会话。</p>}
      <TablePager slice={paged} onTurn={onTurnPage} />
    </SliceBody>
  </Tile>;
}

function useAgentFilters(
  page: DashboardPageProps,
  runsSectionRef: RefObject<HTMLElement | null>,
) {
  const { filter, agent, onClearAgent, focus, onClearFocus } = page;
  const [pickedAgent, setPickedAgent] = useState('');
  const [runState, setRunState] = useState<RunStateFilter>(() => (focus === 'live' ? 'live' : ''));
  const [why, setWhy] = useState<FailReason | ''>('');
  const [listPage, setListPage] = useState(0);
  const prevAgent = useRef(agent);

  useEffect(() => {
    if (prevAgent.current === agent) return;
    prevAgent.current = agent;
    if (focus === 'live' && !agent) return;
    setRunState('');
    setWhy('');
    setListPage(0);
    if (focus) onClearFocus();
  }, [agent, focus, onClearFocus]);

  useEffect(() => {
    setListPage(0);
  }, [filter.range, filter.project]);

  useEffect(() => {
    if (focus !== 'live') return;
    if (agent) onClearAgent();
    setPickedAgent('');
    setRunState('live');
    setWhy('');
    setListPage(0);
    runsSectionRef.current?.scrollIntoView({ block: 'start' });
  }, [focus, agent, onClearAgent, runsSectionRef]);

  const clearFocus = () => {
    if (focus) onClearFocus();
  };
  const pickAgent = (id: string, state: RunStateFilter = '') => {
    clearFocus();
    setPickedAgent(id);
    setRunState(state);
    setWhy('');
    setListPage(0);
    runsSectionRef.current?.scrollIntoView({ block: 'nearest' });
  };
  const pickReason = (reason: FailReason) => {
    clearFocus();
    const same = why === reason;
    setWhy(same ? '' : reason);
    setRunState(same ? '' : 'bad');
    setListPage(0);
    if (!same) runsSectionRef.current?.scrollIntoView({ block: 'nearest' });
  };
  const onPickAgent = (id: string) => {
    clearFocus();
    setPickedAgent(id);
    setListPage(0);
  };
  const onStateTab = (next: RunStateFilter) => {
    if (next !== 'live') clearFocus();
    setRunState(next);
    setWhy('');
    setListPage(0);
  };
  const onClearWhy = () => {
    clearFocus();
    setWhy('');
    setListPage(0);
  };

  return { pickedAgent, runState, why, listPage, setListPage, pickAgent, pickReason, onPickAgent, onStateTab, onClearWhy };
}

export function Agents(page: DashboardPageProps) {
  const { filter, now, reads, agent } = page;
  const runsSectionRef = useRef<HTMLElement>(null);
  const state = useAgentFilters(page, runsSectionRef);

  const rawRuns = reads.runs.value?.runs ?? [];
  const turnsReply = reads.turns.value;
  const agentRuns = reads.agentRuns.value?.runs ?? [];

  const summary = useMemo(() => summarizeAgents(rawRuns, filter.project), [rawRuns, filter.project]);
  const failures = useMemo(() => summarizeFailures(summary.runs), [summary.runs]);
  const timeline = useMemo(() => buildTimelineData(turnsReply, rawRuns, filter.project, now), [turnsReply, rawRuns, filter.project, now]);
  const filtered = useMemo(() => filterAgentRuns({
    runs: agent ? agentRuns : rawRuns,
    liveTurnsRuns: turnsReply?.runs ?? [],
    project: filter.project,
    agentOnly: Boolean(agent),
    pickedAgent: state.pickedAgent,
    runState: state.runState,
    why: state.why,
  }), [agent, agentRuns, rawRuns, turnsReply?.runs, filter.project, state.pickedAgent, state.runState, state.why]);

  const singleAgentName = agent
    ? (agentRuns.find(run => run.agent?.name)?.agent?.name ?? rawRuns.find(run => run.agent?.id === agent)?.agent?.name ?? agent)
    : undefined;
  const sessionsCard = <SessionsCard
    page={page}
    sectionRef={runsSectionRef}
    slice={agent ? reads.agentRuns : reads.runs}
    filtered={filtered}
    singleAgentName={singleAgentName}
    pickedAgent={state.pickedAgent}
    runState={state.runState}
    why={state.why}
    listPage={state.listPage}
    onPickAgent={state.onPickAgent}
    onStateTab={state.onStateTab}
    onClearWhy={state.onClearWhy}
    onTurnPage={state.setListPage}
  />;
  if (agent) return sessionsCard;

  const lateNote = sinceText(reads.runs.value?.since, filter.from);
  const countNote = [
    `${rangeWord(filter.range)} ${summary.runs.length} 次`,
    unprojectedText(summary.noProjectCount),
    lateNote ? `用时${lateNote}` : undefined,
  ].filter(Boolean).join('，');

  return <>
    <TimelineCard page={page} timeline={timeline} onPickAgent={state.pickAgent} />
    <AgentRankCard page={page} summary={summary} note={countNote} onPickAgent={state.pickAgent} />
    <HarnessMixCard page={page} summary={summary} />
    <AgentFailuresCard page={page} failures={failures} lateNote={lateNote} onPickReason={state.pickReason} onPickAgent={state.pickAgent} />
    {sessionsCard}
  </>;
}
