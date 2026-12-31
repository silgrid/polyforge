import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import type { AgentRun, FailReason, Harness, RunState } from '@polyforge/contract';
import { clockText, dayText, formatDuration, harnessName, relativeTime, zonedDayMinute } from '@polyforge/ui/kit/browser';
import { Loading, Pager, ReadError } from '@polyforge/ui/kit/components';
import type { DashboardPageProps, DashboardRange, HubOption, ReadSlice } from '../board.ts';
import { failReasonLabels, projectDisplay } from '../board.ts';
import { ChartLegend, harnessTone, MixBars, RankBars, TimelineChart } from '../charts/index.ts';
import type { LegendItem } from '../charts/index.ts';
import {
  agentLabel,
  buildTimelineData,
  filterAgentRuns,
  harnessOrder,
  isLiveRun,
  runStatusText,
  starterLabel,
  summarizeAgents,
  summarizeFailures,
  type RunStateFilter,
} from './agents-data.ts';
import './agents.css';

const PER_PAGE = 10;
const HOUR_MS = 3_600_000;

function rangeWord(range: DashboardRange): string {
  return range === 'today' ? '今天' : range === '30d' ? '这 30 天' : '这 7 天';
}

function whenText(at: number, now: number): string {
  return Math.abs(now - at) < HOUR_MS ? relativeTime(at, now, 'page') : zonedDayMinute(at, undefined, now);
}

function AgentFace({ name, live = false }: { name: string; live?: boolean }) {
  return <span className="dash-agents-face" data-face={[...name][0] ?? '?'} data-live={live || undefined} aria-hidden="true" />;
}

function SliceBody<T>({ slice, what, empty, emptyText, pad, children }: {
  slice: ReadSlice<T>;
  what: string;
  empty?: boolean;
  emptyText?: string;
  pad?: boolean;
  children: ReactNode;
}) {
  const wrap = (node: ReactNode) => pad ? <div className="dash-agents-pad">{node}</div> : node;
  if (slice.error && !slice.value) return wrap(<ReadError error={slice.error} retry={slice.refresh} what={what} />);
  if (!slice.value && slice.reading) return wrap(<Loading what={what} />);
  if (empty) return <p className="blank">{emptyText}</p>;
  return children;
}

function Tile({ cols, title, note, side, className, sectionRef, children }: {
  cols: number;
  title: string;
  note?: ReactNode;
  side?: ReactNode;
  className?: string;
  sectionRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  return <section ref={sectionRef} className={className ? `tile ${className}` : 'tile'}
    style={{ '--cols': cols } as CSSProperties} aria-label={title}>
    <header>
      <h2>{title}</h2>
      {note}
      {side && <span className="tile-side">{side}</span>}
    </header>
    <div className="tile-body">{children}</div>
  </section>;
}

function RunRow({ run, now, hubs, renderSessionMark, onOpenSession }: {
  run: AgentRun;
  now: number;
  hubs: readonly HubOption[];
  renderSessionMark: (harness: Harness, state?: RunState) => ReactNode;
  onOpenSession: (sessionId: string) => void;
}) {
  const label = agentLabel(run);
  const place = run.project ? projectDisplay(run.project, hubs) : '没有项目';
  const duration = run.worked !== undefined ? formatDuration(run.worked, true) : '没记';
  return <button type="button" className="dash-agents-row" disabled={run.gone} onClick={() => onOpenSession(run.session)}>
    <span className="dash-agents-session">
      {renderSessionMark(run.harness, run.state)}
      <span className="dash-agents-main"><strong>{run.title}</strong><small>{place}</small></span>
    </span>
    <span className="dash-agents-who"><AgentFace name={label} live={isLiveRun(run)} /><span>{label}</span></span>
    <span>{starterLabel(run.by)}</span>
    <span>{harnessName(run.harness)}</span>
    <span className="state" data-state={run.state ?? 'unkept'}><i />{runStatusText(run)}</span>
    <span className="dash-agents-dur">{duration}</span>
    <span>{whenText(run.at, now)}</span>
  </button>;
}

function SessionsCard({
  sectionRef, slice, filtered, singleAgentName, pickedAgent, runState, why, page, now, hubs,
  renderSessionMark, onOpenSession, onClearAgent, onPickAgent, onStateTab, onClearWhy, onTurnPage,
}: {
  sectionRef: RefObject<HTMLElement | null>;
  slice: ReadSlice<unknown>;
  filtered: ReturnType<typeof filterAgentRuns>;
  singleAgentName?: string;
  pickedAgent: string;
  runState: RunStateFilter;
  why: FailReason | '';
  page: number;
  now: number;
  hubs: readonly HubOption[];
  renderSessionMark: (harness: Harness, state?: RunState) => ReactNode;
  onOpenSession: (sessionId: string) => void;
  onClearAgent: () => void;
  onPickAgent: (id: string) => void;
  onStateTab: (next: RunStateFilter) => void;
  onClearWhy: () => void;
  onTurnPage: (page: number) => void;
}) {
  const safePage = Math.min(page, Math.max(0, Math.ceil(filtered.shown.length / PER_PAGE) - 1));
  const pageRows = filtered.shown.slice(safePage * PER_PAGE, (safePage + 1) * PER_PAGE);
  const pickedName = filtered.options.find(item => item.id === pickedAgent)?.name ?? pickedAgent;
  const tabs: [RunStateFilter, string][] = [
    ['', `全部 ${filtered.counts.all}`],
    ['live', `进行中 ${filtered.counts.live}`],
    ['timer', `任务派的 ${filtered.counts.timer}`],
    ['bad', `没做成 ${filtered.counts.bad}`],
  ];
  const note = singleAgentName !== undefined ? <>
    <span className="picked">只看：{singleAgentName}<button type="button" aria-label="清除智能体筛选" onClick={onClearAgent}>×</button></span>
    <small>全部时间 · 共 {filtered.counts.all} 次</small>
  </> : undefined;

  return <Tile cols={12} title="会话" note={note} className="dash-agents-rows" sectionRef={sectionRef}>
    <SliceBody slice={slice} what="智能体会话" pad>
      <div className="dash-agents-filters">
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
          <span className="picked">{pickedName}<button type="button" aria-label="清除智能体筛选" onClick={() => onPickAgent('')}>×</button></span>
        )}
        {why && (
          <span className="picked">{failReasonLabels[why]}<button type="button" aria-label="清除原因筛选" onClick={onClearWhy}>×</button></span>
        )}
      </div>
      {pageRows.length > 0 ? (
        <div className="dash-agents-table">
          <div className="dash-agents-head">
            <span>会话</span><span>智能体</span><span>谁派的</span><span>Harness</span><span>状态</span><span>用了多久</span><span>什么时候</span>
          </div>
          {pageRows.map(run => (
            <RunRow key={run.session} run={run} now={now} hubs={hubs} renderSessionMark={renderSessionMark} onOpenSession={onOpenSession} />
          ))}
        </div>
      ) : <p className="blank">没有符合的会话。</p>}
      {filtered.shown.length > PER_PAGE && (
        <Pager page={safePage} shown={pageRows.length} perPage={PER_PAGE} total={String(filtered.shown.length)}
          more={(safePage + 1) * PER_PAGE < filtered.shown.length} onTurn={onTurnPage} />
      )}
    </SliceBody>
  </Tile>;
}

