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
  agentLabel, buildTimelineData, filterAgentRuns, harnessOrder,
  summarizeAgents, summarizeFailures, type RunStateFilter,
} from './agents-data.ts';
import './agents.css';

const AGENT_COLUMNS = ['会话', '智能体', '谁派的', 'Harness', '状态', '用了多久', '什么时候'] as const;

type Summary = ReturnType<typeof summarizeAgents>;
type AgentFilters = ReturnType<typeof useAgentFilters>;
type FilterState = { pickedAgent: string; runState: RunStateFilter; why: FailReason | ''; listPage: number };

const EMPTY_FILTERS: FilterState = { pickedAgent: '', runState: '', why: '', listPage: 0 };

function whenText(at: number, now: number): string {
  return Math.abs(now - at) < HOUR_MS ? relativeTime(at, now, 'page') : zonedDayMinute(at, undefined, now);
}

function TimelineCard({ page, timeline, onPickAgent }: {
  page: DashboardPageProps;
  timeline: ReturnType<typeof buildTimelineData>;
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
    face: <AgentFace name={group.name} />,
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
  failures: ReturnType<typeof summarizeFailures>;
  lateNote?: string;
  onPickReason: (reason: FailReason) => void;
  onPickAgent: (id: string, state: RunStateFilter) => void;
}) {
  const note = failures.total > 0 && failures.topWhy
    ? [`出错 ${failures.total} 次，${failReasonLabels[failures.topWhy]}最多`, lateNote].filter(Boolean).join('，')
    : lateNote;
  return <Tile title="没做成的原因" note={note}>
    <SliceBody slice={page.reads.runs} what="没做成的原因" empty={failures.total === 0} emptyText="这段时间都做成了。">
      <FailuresSplit
        worstTitle="哪个智能体最常没做成"
        reasons={failures.reasons.map(item => ({
          key: item.why,
          name: failReasonLabels[item.why],
          value: item.count,
          color: 'bad',
          onClick: item.count > 0 ? () => onPickReason(item.why) : undefined,
        }))}
        worst={failures.worst.map(item => ({
          key: item.id,
          name: item.name,
          value: item.count,
          color: 'bad',
          extra: `${failReasonLabels[item.topWhy]}最多`,
          onClick: () => onPickAgent(item.id, 'bad'),
        }))}
      />
    </SliceBody>
  </Tile>;
}

function SessionRow({ page, run }: { page: DashboardPageProps; run: AgentRun }) {
  const label = agentLabel(run);
  const place = run.project ? projectDisplay(run.project, page.hubs) : '没有项目';
  const duration = run.worked !== undefined ? formatDuration(run.worked, true) : '没记';
  return <button type="button" className="gt-row dash-agents-row" disabled={run.gone} onClick={() => page.onOpenSession(run.session)}>
    <span className="dash-agents-session">
      {page.renderSessionMark(run.harness, run.state)}
      <span className="gt-main"><strong>{run.title}</strong><small>{place}</small></span>
    </span>
    <span className="dash-agents-who"><AgentFace name={label} /><span>{label}</span></span>
    <span>{starterLabel(run.by)}</span>
    <span>{harnessName(run.harness)}</span>
    <span className="state" data-state={run.state ?? 'unkept'}><i />{runStatusText(run)}</span>
    <span className="dash-agents-dur">{duration}</span>
    <span>{whenText(run.at, page.now)}</span>
  </button>;
}

