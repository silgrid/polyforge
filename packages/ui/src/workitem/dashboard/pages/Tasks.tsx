import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { AgentsReply, FailReason, RunState, TaskRun } from '@polyforge/contract';
import { formatDuration, usePolledRead, zonedDayMinute } from '@polyforge/ui/kit/browser';
import type { DashboardPageProps, HubOption } from '../board.ts';
import { failReasonLabels, projectDisplay, runStateLabels, runStatusText } from '../board.ts';
import { ChartLegend, ColumnsChart, DataTable, RankBars, RecentTicks, seriesTable } from '../charts/index.ts';
import type { ChartTone, RecentTick } from '../charts/index.ts';
import { FailuresSplit, GridTable, PickedChip, SliceBody, slicePage, StepTrack, TablePager, Tile, ViewToggle } from '../parts/index.ts';
import type { StepTrackItem } from '../parts/index.ts';
import { pollEveryMs } from '../reads.ts';
import { everyWord, sinceText, unprojectedText, whenText } from '../words.ts';
import { buildTasksModel, taskDurationMs } from './tasks-model.ts';
import type { TaskDefRow, TasksModel } from './tasks-model.ts';
import './tasks.css';

const RUNS_PER_PAGE = 8;
const DEF_COLUMNS = ['名称', '多久一次', '最近几次', '成了几次', '一次多久', '下次'] as const;
const RUN_COLUMNS = ['任务', '走到第几步', '结果', '用了多久', '什么时候'] as const;

type CardCtx = { page: DashboardPageProps; model: TasksModel };

function taskRunState(state: TaskRun['state']): RunState {
  return state === 'waiting' ? 'awaiting' : state;
}

function stateLabel(task: TaskRun): string {
  return runStatusText({ state: taskRunState(task.state), why: task.why });
}

function tickTone(state: TaskRun['state']): ChartTone {
  if (state === 'failed') return 'bad';
  if (state === 'waiting') return 'low';
  if (state === 'done') return 'good';
  return 'c0';
}

function nextLabel(row: TaskDefRow, now: number): string {
  if (row.kind !== 'timer') return '手动开始';
  if (row.paused) return '已暂停';
  if (!row.enabled) return '已停用';
  return row.next === undefined ? '—' : zonedDayMinute(row.next, row.zone, now);
}

function stepMeta(task: TaskRun): { steps: StepTrackItem[]; text: string } | undefined {
  const steps = task.steps;
  if (!steps?.length) return undefined;
  const items: StepTrackItem[] = steps.map(step => ({
    name: step.name,
    state: step.state === 'now' && task.state === 'waiting' ? 'wait' : step.state,
  }));
  if (task.state === 'done') return { steps: items, text: `全部 ${steps.length} 步` };
  const idx = steps.findIndex(step => step.state === 'now' || step.state === 'failed');
  const current = idx >= 0 ? idx : steps.length - 1;
  return { steps: items, text: `第 ${current + 1}/${steps.length} 步 · ${steps[current]!.name}` };
}

function activeStepName(task: TaskRun, hubs: readonly HubOption[]): string {
  if (task.state === 'waiting') return runStateLabels.awaiting;
  const current = task.steps?.find(step => step.state === 'now');
  if (current) return current.name;
  return task.project ? projectDisplay(task.project, hubs) : runStateLabels.running;
}