export function Agents({
  filter, now, phone, hubs, reads, agent, onClearAgent, focus, onClearFocus,
  onOpenDrawer, onOpenSession, renderSessionMark,
}: DashboardPageProps) {
  const [pickedAgent, setPickedAgent] = useState('');
  const [runState, setRunState] = useState<RunStateFilter>(() => (focus === 'live' ? 'live' : ''));
  const [why, setWhy] = useState<FailReason | ''>('');
  const [runPage, setRunPage] = useState(0);
  const runsSectionRef = useRef<HTMLElement>(null);
  const prevAgent = useRef(agent);

  useEffect(() => {
    if (prevAgent.current === agent) return;
    prevAgent.current = agent;
    if (focus === 'live' && !agent) return;
    setRunState('');
    setWhy('');
    setRunPage(0);
    if (focus) onClearFocus();
  }, [agent, focus, onClearFocus]);
  useEffect(() => {
    setRunPage(0);
  }, [filter.range, filter.project]);
  useEffect(() => {
    if (focus !== 'live') return;
    if (agent) onClearAgent();
    setPickedAgent('');
    setRunState('live');
    setWhy('');
    setRunPage(0);
    runsSectionRef.current?.scrollIntoView({ block: 'start' });
  }, [focus, agent, onClearAgent]);

  const rawRuns = reads.runs.value?.runs ?? [];
  const runsSince = reads.runs.value?.since;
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
    pickedAgent,
    runState,
    why,
  }), [agent, agentRuns, rawRuns, turnsReply?.runs, filter.project, pickedAgent, runState, why]);

  const clearFocus = () => {
    if (focus) onClearFocus();
  };
  const jumpToRuns = () => runsSectionRef.current?.scrollIntoView({ block: 'nearest' });
  const pickAgent = (id: string, state: RunStateFilter = '') => {
    clearFocus();
    setPickedAgent(id);
    setRunState(state);
    setWhy('');
    setRunPage(0);
    jumpToRuns();
  };
  const pickReason = (reason: FailReason) => {
    clearFocus();
    const same = why === reason;
    setWhy(same ? '' : reason);
    setRunState(same ? '' : 'bad');
    setRunPage(0);
    if (!same) jumpToRuns();
  };

  const sessionsProps = {
    sectionRef: runsSectionRef,
    filtered,
    pickedAgent,
    runState,
    why,
    page: runPage,
    now,
    hubs,
    renderSessionMark,
    onOpenSession,
    onClearAgent,
    onPickAgent: (id: string) => {
      clearFocus();
      setPickedAgent(id);
      setRunPage(0);
    },
    onStateTab: (next: RunStateFilter) => {
      if (next !== 'live') clearFocus();
      setRunState(next);
      setWhy('');
      setRunPage(0);
    },
    onClearWhy: () => {
      clearFocus();
      setWhy('');
      setRunPage(0);
    },
    onTurnPage: setRunPage,
  };

  if (agent) {
    const resolvedName = agentRuns.find(run => run.agent?.name)?.agent?.name
      ?? rawRuns.find(run => run.agent?.id === agent)?.agent?.name ?? agent;
    return <SessionsCard {...sessionsProps} slice={reads.agentRuns} singleAgentName={resolvedName} />;
  }

  const timelineLegend: LegendItem[] = [
    { label: '做完', color: 'c1-soft' },
    { label: '在跑', color: 'c1' },
    { label: '等人回答', kind: 'hold' },
    ...(timeline.hasFailed ? [{ label: '没做成', color: 'bad' as const }] : []),
    ...(timeline.hasStopped ? [{ label: '被停下', color: 'c0' as const }] : []),
  ];
  const harnessLegend: LegendItem[] = harnessOrder.map(h => ({ label: harnessName(h), color: harnessTone(h) }));
  const lateNote = runsSince !== undefined && filter.from < runsSince ? `从 ${dayText(runsSince)} 起记` : '';
  const countNote = [
    `${rangeWord(filter.range)} ${summary.runs.length} 次`,
    summary.noProjectCount > 0 ? `另有 ${summary.noProjectCount} 次没有项目` : '',
    lateNote ? `用时${lateNote}` : '',
  ].filter(Boolean).join('，');
  const failNote = failures.total > 0 && failures.topReason
    ? [`出错 ${failures.total} 次，${failReasonLabels[failures.topReason]}最多`, lateNote].filter(Boolean).join('，')
    : lateNote;

  const rankRows = summary.groups.map(group => ({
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
    onClick: () => pickAgent(group.id),
  }));
  const mixRows = summary.groups.map(group => ({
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
        onClick: () => onOpenDrawer({ kind: 'list', title: `${group.name} · ${label}`, runs: part.runs }),
      };
    }),
  }));
  const reasonRows = failures.reasons.map(item => ({
    key: item.reason,
    name: failReasonLabels[item.reason],
    value: item.count,
    color: 'bad' as const,
    onClick: item.count > 0 ? () => pickReason(item.reason) : undefined,
  }));
  const worstRows = failures.worstAgents.map(item => ({
    key: item.id,
    name: item.name,
    value: item.count,
    color: 'bad' as const,
    extra: `${failReasonLabels[item.topReason]}最多`,
    onClick: () => pickAgent(item.id, 'bad'),
  }));

  return <>
    <Tile cols={12} title="今天" note={<small>跑了 {timeline.todayStarted} 次</small>} side={<ChartLegend items={timelineLegend} />}>
      <SliceBody slice={reads.turns} what="今天的时间轴" empty={timeline.groups.length === 0} emptyText="今天还没有智能体会话。">
        <TimelineChart
          groups={timeline.groups}
          from={timeline.from}
          now={now}
          phone={phone}
          onSelectItem={item => {
            const run = timeline.sessionByItemId.get(item.id);
            if (run && !run.gone) onOpenSession(run.session);
          }}
          onSelectGroup={group => pickAgent(group.id)}
          onSelectSlot={(at, active) => {
            const unique = new Map<string, AgentRun>();
            for (const item of active) {
              const run = timeline.sessionByItemId.get(item.id);
              if (run) unique.set(run.session, run);
            }
            onOpenDrawer({ kind: 'list', title: `${clockText(at)} 在跑的`, runs: [...unique.values()] });
          }}
        />
      </SliceBody>
    </Tile>

    <Tile cols={6} title="各智能体跑了几次" note={<small>{countNote}</small>}>
      <SliceBody slice={reads.runs} what="智能体统计" empty={rankRows.length === 0} emptyText="这段时间没有跑过。">
        <RankBars rows={rankRows} wide showExtra />
      </SliceBody>
    </Tile>

    <Tile cols={6} title="用哪个 Harness" side={<ChartLegend items={harnessLegend} />}>
      <SliceBody slice={reads.runs} what="Harness 分布" empty={mixRows.length === 0} emptyText="这段时间没有跑过。">
        <MixBars rows={mixRows} />
      </SliceBody>
    </Tile>

    <Tile cols={12} title="没做成的原因" note={failNote ? <small>{failNote}</small> : undefined}>
      <SliceBody slice={reads.runs} what="没做成的原因" empty={failures.total === 0} emptyText="这段时间都做成了。">
        <div className="dash-agents-why">
          <div><RankBars rows={reasonRows} /></div>
          <div><h3>哪个智能体最常没做成</h3><RankBars rows={worstRows} showExtra /></div>
        </div>
      </SliceBody>
    </Tile>

    <SessionsCard {...sessionsProps} slice={reads.runs} />
  </>;
}