function SessionsCard({ page, sectionRef, slice, filtered, singleAgentName, state }: {
  page: DashboardPageProps;
  sectionRef: RefObject<HTMLElement | null>;
  slice: ReadSlice<unknown>;
  filtered: ReturnType<typeof filterAgentRuns>;
  singleAgentName?: string;
  state: AgentFilters;
}) {
  const { pickedAgent, runState, why, listPage } = state.value;
  const paged = slicePage(filtered.shown, listPage);
  const pickedName = filtered.options.find(item => item.id === pickedAgent)?.name ?? pickedAgent;
  const tabs: [RunStateFilter, string][] = [
    ['', `全部 ${filtered.counts.all}`],
    ['live', `进行中 ${filtered.counts.live}`],
    ['timer', `任务派的 ${filtered.counts.timer}`],
    ['bad', `没做成 ${filtered.counts.bad}`],
  ];
  const singleMode = Boolean(page.agent);
  const note = singleMode && (singleAgentName || slice.value) ? <>
    {singleAgentName && <PickedChip text={`只看：${singleAgentName}`} label="清除智能体筛选" onClear={page.onClearAgent} />}
    {slice.value && <small>全部时间 · 共 {filtered.counts.all} 次</small>}
  </> : undefined;

  return <Tile title="会话" note={note} rows sectionRef={sectionRef}>
    <SliceBody slice={slice} what="智能体会话" pad>
      <div className="filters-in">
        <div className="pf-inline-segments" role="group" aria-label="按状态筛">
          {tabs.map(([id, text]) => (
            <button key={id || 'all'} type="button" aria-pressed={runState === id}
              onClick={() => state.update({ runState: id, why: '' }, { keepFocus: id === 'live' })}>{text}</button>
          ))}
        </div>
        {!singleMode && (
          <select className="list-filter-select" aria-label="按智能体筛" value={pickedAgent}
            onChange={event => state.update({ pickedAgent: event.target.value })}>
            <option value="">全部智能体</option>
            {filtered.options.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        )}
        {!singleMode && pickedAgent && (
          <PickedChip text={pickedName} label="清除智能体筛选" onClear={() => state.update({ pickedAgent: '' })} />
        )}
        {why && <PickedChip text={failReasonLabels[why]} label="清除原因筛选" onClear={() => state.update({ why: '' })} />}
      </div>
      {paged.rows.length > 0 ? (
        <GridTable cols="agents" columns={AGENT_COLUMNS}>
          {paged.rows.map(run => <SessionRow key={run.session} page={page} run={run} />)}
        </GridTable>
      ) : <p className="blank">没有符合的会话。</p>}
      <TablePager slice={paged} onTurn={state.setPage} />
    </SliceBody>
  </Tile>;
}

function useAgentFilters(
  page: DashboardPageProps,
  runsSectionRef: RefObject<HTMLElement | null>,
) {
  const { filter, agent, onClearAgent, focus, onClearFocus } = page;
  const [value, setValue] = useState<FilterState>(() => ({ ...EMPTY_FILTERS, runState: focus === 'live' ? 'live' : '' }));
  const prevAgent = useRef(agent);
  const prevFocus = useRef<string | undefined>(undefined);

  useEffect(() => {
    const agentChanged = prevAgent.current !== agent;
    const focusChanged = prevFocus.current !== focus;
    prevAgent.current = agent;
    prevFocus.current = focus;
    if (agentChanged && agent) {
      setValue(EMPTY_FILTERS);
      if (focus) onClearFocus();
      return;
    }
    if (focusChanged && focus === 'live') {
      if (agent) onClearAgent();
      setValue({ ...EMPTY_FILTERS, runState: 'live' });
      runsSectionRef.current?.scrollIntoView({ block: 'start' });
      return;
    }
    if (agentChanged && !agent && focus !== 'live') {
      setValue(EMPTY_FILTERS);
    }
  }, [agent, focus, onClearAgent, onClearFocus, runsSectionRef]);

  useEffect(() => {
    setValue(current => (current.listPage === 0 ? current : { ...current, listPage: 0 }));
  }, [filter.range, filter.project]);

  const update = (patch: Partial<FilterState>, options?: { keepFocus?: boolean; scroll?: boolean }) => {
    if (!options?.keepFocus && focus) onClearFocus();
    setValue(current => ({ ...current, ...patch, listPage: 0 }));
    if (options?.scroll) runsSectionRef.current?.scrollIntoView({ block: 'nearest' });
  };
  const pickAgent = (id: string, runState: RunStateFilter = '') => {
    update({ pickedAgent: id, runState, why: '' }, { scroll: true });
  };
  const pickReason = (reason: FailReason) => {
    const same = value.why === reason;
    update({ why: same ? '' : reason, runState: same ? '' : 'bad' }, { scroll: !same });
  };
  const setPage = (listPage: number) => setValue(current => ({ ...current, listPage }));

  return { value, update, pickAgent, pickReason, setPage };
}

export function Agents(page: DashboardPageProps) {
  const { filter, now, reads, agent, waitingSessions } = page;
  const runsSectionRef = useRef<HTMLElement>(null);
  const state = useAgentFilters(page, runsSectionRef);

  const rawRuns = reads.runs.value?.runs ?? [];
  const turnsReply = reads.turns.value;
  const agentRuns = reads.agentRuns.value?.runs ?? [];

  const summary = useMemo(() => summarizeAgents(rawRuns, filter.project), [rawRuns, filter.project]);
  const failures = useMemo(() => summarizeFailures(summary.runs), [summary.runs]);
  const timeline = useMemo(
    () => buildTimelineData(turnsReply, rawRuns, filter.project, now, waitingSessions),
    [turnsReply, rawRuns, filter.project, now, waitingSessions],
  );
  const filtered = useMemo(() => filterAgentRuns({
    runs: agent ? agentRuns : rawRuns,
    liveTurnsRuns: turnsReply?.runs ?? [],
    project: filter.project,
    agentOnly: Boolean(agent),
    pickedAgent: state.value.pickedAgent,
    runState: state.value.runState,
    why: state.value.why,
  }), [agent, agentRuns, rawRuns, turnsReply?.runs, filter.project, state.value.pickedAgent, state.value.runState, state.value.why]);

  const singleAgentName = agent
    ? (agentRuns.find(run => run.agent?.name)?.agent?.name ?? rawRuns.find(run => run.agent?.id === agent)?.agent?.name)
    : undefined;
  const sessionsCard = <SessionsCard
    page={page}
    sectionRef={runsSectionRef}
    slice={agent ? reads.agentRuns : reads.runs}
    filtered={filtered}
    singleAgentName={singleAgentName}
    state={state}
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