function TrendCard({ page, model, since }: CardCtx & { since?: number }) {
  const [showTable, setShowTable] = useState(false);
  const title = `${everyWord(page.filter.range)}运行次数`;
  const note = [
    sinceText(since, page.filter.from),
    `共 ${model.inRange.length} 次，已完成 ${model.goodCount} 次`,
    unprojectedText(model.unprojectedCount),
  ].filter(Boolean).join('，');
  const legend = model.series.map(item => ({ label: item.name, color: item.color }));
  const side = <>
    <ChartLegend items={legend} />
    <ViewToggle table={showTable} onToggle={() => setShowTable(value => !value)} />
  </>;
  return <Tile cols={8} title={title} note={note} side={side}>
    {showTable
      ? <DataTable data={seriesTable(model.buckets, model.series)} />
      : <ColumnsChart
        rows={model.buckets}
        series={model.series}
        label="任务运行次数"
        height={page.phone ? 210 : 286}
        keptSince={since}
        onSelect={(row, index) => page.onOpenDrawer({ kind: 'list', title: row.title ?? row.label, tasks: model.bucketRuns[index] ?? [] })}
      />}
  </Tile>;
}

function ComingCard({ page, model }: CardCtx) {
  const { now, hubs, onOpenSession } = page;
  return <Tile cols={4} title="运行中和接下来">
    {model.open.length + model.upcoming.length > 0
      ? <ol className="tasks-coming">
        {model.open.map(task => <li key={task.id} data-live={task.state}>
          <time>{task.state === 'waiting' ? '待答复' : '运行中'}</time>
          {task.session
            ? <button type="button" className="tasks-coming-item" onClick={() => onOpenSession(task.session!)}>
              <strong>{task.name}</strong><small>{activeStepName(task, hubs)}</small>
            </button>
            : <span className="tasks-coming-item"><strong>{task.name}</strong><small>{activeStepName(task, hubs)}</small></span>}
        </li>)}
        {model.upcoming.map(item => <li key={`next-${item.def}`}>
          <time>{nextLabel(item, now)}</time>
          <span className="tasks-coming-item">
            <strong>{item.name}</strong>
            {item.project && <small>{projectDisplay(item.project, hubs)}</small>}
          </span>
        </li>)}
      </ol>
      : <p className="blank">没有定好的任务。</p>}
  </Tile>;
}

function DefsCard({ page, model, pickedDef, onToggleDef }: CardCtx & { pickedDef?: string; onToggleDef: (def: string) => void }) {
  const { now, hubs } = page;
  const buildTicks = (row: TaskDefRow): RecentTick[] => row.recent.map(run => {
    const duration = taskDurationMs(run, now);
    const value = duration !== undefined ? formatDuration(duration, true) : '无记录';
    return {
      key: run.id,
      duration: duration ?? 0,
      state: run.state,
      tip: {
        title: row.name,
        rows: [{ tone: tickTone(run.state), label: stateLabel(run), value }],
        foot: whenText(run.at, now),
      },
    };
  });
  return <Tile title="工作流和定时器" note={`${model.defs.length} 个，竖条越高用时越长`} kind="rows">
    {model.defs.length > 0
      ? <GridTable cols="defs" columns={DEF_COLUMNS}>
        {model.defs.map(row => {
          const medianText = row.medianMs !== undefined ? formatDuration(row.medianMs, true) : '—';
          return <button
            key={row.def}
            type="button"
            className="gt-row tasks-table-row"
            aria-pressed={pickedDef === row.def}
            onClick={() => onToggleDef(row.def)}
          >
            <span className="gt-main">
              <strong>{row.name}</strong>
              <small>{row.kind === 'timer' ? '定时器' : '工作流'}{row.project ? ` · ${projectDisplay(row.project, hubs)}` : ''}</small>
              {row.skipText && <small className="tasks-skip">{row.skipText}</small>}
            </span>
            <span>{row.schedule}{row.slowing && <small className="tasks-slow-inline"> · 最近变慢</small>}</span>
            <span>{row.recent.length > 0 ? <RecentTicks items={buildTicks(row)} /> : <small>未运行</small>}</span>
            <span>{row.runs > 0 ? `${row.done} / ${row.runs}` : '未运行'}</span>
            <span>{medianText}{row.slowing && <small className="tasks-slow">最近变慢</small>}</span>
            <span>{nextLabel(row, now)}</span>
          </button>;
        })}
      </GridTable>
      : <p className="blank">这里没有任务。</p>}
  </Tile>;
}

function FailuresCard({ model, onToggleWhy, onToggleDef }: {
  model: TasksModel;
  onToggleWhy: (why: FailReason) => void;
  onToggleDef: (def: string) => void;
}) {
  const { failures } = model;
  return <Tile title="失败原因" note={failures.topWhy ? `出错 ${failures.total} 次，${failReasonLabels[failures.topWhy]}最多` : undefined}>
    {failures.total > 0
      ? <FailuresSplit
        className="tasks-why"
        worstTitle="哪个任务最常失败"
        reasons={failures.reasons.map(item => ({
          key: item.why,
          name: failReasonLabels[item.why],
          value: item.count,
          color: 'bad',
          onClick: item.count > 0 ? () => onToggleWhy(item.why) : undefined,
        }))}
        worst={failures.worst.map(item => ({
          key: item.id,
          name: item.name,
          value: item.count,
          color: 'bad',
          extra: `${failReasonLabels[item.topWhy]}最多`,
          onClick: () => onToggleDef(item.id),
        }))}
      />
      : <p className="blank">这段时间没有失败记录。</p>}
  </Tile>;
}

function RunsCard({ page, sectionRef, runs, pickedDefName, state }: {
  page: DashboardPageProps;
  sectionRef: RefObject<HTMLElement | null>;
  runs: readonly TaskRun[];
  pickedDefName?: string;
  state: ReturnType<typeof useTaskFilters>;
}) {
  const { now, hubs, onOpenSession } = page;
  const paged = slicePage(runs, state.listPage, RUNS_PER_PAGE);
  const side = (pickedDefName || state.pickedWhy) ? <>
    {pickedDefName && <PickedChip text={pickedDefName} onClear={() => state.toggleDef()} />}
    {state.pickedWhy && <PickedChip text={failReasonLabels[state.pickedWhy]} onClear={() => state.toggleWhy()} />}
  </> : undefined;
  return <Tile title="最近的运行" note={`${runs.length} 次`} side={side} kind="rows" sectionRef={sectionRef}>
    {paged.rows.length > 0
      ? <GridTable cols="runs" columns={RUN_COLUMNS}>
        {paged.rows.map(run => {
          const step = stepMeta(run);
          const duration = taskDurationMs(run, now);
          const content = <>
            <span className="gt-main">
              <strong>{run.name}</strong>
              <small>{run.project ? projectDisplay(run.project, hubs) : '没有项目'}</small>
            </span>
            <span className="tasks-step">
              {step ? <><StepTrack steps={step.steps} /><small>{step.text}</small></> : <small>{run.kind === 'timer' ? '定时器' : '—'}</small>}
            </span>
            <span className="state" data-state={taskRunState(run.state)}>
              <i />
              {stateLabel(run)}
              {(run.returned ?? 0) > 0 && <small className="tasks-rework-note">· 退回 {run.returned} 次</small>}
            </span>
            <span>{duration !== undefined ? formatDuration(duration, true) : '无记录'}</span>
            <span>{whenText(run.at, now)}</span>
          </>;
          const sessionId = run.session;
          if (!sessionId) return <div key={run.id} className="gt-row tasks-table-row">{content}</div>;
          return <button
            key={run.id}
            type="button"
            className="gt-row tasks-table-row"
            onClick={() => onOpenSession(sessionId)}
          >
            {content}
          </button>;
        })}
      </GridTable>
      : <p className="blank">这段时间没有运行记录。</p>}
    <TablePager slice={paged} onTurn={state.setListPage} />
  </Tile>;
}

function ReworksCard({ model, onOpenDrawer }: {
  model: TasksModel;
  onOpenDrawer: DashboardPageProps['onOpenDrawer'];
}) {
  const note = model.reworks.total > 0 ? `共 ${model.reworks.total} 次，涉及 ${model.reworks.runCount} 次运行` : undefined;
  return <Tile title="已退回" note={note}>
    {model.reworks.rows.length > 0
      ? <RankBars wide showExtra rows={model.reworks.rows.map(item => ({
        key: item.def,
        name: item.name,
        value: item.count,
        color: 'low',
        extra: `${item.runs.length} 次运行`,
        onClick: () => onOpenDrawer({ kind: 'list', title: `${item.name} · 已退回`, tasks: item.runs }),
      }))} />
      : <p className="blank">这段时间没有退回记录。</p>}
  </Tile>;
}

function useTaskFilters(
  page: DashboardPageProps,
  ready: boolean,
  runsCardRef: RefObject<HTMLElement | null>,
) {
  const { filter, focus, onClearFocus } = page;
  const [pickedDef, setPickedDef] = useState<string | undefined>(focus);
  const [pickedWhy, setPickedWhy] = useState<FailReason | undefined>();
  const [listPage, setListPage] = useState(0);
  const scrolledFocus = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!focus) {
      scrolledFocus.current = undefined;
      return;
    }
    setPickedDef(focus);
    setPickedWhy(undefined);
  }, [focus]);

  useEffect(() => {
    if (!focus || !ready || scrolledFocus.current === focus || !runsCardRef.current) return;
    scrolledFocus.current = focus;
    runsCardRef.current.scrollIntoView({ block: 'start' });
  }, [focus, ready, runsCardRef]);

  useEffect(() => {
    setListPage(0);
  }, [filter.range, filter.project, pickedDef, pickedWhy]);

  const toggleDef = (def?: string) => {
    setPickedDef(current => (def && current !== def ? def : undefined));
    if (focus !== undefined) onClearFocus();
  };
  const toggleWhy = (why?: FailReason) => {
    setPickedWhy(current => (why && current !== why ? why : undefined));
    if (why && focus !== undefined) onClearFocus();
  };

  return { pickedDef, pickedWhy, listPage, setListPage, toggleDef, toggleWhy };
}

export function Tasks(page: DashboardPageProps) {
  const { filter, now, reads, readAgents, onOpenDrawer } = page;
  const runsCardRef = useRef<HTMLElement>(null);
  const reply = reads.tasks.value;
  const state = useTaskFilters(page, Boolean(reply), runsCardRef);

  const loadAgents = useCallback((_key: string, _signal: AbortSignal) => readAgents!(), [readAgents]);
  const agentsRead = usePolledRead<AgentsReply>(readAgents ? 'agents' : undefined, loadAgents, pollEveryMs);
  const model = useMemo(
    () => buildTasksModel({ reply, agents: agentsRead.value, filter, now }),
    [reply, agentsRead.value, filter, now],
  );

  if (!reply && (reads.tasks.error || reads.tasks.reading)) {
    return <Tile title="任务"><SliceBody slice={reads.tasks} what="任务数据">{null}</SliceBody></Tile>;
  }

  const filteredRuns = model.inRange.filter(run => {
    if (state.pickedDef && run.def !== state.pickedDef) return false;
    if (state.pickedWhy && (run.state !== 'failed' || (run.why ?? 'other') !== state.pickedWhy)) return false;
    return true;
  });
  const pickedDefRow = state.pickedDef ? model.defs.find(item => item.def === state.pickedDef) : undefined;
  const pickedDefName = state.pickedDef ? (pickedDefRow?.name ?? state.pickedDef) : undefined;

  return <>
    <TrendCard page={page} model={model} since={reply?.since} />
    <ComingCard page={page} model={model} />
    <DefsCard page={page} model={model} pickedDef={state.pickedDef} onToggleDef={state.toggleDef} />
    <FailuresCard model={model} onToggleWhy={state.toggleWhy} onToggleDef={state.toggleDef} />
    <ReworksCard model={model} onOpenDrawer={onOpenDrawer} />
    <RunsCard page={page} sectionRef={runsCardRef} runs={filteredRuns} pickedDefName={pickedDefName} state={state} />
  </>;
}
